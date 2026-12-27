# Quote slot আর timezone

2026-12-27

Artist দাম পাঠানোর পর slot book দেখানো সম্ভব, তবে এখনকার code customer request পাঠালেই slot আটকে দেয়। Timezone-এর নিয়ম: appointment-এর সময় ধরা হবে **যেখানে service হবে সেখানকার timezone-এ**, customer বা artist-এর phone-এর timezone-এ না।

Backend-এ পরিবর্তনগুলো করা হয়েছে (এখনো commit বা deploy হয়নি)। কী হয়েছে আর কী বাকি, তা শেষের ৬ নম্বর অংশে।

## ১. Slot কখন book দেখাবে

| অবস্থা | এখন | প্রস্তাবিত নিয়ম |
| --- | --- | --- |
| Customer request পাঠিয়েছে (`requested`) | আটকায় | আটকাবে না, অনেকে request করতে পারবে |
| Artist দাম পাঠিয়েছে (`quoted`) | আটকায় | আটকাবে |
| Customer accept করেছে | আটকায় | আটকাবে |

এই নিয়মে যা হবে:

- একই সময়ের ৩টা request থেকে artist শুধু একজনকে দাম পাঠাতে পারবে। বাকিদের বেলায় "already booked" error আসবে।
- সেই দাম accept, decline বা expire না হওয়া পর্যন্ত slot আটকে থাকবে (default ৭ দিন)।
- দাম পাঠানোর আগে কেউ normal booking করলে slot সে পাবে।
- Artist একই সাথে দুইজনকে দাম পাঠানোর চেষ্টা করলে যেন দুটোই পার না হয়, backend-এ সেটা আটকাতে হবে।

Backend-এ যেসব জায়গায় একই নিয়ম বসাতে হবে:

- [x] Quote-এর slot check
- [x] Normal booking-এর slot check
- [x] Calendar আর খালি slot-এর list
- [x] Reschedule-এর check
- [x] দিনের booking limit

কোনো একটা বাদ পড়লে এক screen-এ খালি আর অন্য screen-এ booked দেখাবে।

## ২. Timezone

Australia-তে একাধিক timezone আছে, তাই `Australia/Sydney` সবার জন্য ধরা যাবে না।

| এলাকা | Timezone | Daylight saving |
| --- | --- | --- |
| Sydney, Canberra | `Australia/Sydney` | আছে |
| Melbourne | `Australia/Melbourne` | আছে |
| Hobart | `Australia/Hobart` | আছে |
| Brisbane, Gold Coast | `Australia/Brisbane` | নেই |
| Adelaide | `Australia/Adelaide` | আছে |
| Darwin | `Australia/Darwin` | নেই |
| Perth | `Australia/Perth` | নেই |

### কার timezone ধরা হবে

| Visit type | Appointment-এর timezone |
| --- | --- |
| `home_visit` | Customer-এর address-এর |
| `salon_visit` | Artist-এর salon-এর |

Artist-এর working hours, break, blocked date আর vacation থাকবে artist-এর নিজের timezone-এ।

### উদাহরণ

Artist থাকেন Tweed Heads-এ (Sydney time), customer Gold Coast-এ (Brisbane time)। দুই জায়গা পাশাপাশি, কিন্তু February-তে সময়ের পার্থক্য ১ ঘণ্টা।

- Customer বেছে নিলেন `2027-02-10`, `10:00`। এটা Brisbane time।
- Database-এ থাকবে `2027-02-10T00:00:00Z`।
- Artist-এর calendar-এ এই সময় `11:00` (Sydney time)। Slot check এই সময় দিয়ে হবে।
- দুই app-এই appointment দেখাবে "10:00 (Brisbane time)"। দ্বিতীয় কোনো সময় দেখাবে না।

### Backend-এ যা লাগবে

