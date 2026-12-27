# Quotation flow: backend প্রশ্নের উত্তর

2026-12-26

Backend code দেখে উত্তর দেওয়া হলো। Server চালিয়ে কোনো request পাঠানো হয়নি, তাই নিচের JSON code থেকে বানানো নমুনা।

## সংক্ষেপে উত্তর

| প্রশ্ন | উত্তর |
| --- | --- |
| Field-এর নাম | নিচে দেওয়া আছে। অনুমান করা নামগুলো এর সাথে মিলিয়ে নিন। |
| Accept-এ `pm_...` পাঠানো | ঠিক আছে। |
| Budget 1000-এর বেশি | এটা app-এর নিয়ম। Server এটা check করে না। |
| Stripe key | Backend-এর local `.env.development`-এ test key আছে। App-এর `.env` আলাদাভাবে দেখতে হবে। |

## GET /quotes/:id response-এর field-এর নাম

`data`-র ভেতরে পাঁচটা key আছে: `booking`, `breakdown`, `preview`, `schedule`, `consent`। `breakdown` আর `preview.breakdown` একই জিনিস। `paymentSchedule` আছে `preview`-এর ভেতরে।

নমুনা ধরা হয়েছে: artist price 1500, artist GST registered, দাম পাঠানো হয়েছে কিন্তু accept হয়নি। তারিখ, id আর ঠিকানার মান কাল্পনিক।

```json
{
  "success": true,
  "message": "Quote retrieved successfully",
  "data": {
    "booking": {
      "_id": "...",
      "bookingNumber": "BK-2612-A1B2",
      "source": "quote",
      "status": "requested",
      "customer": { "_id": "...", "name": "...", "profileImage": "..." },
      "artist": { "_id": "...", "name": "...", "profileImage": "..." },
      "visitType": "home_visit",
      "serviceLocationSnapshot": { "address": "...", "suburb": "...", "state": "NSW", "postalCode": "2000", "coordinates": [151.2, -33.8] },
      "bookingDate": "2027-02-09T13:00:00.000Z",
      "startTime": "10:00",
      "endTime": "13:00",
      "durationMinutes": 180,
      "guestCount": 3,
      "servicePrice": 1500,
      "travelFee": 0,
      "parkingFee": 0,
      "grossAmount": 1500,
      "gstAmount": 150,
      "totalBookingPrice": 1650,
      "quote": {
        "status": "quoted",
        "eventType": "Wedding",
        "requirements": "Bridal makeup",
        "budgetMin": 1500,
        "budgetMax": 2000,
        "quotedAmount": 1500,
        "quotedNote": "...",
        "quotedAt": "2026-12-26T02:00:00.000Z",
        "validUntil": "2027-01-02T02:00:00.000Z",
        "respondBy": "2026-12-29T01:00:00.000Z"
      },
      "initialPayment": { "percentage": 20, "amount": 330, "status": "pending" },
      "balancePayment": { "percentage": 50, "amount": 1320, "status": "pending", "dueDate": "2027-02-02T23:00:00.000Z" },
      "advancePayment": { "percentage": 30, "amount": 495, "status": "pending", "refundable": false, "releaseDate": null, "releasedAt": null }
    },
    "breakdown": {
      "servicePrice": 1500,
      "travelFee": 0,
      "parkingFee": 0,
      "grossAmount": 1500,
      "serviceGst": 150,
      "totalBookingPrice": 1650,
      "initialDepositAmount": 330,
      "advanceAmount": 495,
      "balanceDueAmount": 1320,
      "upfrontAmount": 330,
      "platformCommissionPercentage": 20,
      "platformCommissionAmount": 300,
      "platformCommissionGst": 30,
      "totalPlatformEarnings": 330,
      "stripeInitialFee": 5.75,
      "stripeAdvanceFee": 22.08,
      "stripeBalanceFee": 22.08,
      "advanceNetToArtist": 472.92,
      "artistNetPayout": 1297.92
    },
    "preview": {
      "quote": { "quotedAmount": 1500 },
      "travel": { "visitType": "home_visit", "distanceKm": 8.4, "travelFee": 0, "parkingFee": 0 },
      "artist": { "id": "...", "businessName": "...", "isGstRegistered": true, "travelRadius": 30 },
      "taxConfig": { "gstPercentage": 10, "stripeGstTaxRateId": null },
      "breakdown": { "...": "উপরের breakdown-এর মতোই" },
      "paymentSchedule": [
        { "stage": "deposit", "percent": 20, "amount": 330, "when": "When you accept the quote", "refundable": "Refunded as wallet credit (less processing fee) until 7 days before" },
        { "stage": "balance", "percent": 80, "amount": 1320, "when": "7 days before the booking", "refundable": "Partly refunded as wallet credit if you cancel after it is charged" }
      ]
    },
    "schedule": {
      "bookingDate": "2027-02-10",
      "startTime": "10:00",
      "endTime": "13:00",
      "durationMinutes": 180,
      "artistMustReplyBy": "2026-12-29T01:00:00.000Z",
      "customerMustAcceptBy": "2027-01-02T02:00:00.000Z",
      "advanceReleaseAt": null,
      "advanceReleasedAt": null,
      "balanceChargeAt": "2027-02-02T23:00:00.000Z",
      "eventStartsAt": "2027-02-09T23:00:00.000Z"
    },
    "consent": { "text": "I agree that a 20% deposit is charged now ...", "version": "quote-terms-v2" }
  }
}
```

