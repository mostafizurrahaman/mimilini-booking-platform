# Normal Booking Cancellation: কোডে যেভাবে কাজ করে

## ১. API

| Route | কে ডাকতে পারে | কী হয় |
| --- | --- | --- |
| `POST /:id/cancel` | Customer, Artist, Admin | কে ডাকছে দেখে ঠিক flow-তে পাঠায় |
| `POST /:id/customer-cancel` | Customer, Admin | Customer-এর নিয়ম চলে |
| `POST /:id/artist-cancel` | Artist, Admin | Artist-এর নিয়ম চলে |

Body: `{ "reason": "..." }`। কারণ না দিলে হবে না।

Code: `apps/server/src/app/modules/Booking/booking.services.ts`

## ২. শুরুতে যা চেক হয়

1. কারণ আছে কিনা।
2. Booking আছে কিনা।
3. যে বাতিল করছে তার অনুমতি আছে কিনা।
4. Status `cancelled`, `completed`, `declined` বা `no_show` হলে বাতিল হবে না।

## ৩. Customer বাতিল করলে (`customerCancelBooking`)

### ক. এখনো টাকা দেয়নি

1. Status `cancelled` হয়।
2. Pending reschedule request থাকলে `declined` হয়।
3. ব্যবহার করা wallet credit ফেরত যায়।
4. Promo code আবার ব্যবহার করা যায়।
5. History লেখা হয়, artist notification পায়।

কোনো টাকা কাটে না।

### খ. টাকা দিয়েছে, ২৪ ঘণ্টার বেশি বাকি

1. Promo code ছেড়ে দেয়।
2. Stripe invoice void করে, না পারলে credit note বানায়।
3. হিসাব করে: `ফেরত = দেওয়া টাকা - Stripe fee`।
4. ফেরত টাকা wallet-এ দেয় (১২ মাস চলে)। একই booking-এ দুইবার দেয় না।
5. আগে ব্যবহার করা wallet credit ফেরত দেয়।
6. Booking `cancelled`, payment `refunded` হয়।
7. Credit note PDF বানায়।
8. History লেখে, দুজনকে notification পাঠায়, live status update পাঠায়।

### গ. ২৪ ঘণ্টা বা কম বাকি

আগে promo code ছাড়া আর invoice void করার কাজ (খ-এর ১ ও ২) হয়।

**শুধু ২০% দেওয়া থাকলে:**

- ২০% আর ফেরত পায় না (`depositForfeited = true`)।

**১০০% দেওয়া থাকলে:**

1. `artistNetPayout`-এর ৫০% customer-এর wallet-এ যায়।
2. বাকি ৫০% Stripe transfer দিয়ে artist পায়।
3. Transfer না হলে `PaymentTransaction`-এ `pending` থাকে।
4. ২০% deposit platform রাখে।

এরপর booking `cancelled` হয়, credit note বানায়, history আর notification যায়।

## ৪. Artist বাতিল করলে (`artistCancelBooking`)

### ক. Customer এখনো টাকা দেয়নি

Booking বাতিল হয়, wallet credit ফেরত যায়, customer notification পায়। Artist-এর কোনো জরিমানা নেই।

### খ. Customer টাকা দিয়েছে

1. Promo code ছেড়ে দেয়, invoice void বা credit note করে।
2. Customer-কে `দেওয়া টাকা - Stripe fee` wallet-এ দেয়।
3. আগে ব্যবহার করা wallet credit ফেরত দেয়।
4. Artist-এর `cancelBookingCount` ১ বাড়ে।
5. জরিমানা হিসাব করে `Penalty` record বানায়।
6. Booking `cancelled`, payment `refunded` হয়।
7. Artist নিজে বাতিল করলে ওই দিনটা calendar-এ block হয়।
8. Credit note PDF বানায়।
9. Customer-কে অন্য artist দেখায় (সর্বোচ্চ ৬টা service)।
10. History, notification আর live update যায়।

### জরিমানা (default, admin বদলাতে পারে)

| Booking-এর দাম (AUD) | ১৪ দিন বা বেশি আগে | ৪৮ ঘণ্টা থেকে ১৪ দিন | ৪৮ ঘণ্টার মধ্যে |
| --- | --- | --- | --- |
| ৩০০ পর্যন্ত | ২০ | ৩০ | ৫০ |
| ৩০১ থেকে ১৫০০ | ৫০ | ৫০ | ১০০ |
| ১৫০০-এর বেশি | ৫০ | ১০০ | ২৫০ |

- জরিমানা থাকলে artist-কে নতুন booking দেওয়া যায় না, search-এও দেখায় না।
- ৪৮ ঘণ্টার মধ্যে হলে account `suspended` হয়।
- জরিমানা মিটে গেলে block উঠে যায়।

## ৫. Admin বাতিল করলে (`cancelBooking`)

1. Promo code ছেড়ে দেয়, invoice void বা credit note করে।
2. Customer-কে পুরো টাকা wallet-এ দেয়, fee কাটে না।
3. আগে ব্যবহার করা wallet credit ফেরত দেয়।
4. Booking `cancelled` হয়।
5. History লেখে, দুজনকে notification পাঠায়।

## ৬. নিজে নিজে বাতিল (cron job)

Code: `apps/server/src/app/jobs/booking.jobs.ts`

| কখন | কী হয় |
| --- | --- |
| Artist ২৪ ঘণ্টায় accept করেনি, বা appointment-এর সময় এসে গেছে | `declined` |
| Accept-এর পর ১ ঘণ্টায় ২০% দেয়নি | `cancelled`, wallet credit ফেরত |
| ৮০% কাটা যায়নি, ২ ঘণ্টাতেও ঠিক করেনি | `cancelled`, `২০% - fee` wallet-এ |

## ৭. Customer না এলে (no-show)

1. শুরুর সময়ের ১৫ মিনিট পর artist `POST /:id/report-no-show` ডাকে।
2. ৮০% বাকি থাকলে কাটার চেষ্টা হয়।
3. Status `no_show_pending` হয়।
4. Admin `POST /:id/verify-no-show` দিয়ে যাচাই করে।
5. মানলে: status `no_show`, artist পুরো payout পায়। ৮০% কাটা না থাকলে payout `pending` থাকে।
6. না মানলে: status আবার `confirmed`।

## ৮. খেয়াল করার বিষয় (কোড পড়ে পাওয়া, চালিয়ে পরীক্ষা করা হয়নি)

- **টাইমজোন:** বাতিলের সময় হিসাব সার্ভারের লোকাল সময়ে হয়, `Australia/Sydney` ধরে না।
- **চলমান কাজ:** `in_progress` আর `no_show_pending` booking বাতিল করা আটকানো নেই।
- **Wallet credit:** ২৪ ঘণ্টার মধ্যে customer বাতিল করলে আগে ব্যবহার করা wallet credit ফেরত দেওয়ার কোড নেই।
- **Promo code:** Artist টাকা দেওয়ার আগে বাতিল করলে promo code ছাড়ার কোড নেই।
