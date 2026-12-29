# গভীর analysis আর fix (২৮ ডিসেম্বর)

## অবস্থা

Code-এ ঠিক করা হয়েছে। **Commit বা deploy হয়নি**, তাই live server-এ এখনো পুরনো সমস্যাগুলো আছে।

যাচাই: টাকা/booking test ২২, security test ১৯, unit test ২২, সব pass। Type-check-এ আগের ৭টা error, নতুন নেই। আসল database, Stripe বা S3-তে কিছু চালানো হয়নি, end-to-end test হয়নি। সব fix-এর আলাদা test নেই।

---

## আপনাকে নিজে করতে হবে

1. **Atlas database password আর JWT secret বদলান।** File থেকে সরানো হয়েছে, কিন্তু git history-তে রয়ে গেছে।
2. **`STRIPE_REFRESH_URL` দেখুন।** `.env.development`-এ `/api/v1/account/refresh` আছে, আসল route `/api/v1/accounts/refresh`। Production-ও দেখুন।
3. **পুরনো server log মুছুন বা সুরক্ষিত করুন।** প্রতি login-এ plaintext password log হতো (এখন বন্ধ)।
4. **Deploy-এর আগে:** পুরনো `PENDING` payout row Stripe-এর সাথে মেলান, আর test mode-এ একবার payment, payout আর refund করে দেখুন।

## App (mobile/dashboard)-এ কী বদলাবে

Frontend এই repo-তে নেই, তাই মিলিয়ে দেখা যায়নি।

| কোথায় | কী বদলেছে |
| --- | --- |
| `GET /artist/all` | email, phone, abn, licence, selfie আর আসে না। Admin verification screen `/users` থেকে নেবে |
| `DELETE /schedules/:id` | token লাগবে |
| OTP | ৫ বার ভুল হলে ১৫ মিনিট `429` |
| Stripe refresh | `?account=` এর বদলে `?token=`। আগের link আর কাজ করবে না |
| Certificate | নিজের bucket-এর URL type করে দেওয়া যাবে না, file upload করতে হবে |
| Vacation / blocked date | booking থাকলে `409` |
| Account delete | unsigned completed booking থাকলে `409` |
| Socket `booking:join` | অন্যের booking হলে `chat:error` |
| Booking cancel | appointment শুরু হলে client আর cancel করতে পারবে না |
| Booking তৈরি | ছুটি, বন্ধের দিন, কাজের সময়ের বাইরে হলে `409` |

---

## কী ঠিক হলো

### টাকা

| # | আগে | এখন |
| --- | --- | --- |
| M1 | $1,000 quote-এ artist $1,053 পেতে পারত | sign-off আর advance job একই lock-এ, advance একবারই যায় |
| M2 | cancel-এর পরে invoice pay করলে booking ফিরে আসত | invoice void হয়; তবুও টাকা এলে refund |
| M3 | $5 refund-এ পুরো booking cancel | শুধু full refund-এ; অতিরিক্ত charge ফেরতে booking থাকে |
| M4 | সেবার পরেও client cancel করত | শুরুর সময়ের পর বন্ধ (admin পারে) |
| M5 | card decline-এর পর retry করলে credit হারাত | ব্যর্থ payment-এর reversal আর গোনা হয় না |
| M6 | quote-এর টাকা কাটল, record হলো না | expire-এর সময় Stripe দেখে refund |
| M7 | waive করা penalty pay করা যেত | checkout বন্ধ হয়; তবুও এলে refund |

### Booking

| # | এখন |
| --- | --- |
| L1 | deposit ছাড়া reschedule হয় না, ৮০% auto-charge-ও হয় না |
| L2 | payment চলা অবস্থায় cancel/expire হলে টাকা ফেরত যায়, booking ফিরে আসে না |
| L3 | এক artist-এর booking একটা একটা করে তৈরি হয় |
| L4 | সাধারণ booking-এও ছুটি আর কাজের সময় দেখা হয় (buffer time দেখা হয় না) |
| L5 | decline দুবার চাপলে credit একবারই ফেরত |
| L6 | payment expire হলে promo code ছাড়া হয় |
| L7 | reschedule-এর পর reminder আবার যায় |
| L9 | unsigned booking থাকলে account মোছা যায় না |
| L10 | booking-এর দিনে ছুটি দেওয়া যায় না |

### Security

