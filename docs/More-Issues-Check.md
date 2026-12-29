# আর কোনো issue আছে কিনা

টাকার flow-গুলো (cancel, payment, payout, Stripe webhook) code পড়ে দেখা হয়েছে। **এগুলো চালিয়ে reproduce করা হয়নি**, আর পুরো app দেখা হয়নি। কিছু বদলানো হয়নি।

**হ্যাঁ, আরও issue আছে।**

## বড় (টাকা নিয়ে)

### ১. Balance দুবার কাটা যেতে পারে

**উদাহরণ:** রহিম "Pay balance" button-এ দুবার চাপল, অথবা তার চাপার সময়েই automatic charge চলছে। Card থেকে $88 দুবার কাটা যেতে পারে।

**কারণ:** `payBalance` শুধু দেখে balance আগে paid কিনা। "এখন charge চলছে" অবস্থা আটকায় শুধু quote booking-এ। সাধারণ booking-এ কোনো lock বা Stripe idempotency key নেই।

`booking.services.ts`, `payBalance` (2517 লাইনের পর)।

### ২. No-show payout balance ছাড়াই চলে যেতে পারে

**উদাহরণ:** করিম শুধু deposit $22 দিয়েছে, balance কাটা যায়নি। Admin no-show approve করল। System লিখল "balance না পাওয়া পর্যন্ত artist-এর টাকা আটকে রাখো" আর row-টা `PENDING` রাখল। কিন্তু retry job সব `PENDING` payout পাঠিয়ে দেয়, balance আছে কিনা দেখে না। Artist পুরো টাকা পেয়ে যাবে, platform-এর পকেট থেকে।

`booking.services.ts` 5640-এর আশেপাশে (`verifyCustomerNoShow`) আর `booking.jobs.ts`, `processPendingArtistPayouts`।

### ৩. Deposit fail হলে ১ ঘণ্টার সুযোগটা থাকে না

**উদাহরণ:** Artist সুমির request accept করল, সুমির card decline হলো। App বলে "১ ঘণ্টার মধ্যে অন্য card দিন"। কিন্তু Stripe-এর `payment_intent.payment_failed` webhook এসে booking-টাই cancel করে দেয়।

Webhook আগে পৌঁছালে উল্টোটা হতে পারে: booking আবার `ACCEPTED` হয়ে যায়, আর wallet credit দুবার ফেরত যাওয়ার ঝুঁকি থাকে।

Server-এ webhook-এর এই event চালু থাকলেই হবে। সেটা আমি দেখিনি।

`stripe.services.ts`, `handlePaymentIntentFailed` (315 লাইন)।

## মাঝারি

### ৪. Artist-কে payout দুবার যেতে পারে

Customer sign, late cancel আর no-show-এর Stripe transfer-এ idempotency key নেই। একই সময়ে দুটো request গেলে বা transfer-এর পরে save fail করলে দ্বিতীয়বার টাকা যেতে পারে।

## আমার আগের fix থেকে আসা ছোট দুটো

### ৫. খুব ছোট booking-এ invoice-এ ভুল "PAID IN FULL"

Card-এর অংশ $1-এর কম হলে আমার fix পুরোটা deposit বানায় আর balance $0 হয়। Request booking-এ তখন টাকা কাটার আগেই balance "paid" লেখা হয়, তাই invoice "PAID IN FULL" দেখাতে পারে। শুধু $1-এর কম card অংশে ঘটে।

### ৬. আগের code-এ credit ফেরত যাওয়া পুরনো booking

এমন কোনো unpaid booking থাকলে নতুন code credit আবার না কেটেই ছাড় দিত। Local database-এ check করেছি: **এমন booking ০টা।** Server অন্য database ব্যবহার করলে সেখানে দেখা হয়নি।

## কোনটা আগে ঠিক করা উচিত

১, ২, ৩, তারপর ৪ আর ৫। আগের ৪টা fix-এর সাথে একই PR-এ দেওয়া যায়।

---

# Test দিয়ে প্রমাণ (১–৩)

**তিনটাই reproduce হয়েছে।** আসল service function চালানো হয়েছে, কিন্তু database, Stripe, wallet আর notification সব নকল (memory-তে)। আসল কোনো টাকা বা data ছোঁয়া হয়নি। Website-এর code বদলানো হয়নি, শুধু দুটো test file যোগ হয়েছে।

| # | Test-এ কী করা হলো | যা হওয়া উচিত | যা হলো |
| --- | --- | --- | --- |
| ১ক | "Pay balance" পরপর দুবার | ১টা charge | **২টা charge, প্রতিটা $88**, idempotency key নেই |
| ১খ | Auto-charge চলা অবস্থায় (`processing`) pay | নতুন charge নয় | **আরেকটা charge শুরু** |
| ২ | Balance fail, admin no-show approve, তারপর retry job | artist কিছু পাবে না | **artist-কে $87.54 গেল**, customer দিয়েছিল $22 |
| ৩ | Accept করা booking-এ card decline, তারপর Stripe webhook | booking `accepted` থাকবে | **`cancelled`**; অন্য card দিয়ে চেষ্টা করলে "Cannot confirm payment" |

তুলনার জন্য একটা control test আছে: quote booking `processing` থাকলে pay করা যায় না। সেটা pass করে, তাই ১ নম্বরের সমস্যা শুধু সাধারণ booking-এ।

## চালানোর command (`apps/server` থেকে)

