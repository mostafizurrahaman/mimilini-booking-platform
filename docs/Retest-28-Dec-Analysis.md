# ২৮ ডিসেম্বরের retest: issue গুলো সত্যি আছে কিনা

যাচাই করা হয়েছে code পড়ে আর অঙ্ক মিলিয়ে। API call করে reproduce করা হয়নি, database বা Stripe dashboard দেখা হয়নি। নিচের অংশটা fix করার আগের অবস্থা। **কী ঠিক করা হলো, তা শেষের "Fix করা হয়েছে" অংশে।**

## সংক্ষেপে

| # | Issue | সত্যি? | কোথায় |
| --- | --- | --- | --- |
| 1 | Late cancel-এ দেওয়া টাকার চেয়ে বেশি ফেরত | হ্যাঁ, সবচেয়ে গুরুতর | `booking.services.ts` 1528 আর 1627 লাইন |
| 2 | Deposit $0.50-এর কম হলে booking fail | হ্যাঁ | `booking.utils.ts` 106, `booking.services.ts` 871 আর 3899 |
| 3 | Payout record-এ ভুল amount | হ্যাঁ | `booking.services.ts` 1603 |
| 4 | Finance refunds tab-এ wallet refund নেই | হ্যাঁ | `admin-operations.services.ts` 621 |
| 5 | No Refund status | ঠিক হয়ে গেছে | tester নিজেই বলেছে |

File গুলো `apps/server/src/app/modules/`-এর ভেতরে।

## Deploy হয়েছে কি?

**হ্যাঁ, নতুন code server-এ চলছে বলেই দেখা যাচ্ছে।** #1 থেকে #4 deploy না হওয়ার জন্য নয়, code-এই ঠিক হয়নি।

- `origin/main`-এ আজ (২৮ ডিসেম্বর, ০৯:২৩) merge হয়েছে, আর `main`-এ push হলে GitHub Actions deploy করে।
- #5 ঠিক হয়েছে। এটা আজকের commit (`3b666d6`)-এর কাজ।
- HVGH-এর wallet-এ `Payment Rollback $98.18` এসেছে। Late cancel-এ credit ফেরত দেওয়ার code এসেছে শুধু গতকালের commit (`19e77ee`)-এ।

GitHub Actions-এর run log আমি দেখিনি।

## ১. Late cancel-এ বেশি ফেরত (HIGH)

**ফাইল:** `Booking/booking.services.ts`

দুই জায়গা আলাদাভাবে টাকা দেয়, কেউ অন্যটার হিসাব ধরে না:

- **1528-1530 লাইন:** `artistNetPayout`-এর ৫০% customer-কে দেয়। এই `artistNetPayout` পুরো দামের ($110) ওপর হিসাব করা।
- **1627-1642 লাইন:** তার ওপর আবার পুরো `platformCreditApplied` ফেরত দেয়।

HVGH-এর হিসাব:

| | টাকা |
| --- | --- |
| Customer দিয়েছে (credit $98.18 + card $11.82) | $110.00 |
| Customer ফেরত পেল: rollback | $98.18 |
| Customer ফেরত পেল: cancellation credit | $43.77 |
| মোট ফেরত | $141.95 |
| Customer-এর লাভ | $31.95 |
| এর ওপর artist পায় | $43.77 |

**দায় স্বীকার:** 1627 লাইনের block-টা গতকালের commit `19e77ee`-এ যোগ হয়েছিল, যেটা Claude-এর সাথে করা। তাতে এই বেশি ফেরতের সমস্যা তৈরি হয়েছে। এর আগে late cancel-এ credit ফেরতই যেত না।

**আপনাকে একটা সিদ্ধান্ত নিতে হবে:**

| | নিয়ম | HVGH-এ customer ফেরত পাবে |
| --- | --- | --- |
| **ক (আমার পরামর্শ)** | Wallet credit আর card-এর টাকা একই। $110-এর ওপরই late cancel নিয়ম: platform রাখে ২০%, customer আর artist আধা আধা। আলাদা rollback নেই। | $43.77 |
| খ | Credit পুরো ফেরত, ৫০% share শুধু card-এর অংশ থেকে, আর মোট ফেরত কখনো দেওয়া টাকার বেশি নয়। | বেশির ভাগ টাকা ফেরত যায়, কিন্তু artist-এর $43.77 platform নিজের পকেট থেকে দেয় |