- Booking-এ শুধু `timezone` save হয়। `startAt`, `endAt`, `bookingDateLocal` response পাঠানোর সময় হিসাব হয়, তাই reschedule-এর পরও পুরনো থেকে যায় না।
- `timezone` বের হবে service-এর জায়গার latitude/longitude থেকে, যেমন `geo-tz` package দিয়ে। শুধু state দেখে বের করা যাবে না, যেমন Broken Hill NSW-তে হলেও Adelaide time মানে।
- Slot overlap মেলাতে হবে `startAt` ও `endAt` দিয়ে, `startTime` লেখা দিয়ে না।
- Working hours আর দিনের limit মেলানোর আগে `startAt` ও `endAt`-কে artist-এর timezone-এ convert করতে হবে।
- ৭ দিন আগে balance কাটা, ২৪ ঘণ্টার নিয়ম, reminder, complete ও no-show, সব `startAt` থেকে হিসাব হবে।
- পুরনো booking-এ `timezone` না থাকলে Sydney time ধরা হয়, আগের মতোই।

### App কী করবে

| কী | Backend কী পাঠাবে | App কী করবে |
| --- | --- | --- |
| Appointment-এর তারিখ ও সময় | `bookingDateLocal`, `startTime`, `endTime`, `timezone` | যেমন আছে তেমনই দেখাবে। Timezone আলাদা হলে শুধু শহরের নাম যোগ করবে |
| Deadline (`validUntil`, `respondBy`, `balanceChargeAt`) | UTC | যে দেখছে তার phone-এর সময়ে দেখাবে, countdown-এ সরাসরি ব্যবহার করবে |

Response-এর নমুনা:

```json
{
  "bookingDateLocal": "2027-02-10",
  "startTime": "10:00",
  "endTime": "13:00",
  "timezone": "Australia/Brisbane",
  "startAt": "2027-02-10T00:00:00.000Z",
  "endAt": "2027-02-10T03:00:00.000Z"
}
```

- Request পাঠানোর সময় app service-এর জায়গার `YYYY-MM-DD` আর `HH:mm` পাঠাবে, UTC-তে convert করবে না।
- Time picker-এর পাশে লিখতে হবে কোন শহরের সময়।
- `+10` বা `+11` হাতে বসানো যাবে না।
- `bookingDate`-এর raw মান app ব্যবহার করবে না।

## ৩. App-এ সময় কীভাবে দেখাবে

দুই timezone-এর সময় পাশাপাশি দেখালে user গুলিয়ে ফেলবে। তাই app-এ একটাই সময় থাকবে: যেখানে service হবে সেখানকার সময়। Customer আর artist দুজনই একই সংখ্যা দেখবেন।

| পরিস্থিতি | App-এ লেখা |
| --- | --- |
| সবাই একই timezone-এ (বেশিরভাগ booking) | `10 Feb, 10:00 AM` |
| Timezone আলাদা | `10 Feb, 10:00 AM (Brisbane time)` |

Artist অন্য timezone-এর কাজকে নিজের সময় ভেবে ভুল করতে পারেন। তাই ওই ক্ষেত্রে শহরের নামটা চোখে পড়ার মতো রাখতে হবে, আর booking confirm-এর সময় একবার জানিয়ে দিতে হবে।

## ৪. Profile থেকে timezone নেওয়া

শুধু customer-এর profile-এর timezone যথেষ্ট না। Sydney-র customer Perth-এর কোনো অনুষ্ঠানের জন্য book করলে সময় হবে Perth-এর।

তাই location save করার সময় backend নিজেই latitude/longitude থেকে timezone বের করে রাখবে। User-কে কিছু বাছতে হবে না।

| কোথায় রাখা হবে | কী কাজে লাগবে |
| --- | --- |
| Address | `home_visit`-এর appointment-এর সময় |
| Artist profile | `salon_visit`-এর সময়, working hours, blocked date |
| Booking (উপরের একটা থেকে copy) | পরে address বা profile বদলালেও পুরনো booking ঠিক থাকবে |

## ৫. Customer আর artist আলাদা শহরে হলে

