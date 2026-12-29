# আর কোনো issue আছে কিনা (দ্বিতীয় দফা)

**হ্যাঁ, আছে।** নিচেরগুলো code পড়ে পাওয়া, **test দিয়ে প্রমাণ করা হয়নি**। কিছু বদলানো হয়নি। এটা পুরো app-এর audit নয়; দেখা হয়েছে মূলত booking, payment আর permission।

## বড়

### ১. Deposit দুবার কাটা যেতে পারে

**উদাহরণ:** Artist accept করার পর auto-charge fail হলো। সুমি "Confirm payment" button দুবার চাপল। $22 দুবার কাটা যেতে পারে।

আগে balance-এর যে সমস্যা ঠিক করেছি, deposit-এ সেটাই রয়ে গেছে। `confirmBookingPayment`-এ কোনো lock বা idempotency key নেই।

`booking.services.ts`, `confirmBookingPayment` (4382 লাইন)।

### ২. No-show report-এ balance দুবার কাটা যেতে পারে

**উদাহরণ:** Artist "client আসেনি" button দুবার চাপল, অথবা একই সময়ে auto-charge চলছে। করিমের $88 দুবার কাটা যেতে পারে।

`reportCustomerNoShow` balance charge করার আগে সেটা "আমি নিলাম" বলে চিহ্নিত করে না। আমার আগের fix শুধু "Pay balance" button-এ।

### ৩. অন্যের booking-এর timeline দেখা যায়

**উদাহরণ:** যেকোনো logged-in user `GET /bookings/<অন্যের booking number>/timeline` call করলে সেই booking-এর ইতিহাস পেয়ে যেতে পারে।

Route সব role-কে ঢুকতে দেয়, আর service দেখে না booking-টা তার কিনা। History-তে থাকা লোকদের নাম আর email-ও আনা হয়। Response-এ email শেষ পর্যন্ত যায় কিনা, সেটা চালিয়ে দেখা হয়নি।

`booking.services.ts`, `getBookingTimeline`; `booking.routes.ts` 85 লাইন।

## মাঝারি

### ৪. Cancel করা booking আবার `confirmed` হয়ে যেতে পারে

**উদাহরণ:** Balance charge চলছে, ঠিক তখন রহিম cancel করল। Charge সফল হলে code booking-কে আবার `confirmed` করে দেয়। টাকাও কাটল, cancel-ও মুছে গেল।

`payBalance` আর auto-charge job, দুই জায়গাতেই।

### ৫. Charge-এর মাঝে server বন্ধ হলে আবার charge

"Pay balance"-এ টাকা কাটার পরপরই server restart হলে balance `processing` থেকে যায়। ১০ মিনিট পরে auto-charge job আবার কাটতে পারে, কারণ দুটোর idempotency key এক নয়। খুব কম ঘটার কথা।

### ৬. Penalty দুবার দেওয়া সম্ভব

Artist "Pay penalty" দুবার চাপলে দুটো আলাদা Stripe checkout link তৈরি হয়, পুরনোটা বাতিল হয় না। দুই tab-এ দুটোই pay করা যায়।

## আগে থেকে বাকি থাকা

- **আপনার সিদ্ধান্ত:** no-show-এর পরে balance না পাওয়া গেলে artist কী পাবে?
- আগে বেশি ফেরত যাওয়া wallet টাকা হাতে ঠিক করা ([Retest-28-Dec-Analysis.md](Retest-28-Dec-Analysis.md))।
- আগের সব fix এখনো commit বা deploy হয়নি।

## পরামর্শ

আগে **৩**, কারণ এটা অন্যের তথ্য ফাঁস করে আর fix ছোট। তারপর **১ আর ২**, কারণ customer-এর টাকা দুবার কাটে। এরপর ৪।

---

# ৬টাই ঠিক করা হয়েছে

Commit বা deploy হয়নি।

| # | এখন কী হয় |
| --- | --- |
| ১ | "Confirm payment" দুবার চাপলে দ্বিতীয়টা ফিরিয়ে দেয় |
| ২ | No-show report-এ balance আগে "নিলাম" চিহ্নিত করে, তারপর কাটে |
| ৩ | Timeline শুধু সেই booking-এর customer, artist আর admin দেখে |
| ৪ | Charge চলা অবস্থায় cancel করা যায় না; payment আর cancel করা booking-কে `confirmed` বানায় না |
| ৫ | Charge-এর আগে Stripe-এ দেখে balance আগেই কাটা হয়েছে কিনা |
| ৬ | আগের checkout link খোলা থাকলে সেটাই দেয়, নতুন বানায় না |

সাথে আমার আগের late-cancel fix-এর একটা ভুল ঠিক করা হয়েছে: ১০০% promo booking-এ কোনো টাকা না পেয়েও artist share যেত।

যাচাই: reproduce test ১৮টা আর unit test ২২টা pass। Type-check-এ আগের ৭টা error, নতুন নেই। আসল Stripe বা database-এ চালানো হয়নি।

গভীর analysis: [Deep-Analysis-28-Dec.md](Deep-Analysis-28-Dec.md)