"ক" নিলে 1627-এর block-টা balance paid অবস্থায় চলবে না। Balance paid না হলে (শুধু deposit দেওয়া) credit ফেরত যাবে কিনা সেটাও ঠিক করতে হবে। এখন পুরো credit ফেরত যায়, আর শুধু card-এর ছোট deposit-টা কাটা যায়।

সাথে বদলাতে হবে: `booking.utils.ts` 583 (cancel করার আগের notice) আর late cancel-এর credit note। যে booking-গুলোতে আগেই বেশি টাকা চলে গেছে (যেমন HVGH), সেগুলোর wallet আলাদা করে ঠিক করতে হবে।

## ২. Deposit $0.50-এর কম হলে fail

**ফাইল:** `Booking/booking.utils.ts` 102-108 লাইন

Card-এ যা বাকি থাকে তার ২০% সরাসরি Stripe-এ পাঠানো হয়। কোনো minimum check নেই। $108.18 credit দিলে বাকি থাকে $1.82, deposit হয় $0.36, আর Stripe $0.50-এর কম নেয় না।

Charge হয় দুই জায়গায়: quick booking (`booking.services.ts` 871) আর request accept (3899)।

**Fix:** `calculateBookingBreakdown`-এর ভেতরে, যাতে দুই জায়গাই ঠিক হয়:

- Deposit $0.50-এর কম হলে $0.50 নেওয়া।
- তাতে balance $0.50-এর কম থেকে গেলে পুরো টাকা একবারে নেওয়া।
- Card-এর মোট অংশই $0.50-এর কম হলে wallet credit একটু কম কাটা, যাতে card-এ $0.50 থাকে।

## ৩. Payout record-এ balance-এর amount

**ফাইল:** `Booking/booking.services.ts` 1603 লাইন

```ts
amount: booking.balancePayment.amount,   // ভুল
```

হওয়া উচিত `artistShareAmount`। HVGH-এ card $11.82-এর ৮০% হলো $9.46, আর সেটাই record হয়েছে। Artist-এর share $43.77। #1-এর সিদ্ধান্তে share বদলালেও record-এ share-ই যাবে।

**Stripe transfer:** code অনুযায়ী transfer যায় `artistShareAmount` দিয়ে (1556 লাইন), অর্থাৎ $43.77, $9.46 নয়। Stripe dashboard দেখে নিশ্চিত করা বাকি। `TXN-...-LATE-CANCEL` row-তে `stripeTransferId` না থাকলে দুটোর একটা: transfer এখনো `PENDING`, অথবা sandbox bypass হয়েছে (1568 লাইন) আর আসলে কোনো টাকা যায়নি, যদিও status `SUCCEEDED`।

## ৪. Refunds tab-এ wallet refund নেই

**ফাইল:** `AdminOperations/admin-operations.services.ts` 620-621 লাইন

Tab-টা শুধু `PaymentTransaction`-এর `status = REFUNDED` row খোঁজে। Wallet refund-এ এমন কোনো row তৈরি হয় না, সেটা লেখা হয় `WalletLedger`-এ (`CANCELLATION_CREDIT`)। তাই T5FB, UWTD, HVGH আসে না।

**Fix:** refunds tab-এ `WalletLedger` থেকে `CANCELLATION_CREDIT` entry আনা, আর পুরনো `REFUNDED` row-গুলোর সাথে মিলিয়ে date অনুযায়ী সাজানো। Professional-এর advance ফেরতের row (`ADVANCE-REVERSAL`) এখন এই tab-এ চলে আসে। ওটা customer refund নয়, তাই বাদ দেওয়া উচিত।

## Code পড়তে গিয়ে পাওয়া আরেকটা ঝুঁকি (tester বলেনি)

`booking.services.ts` 836 লাইনে wallet credit আগে কেটে নেওয়া হয়। এরপর 849 বা 860 লাইনে error হলে (Stripe customer বা default card নেই) credit ফেরত দেওয়ার code চলে না। Customer-এর credit হারিয়ে যেতে পারে। এটা reproduce করে দেখা হয়নি।

## কোন আগে

1. #1, কারণ এতে সরাসরি টাকা হারাচ্ছে। আপনার সিদ্ধান্ত (ক না খ) লাগবে।
2. #3, #2, #4 সিদ্ধান্ত ছাড়াই ঠিক করা যায়।

---