| # | এখন |
| --- | --- |
| S1 | script-এ আর hardcoded secret নেই |
| S2 | public artist list শুধু নির্দিষ্ট field দেয় |
| S3 | schedule delete-এ login আর মালিক check |
| S4 | শুধু মালিক service বদলাতে/মুছতে পারে; একই নামের service আর মুছে যায় না |
| S5 | Stripe refresh link signed token দিয়ে |
| S6 | OTP চেষ্টার সীমা |
| S7 | unverified account-এ নতুন signup পুরনো password বদলে দেয় |
| S8 | socket-এ participant check |
| S9 | অন্যের S3 file মোছা যায় না |
| S10 | chat/bug report-এ শুধু নিজের booking |
| + | password আর request body আর log হয় না |

---

## এখনো বাকি

**আপনার সিদ্ধান্ত লাগবে**

- **L8:** artist suspend হলে তার আগের booking-গুলোর কী হবে? Cancel করে customer-কে credit, নাকি artist কাজ শেষ করবে?
- No-show-এর পরে balance না পাওয়া গেলে artist কী পাবে? এখন কিছুই পায় না।
- বড় promo থাকলে late cancel-এ artist share platform-এর পকেট থেকে যেতে পারে। চলবে?
- Client কখনো sign না করলে artist আটকে থাকে (account delete-ও করতে পারে না)। Auto-sign হবে?

**জানা সমস্যা, ঠিক করা হয়নি**

- `GET /services/all` আর `/services/active`: যেকোনো logged-in user সব artist-এর email আর phone পায়।
- `GET /schedules/all`, `/blocked-dates/all` public, note আর vacation message সহ।
- Login-এ ভুল password-এর আলাদা সীমা নেই।

**দেখা হয়নি:** admin-এর বেশির ভাগ report আর operation, frontend, dependency vulnerability, deployment config। তালিকা সম্পূর্ণ নয়।

---

# দ্বিতীয় review (পুরো diff)

দুটো নতুন reviewer diff-টা আবার দেখেছে। আমার fix-এর ভেতরেই কিছু bug ছিল।

## ঠিক করা হলো

| সমস্যা | এখন |
| --- | --- |
| দেরিতে আসা Stripe webhook cancel করা booking-কে `confirmed` করত | status বদলায় না; হিসাবে না ধরা টাকা refund হয় |
| Charge সফল, পরের কোনো ধাপ fail করলে cron `failed` লিখত | `failed` লেখে না |
| বন্ধ booking-এর invoice pay হলে refund হতো না (নতুন Stripe API-তে payment অন্য জায়গায়) | invoice payments থেকে খুঁজে refund করে |
| Cancel আর balance charge একসাথে হলে টাকা কেটে যেত | দুটো একটার পর একটা হয় |
| Crash-এ আটকে থাকা `processing` সব cancel বন্ধ করত | ১০ মিনিট পর Stripe দেখে ঠিক করে |
| Deposit কাটার পরে error হলে `confirmed` কিন্তু unpaid থাকত | status আর payment একসাথে save হয় |
| Refund করা charge-কেও "paid" ধরত | ধরে না |
| Unsigned booking চিরদিন account delete আটকাত | শুধু শেষ ১৪ দিনের booking আটকায় |
| Admin booking-সহ bug report দিতে পারত না | পারে |
| ছুটি দেওয়া আর booking একই মুহূর্তে হলে ফাঁক ছিল | একই lock |
| রাত ১২টা পার হওয়া booking-এর দিনে ছুটি দেওয়া যেত | যায় না |
| Stripe onboarding link ১ ঘণ্টায় মরত | ২৪ ঘণ্টা |

## বাকি (review-তে পাওয়া)

- **No-show payout আটকে থাকে:** card decline হলে balance আর কাটার উপায় নেই। আপনার সিদ্ধান্ত লাগবে।
- **Signup:** verify না করা account-এ অন্য কেউ আবার signup করলে তার password বসে যেতে পারে। পুরো সমাধানে verify-এর সময় password পাঠাতে হবে, অর্থাৎ app বদলাতে হবে।
- **OTP:** কেউ ইচ্ছা করে ৫ বার ভুল দিয়ে অন্যের password reset ১৫ মিনিট আটকাতে পারে।
- **রাত ১২টা পার হওয়া নতুন booking** এখন নেওয়া হয় না (quote-এর মতোই)।
- **Deploy-এর আগে দেখুন:** `accepted` অবস্থায় থাকা পুরনো booking, যার credit পুরনো code আগেই ফেরত দিয়েছে, নতুন code সেই credit আবার ধরবে।
- Stripe dashboard-এ webhook-এর API version আর event তালিকা মিলিয়ে দেখুন।

যাচাই: ২২ + ১৯ + ২২ test pass, type-check-এ আগের ৭টা error।