```powershell
pnpm exec tsx --test --test-force-exit src/app/modules/Booking/__tests__/money-bugs.repro.test.ts
```

এখন ফল: ৫টার ১টা pass (control), ৪টা fail। **Fail মানে bug আছে।** Fix হলে ৫টাই pass করা উচিত।

Test file দুটো `money-bugs.repro.test.ts` আর `money-bugs.env.ts`। এগুলো `test:unit`-এ যোগ করা হয়নি।

## যা এই test প্রমাণ করে না

- আসল Stripe বা server-এ চালানো হয়নি।
- ৩ নম্বর server-এ ঘটবে যদি Stripe webhook-এ `payment_intent.payment_failed` event চালু থাকে। সেটা দেখা হয়নি।
- ৩ নম্বরের উল্টো ক্রম (webhook আগে পৌঁছানো) test করা হয়নি।

---

# ১, ২, ৩ ঠিক করা হয়েছে

Commit বা deploy হয়নি। উপরের অংশটা fix-এর আগের অবস্থা।

| # | এখন কী হয় | উদাহরণ | File |
| --- | --- | --- | --- |
| ১ | Charge করার আগে balance-টা "আমি নিলাম" বলে চিহ্নিত হয় | রহিম দুবার চাপলে দ্বিতীয়বার "already being processed" দেখে, $88 একবারই কাটে | `booking.services.ts` |
| ২ | Balance না পাওয়া পর্যন্ত retry job no-show payout পাঠায় না | করিম শুধু $22 দিলে artist-এর $87.54 আটকে থাকে | `booking.jobs.ts` |
| ৩ | Accept বা confirm-এর সময় card decline হলে webhook booking cancel করে না | সুমি ১ ঘণ্টার মধ্যে অন্য card দিতে পারে | `stripe.services.ts` |

১ নম্বরের সাথে আরেকটা ছোট fix: card থেকে টাকা কাটার পরে অন্য কোনো কাজে error হলে balance আর `failed` হয়ে যায় না, তাই আবার কাটা হবে না।

## যাচাই

- Reproduce test ৬টার ৬টা pass (আগে ৪টা fail করত)। এর মধ্যে ২টা control।
- Unit test ২১টা pass।
- Type-check-এ আগের সেই ৭টা error (`booking.emails.ts`), নতুন কোনো error নেই।
- সবই নকল database আর Stripe দিয়ে। আসল Stripe বা server-এ চালানো হয়নি।

## এখনো বাকি

- **Balance webhook (নতুন পাওয়া, code পড়ে):** সময়ের আগে balance দিতে গিয়ে card decline হলে app বলে "booking-এর কিছু হয়নি", কিন্তু `payment_intent.payment_failed` webhook balance-কে `failed` করে ২ ঘণ্টার সময়সীমা চালু করতে পারে। ৩ নম্বরের মতোই সমস্যা, balance-এর বেলায়।
- **৪:** Artist payout-এ idempotency key নেই।
- **৫:** খুব ছোট booking-এর invoice-এ "PAID IN FULL"।
- **আপনার সিদ্ধান্ত:** no-show হলে আর balance কখনো না পাওয়া গেলে artist কী পাবে? এখন row-টা `PENDING` হয়েই থাকে, কারণ no-show-এর পরে client আর balance দিতে পারে না।

---

# বাকি তিনটাও ঠিক করা হয়েছে

Commit বা deploy হয়নি।

| # | এখন কী হয় | উদাহরণ | File |
| --- | --- | --- | --- |
| Balance webhook | Webhook আর balance-কে `failed` বানায় না। App নিজে `failed` করলে শুধু ২ ঘণ্টার সময়সীমা না থাকলে বসায়। | রহিম আগেভাগে pay করতে গিয়ে decline হলো: booking-এ কিছু বদলায় না, due date-এ auto charge চলবে | `stripe.services.ts` |
| ৪. Payout দুবার | সব artist payout এক জায়গা দিয়ে যায়। পাঠানোর আগে Stripe-এ খোঁজে আগে গেছে কিনা, আর idempotency key দেয়। | দুটো request একসাথে এলে $87.54 একবারই যায় | `libs/artist-payout.ts` (নতুন) |
| ৫. ভুল "PAID IN FULL" | Balance $0 হলেও deposit কাটা না হলে "PAID IN FULL" লেখে না | $0.80-এর unpaid request আর paid দেখায় না | `booking.utils.ts`, `booking.pdf.generator.ts` |

## যাচাই

- Reproduce test ফাইলে এখন ১২টা test, সব pass। Unit test ২১টা pass।
- Type-check-এ আগের ৭টা error (`booking.emails.ts`), নতুন কিছু নেই।
- **আসল Stripe-এ চালানো হয়নি।** Deploy-এর আগে Stripe test mode-এ একটা booking sign করে payout একবার গেছে কিনা দেখা উচিত।

## জেনে রাখুন

- এই fix-এর আগে Stripe-এ চলে যাওয়া কিন্তু database-এ `PENDING` থেকে যাওয়া payout থাকলে, সেটা নতুন check চিনবে না। Deploy-এর আগে `PENDING` payout row-গুলো Stripe dashboard-এর সাথে মিলিয়ে নিন।
- Quote-এর ৩০% advance payout আগের মতোই আছে, তার নিজের idempotency key আগে থেকেই ছিল।
- **আপনার সিদ্ধান্ত এখনো বাকি:** no-show-এর পরে balance না পাওয়া গেলে artist কী পাবে?