# Fix করা হয়েছে (২৮ ডিসেম্বর)

#1-এ **"ক" নিয়ম** ধরা হয়েছে: wallet credit আর card-এর টাকা একই। আপনি নিয়ম বেছে দেননি, আমার পরামর্শটাই নিয়েছি। "খ" চাইলে বলুন।

Commit করা হয়নি, deploy-ও হয়নি। `main`-এ merge না হওয়া পর্যন্ত server-এ যাবে না।

## কী বদলেছে

| # | এখন কী হয় | File |
| --- | --- | --- |
| 1 | পুরো paid booking late cancel হলে customer পায় payout-এর ৫০%, credit আলাদা ফেরত যায় না। HVGH-এর মতো booking-এ ফেরত $43.77। পুরোটা credit দিয়ে কেনা booking-ও এই নিয়মে পড়ে। Cancel করার আগের notice-ও একই অঙ্ক দেখায়। | `booking.utils.ts`, `booking.services.ts` |
| 2 | Deposit কমপক্ষে $0.50। Balance $0.50-এর কম থাকলে পুরোটা একবারে নেয়। Card-এর অংশ $0.50-এর কম হলে credit একটু কম কাটে। | `booking.utils.ts` |
| 3 | `LATE-CANCEL` record-এ artist-এর share যায়, balance নয়। | `booking.services.ts` |
| 4 | Refunds tab-এ wallet refund আসে, প্রতি booking-এ এক row (`TXN-<booking>-WALLET-REFUND`)। `ADVANCE-REVERSAL` row বাদ। | `admin-operations.services.ts` |

## সাথে আরও দুটো ঠিক করা হয়েছে (tester বলেনি)

- **Card বা Stripe customer না থাকলে wallet credit হারানো:** এখন এই check-গুলোর পরে credit কাটা হয়।
- **Request booking accept হলে credit হারানো:** request করার সময় credit কাটা হতো, কিন্তু accept-এর সময় বাকি wallet balance দিয়ে আবার হিসাব হতো। তাতে card থেকে বেশি টাকা কাটা যেতে পারত। #2 ঠিক করতে গিয়ে code পড়ে পাওয়া।

## যাচাই

- Unit test ২১টা pass (নতুন ৩টা, #1 আর #2-এর জন্য)।
- Type-check-এ ৭টা error, সবই `booking.emails.ts`-এর, আগে থেকেই ছিল।
- Refunds tab local `.env.development`-এর database-এ চালিয়ে দেখা হয়েছে: ৪৫টা row, T5FB, UWTD, HVGH আসে, search কাজ করে।
- **বাকি:** booking → cancel API দিয়ে end-to-end test হয়নি, Stripe dashboard-এ transfer amount দেখা হয়নি।

## পুরনো data: হাতে ঠিক করতে হবে

Code fix আগে চলে যাওয়া টাকা ফেরত আনে না। Database-এ কিছু বদলাইনি। Late cancel-এ credit আলাদা ফেরত গেছে এমন booking:

| Booking | দিয়েছিল | ফেরত পেয়েছে | মন্তব্য |
| --- | --- | --- | --- |
| 7OMM | $110.53 | $151.96 | দেওয়া টাকার বেশি |
| HVGH | $110.00 | $141.95 | দেওয়া টাকার বেশি |
| CEBZ | $110.00 | $110.00 | পুরো ফেরত; নতুন নিয়মে $44 পেত |
| UWTD | $110.00 | $106.84 | নতুন নিয়মে $43.54 পেত |
| MJYE | $110.00 | $21.34 | balance দেয়নি, নতুন নিয়মেও একই |

এজন্য refunds tab-এ HVGH-এ $141.95 আর UWTD-তে $106.84 দেখাবে (যত টাকা আসলে ফেরত গেছে), tester-এর লেখা $43.77 / $43.54 নয়।

## Dashboard developer-কে জানাতে হবে

Refunds tab-এর row-তে নতুন ধরনের `transactionId` আসবে, আর amount-এ ফেরত দেওয়া credit-ও থাকে।

## ছোট সীমাবদ্ধতা

- Deposit $0.50 হলে বা পুরো টাকা একবারে নিলেও invoice আর message-এ "20% deposit" লেখা থাকে।
- শুধু deposit দেওয়া অবস্থায় late cancel হলে আগের মতোই পুরো credit ফেরত যায়, শুধু card-এর deposit কাটা যায়।