`booking`-এ আরও কিছু field আসে। এখানে শুধু quote screen-এ লাগার মতোগুলো রাখা হয়েছে।

App-এ খেয়াল রাখার বিষয়:

- Id-র নাম `_id`। শুধু `preview.artist`-এ `id`।
- `paymentSchedule`-এ নাম `percent`, কিন্তু `booking`-এর payment object-এ `percentage`।
- `paymentSchedule[].refundable` একটা লেখা (string), true/false না।
- দাম পাঠানোর আগে `breakdown` = `null` আর `paymentSchedule` = `[]`।
- Booking 7 দিনের ভেতরে হলে accept-এর আগে `paymentSchedule`-এ একটাই row আসে: `stage: "full"`, `percent: 100`।

Backend-এর দুটো সমস্যা, app যেন এগুলোর উপর ভরসা না করে:

- `booking.balancePayment.percentage` আসে 50, অথচ `amount` হলো 80%। Percent দেখাতে `paymentSchedule` ব্যবহার করুন।
- 7 দিনের ভেতরের booking পুরো টাকায় accept করার পরও `paymentSchedule` deposit ও balance দুই row দেখায়। Accept-এর পর অবস্থা দেখাতে `booking.initialPayment.status` আর `booking.balancePayment.status` ব্যবহার করুন।

## Accept-এ paymentMethodId

হ্যাঁ, Stripe-এর `pm_...` পাঠানো ঠিক। Server `pm_...` আর database-এর card `_id`, দুটোই নেয়।

- Card আগে `POST /payment-methods/add` দিয়ে save থাকতে হবে, এবং এই customer-এর হতে হবে। না হলে 403।
- `paymentMethodId` না পাঠালে default card থেকে কাটে। Default card না থাকলে 400।
- Card-এ 3D Secure লাগলে accept 400 দেয়। তখন অন্য card নিতে বলুন।
- `POST /bookings/:id/pay-balance`-ও দুই ধরনের id নেয়।

## Budget validation নিয়ম

1000-এর বেশি রাখার সিদ্ধান্ত guide-এর "App er niyom" অনুযায়ী ঠিক আছে। Guide-এর উদাহরণ 500/1000 ভুল, ওটা 1500/2000 হওয়া উচিত।

Server এই নিয়ম check করে না। সে শুধু দেখে budget ঋণাত্মক কি না, আর `budgetMax` যেন `budgetMin`-এর কম না হয়। দুটো field-ই server-এ optional।

তাই নিয়মটা এখন শুধু app-এই আটকাবে। Server-এও চাইলে আলাদা backend পরিবর্তন লাগবে।

## Flow test ও Stripe key

Backend-এর local `apps/server/.env.development`-এ Stripe test key আর webhook secret আছে। App-এর `.env`-এ শুধু publishable key (`pk_test_...`) দিন, secret key কখনো না। দুই key একই Stripe account-এর হতে হবে।

Test শুরুর আগে যা লাগবে:

- [ ] Test customer: save করা card (`4242 4242 4242 4242`) আর artist-এর travel radius-এর ভেতরে address
- [ ] Test artist: active, profile সম্পূর্ণ, Stripe Connect test onboarding শেষ, location আর working schedule দেওয়া

তারিখ বাছাই:

- 7 দিনের বেশি পরের তারিখ: accept-এ 20% কাটবে। বাকি 80% সাথে সাথে কাটবে না।
- 2 থেকে 7 দিনের মধ্যে: accept-এ 100% কাটবে।
- Complete আর Sign appointment শুরুর পরেই test করা যাবে। একবারে পুরো flow চালাতে test database-এ তারিখ বদলাতে হতে পারে, নাহলে অপেক্ষা করতে হবে।

পুরো flow এখনো চালানো হয়নি।