Customer এখন কোথায় আছেন সেটা ব্যাপার না, service কোথায় হবে সেটাই আসল। ধরা যাক customer Sydney-তে, artist Brisbane-এ।

| পরিস্থিতি | কী হবে | Timezone |
| --- | --- | --- |
| Customer artist-এর salon-এ যাবেন | Booking হবে | Brisbane |
| Artist যাবেন customer-এর Brisbane-এর কোনো ঠিকানায় | ঠিকানা travel radius-এর ভেতরে হলে হবে | Brisbane |
| Artist যাবেন customer-এর Sydney-র বাসায় | সাধারণত হবে না, radius-এর বাইরে | প্রযোজ্য না |
| Artist-এর radius অনেক বড় বা limit নেই | হবে | Service-এর ঠিকানার |

দূরের booking-এ খেয়াল রাখতে হবে:

- Artist-এর travel radius `0` বা খালি থাকলে কোনো দূরত্বই আটকায় না।
- Quote-এ travel fee `0`, তাই যাতায়াতের খরচ artist-কে quote-এর দামের ভেতরে ধরতে হবে।
- Quote-এর slot check শুধু সময় overlap দেখে, আসা-যাওয়ার সময় ধরে না। দূরের কাজের ঠিক পরেই আরেকটা booking পড়ে যেতে পারে।

**সিদ্ধান্ত বাকি:** artist কি অন্য শহরে গিয়ে কাজ করবেন? করলে যাতায়াতের জন্য আগে-পরে বাড়তি সময় আটকাতে হবে। korbe but akhn kicu korar dorkar nai aitar jonno

## ৬. Implement করার পর অবস্থা

### App developer-এর জন্য যা বদলেছে

| API | পরিবর্তন |
| --- | --- |
| Booking ও quote-এর সব response | `timezone`, `bookingDateLocal`, `startAt`, `endAt` যোগ হয়েছে |
| `GET /quotes/:id` | `schedule.timezone` যোগ হয়েছে |
| `POST /quotes/preview` | `timezone` যোগ হয়েছে, time picker-এর পাশে দেখান |
| `GET /quotes/slot-check` | home visit হলে `visitType=home_visit` আর `address=<id>` পাঠান |
| `GET /schedules/slots/:artistId` | home visit হলে `addressId=<id>` পাঠান; সময়গুলো সেই address-এর timezone-এ আসবে, সাথে `timezone` |

### যা পরীক্ষা করা হয়েছে

- Type-check: নতুন কোনো error নেই। `booking.emails.ts`-এর কয়েকটা error আগে থেকেই ছিল।
- আগের ১৮টা unit test pass করেছে।
- Temporary database-এ: request slot আটকায় না, দাম পাঠানো quote আটকায়, দুই timezone-এর একই মুহূর্ত ধরা পড়ে, slot list আর month calendar চলে।
- API দিয়ে পুরো flow (request, দাম, accept, payment, reschedule) এখনো চালানো হয়নি।

### Deploy-এর আগে

- নতুন package: `geo-tz` (server), `moment-timezone` (db)। `pnpm-lock.yaml` update হয়েছে।
- পুরনো booking-এ timezone বসানোর script: `apps/server/src/scripts/backfill-booking-timezone.ts`। আগে `--apply` ছাড়া চালিয়ে ফল দেখুন। Script-টা এখনো চালানো হয়নি।

### যা বাকি

- Email, notification আর PDF-এ এখনো শহরের নাম লেখা হয় না।
- দূরের কাজের যাতায়াতের জন্য বাড়তি সময় আটকানো হয়নি (artist অন্য শহরে যাবেন কি না, সিদ্ধান্ত বাকি)।
- আগে পাওয়া দুটো সমস্যা ঠিক করা হয়নি: `balancePayment.percentage` 50 আসে, আর পুরো টাকা দেওয়ার পরও `paymentSchedule` দুই row দেখায়।
