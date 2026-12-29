# App আর Dashboard developer-দের করণীয়

Backend commit `cd4b529` (branch `qoutation_task`)। **এখনো push বা deploy হয়নি।** Frontend-এর code এই repo-তে নেই, তাই কোন screen কোন API ব্যবহার করে তা মিলিয়ে দেখা যায়নি।

## Dashboard-এর জন্য নতুন API (deploy-এর আগে dashboard বদলান)

`GET /artist/all` থেকে এখন email, phone, licence, selfie, ABN আসে না। Dashboard তার বদলে ব্যবহার করবে:

```
GET /api/v1/artist/admin/all
Authorization: Bearer <admin token>
```

- শুধু `ADMIN` আর `SUPER_ADMIN`।
- Query আগের মতোই: `page`, `limit` (সর্বোচ্চ ১০০), `searchTerm` (business তথ্য, নাম বা email), `sortBy`, `sortOrder`, `fromDate`, `toDate`।
- Response আগের মতো `data` আর `meta`। প্রতিটা row-তে profile-এর সব field, সাথে `userDetails` (name, email, phone, status, verificationStatus ইত্যাদি; password বা 2FA secret নয়)।
- **একটা পার্থক্য:** এখানে **সব** artist আসে, অসম্পূর্ণ, pending আর penalty থাকা-ও। শুধু চালু artist দেখাতে হলে `userDetails.status` দেখে বাছুন।
- এই API এখনো commit হয়নি।

---

## A. Mobile App

### অবশ্যই করতে হবে

| # | কোথায় | কী বদলেছে | App-এ কী করবেন |
| --- | --- | --- | --- |
| 1 | `DELETE /schedules/:id` | login লাগে, শুধু নিজেরটা | `Authorization: Bearer` পাঠান |
| 2 | Artist list (`GET /artist/all`) | শুধু public field আসে; `userDetails`-এ কেবল `_id`, `name`, `profileImage`, `verificationStatus`। `abn`, licence, selfie, `location`, penalty field আর নেই | এগুলো পড়লে সরান। `/artist/find` বদলায়নি |
| 3 | Certificate যোগ করা | আমাদের S3 bucket-এর URL type করে দিলে `400` | file upload করুন। বাইরের link চলবে |
| 4 | OTP (signup, password reset) | ৫ বার ভুল হলে নতুন code চাইতে `429`, ১৫ মিনিট | message দেখান, resend button বন্ধ রাখুন |

### নতুন error: message দেখাতে হবে

Server-এর `message` সরাসরি দেখালেই চলে।

| কখন | Code | কার |
| --- | --- | --- |
| Appointment শুরু হওয়ার পরে cancel | `400` | Customer। Cancel button লুকিয়ে রাখা ভালো |
| Payment চলা অবস্থায় cancel | `400` | দুজনই। কিছুক্ষণ পরে আবার চেষ্টা |
| "Pay balance" বা "Confirm payment" দুবার চাপা | `400` | Customer। চাপার পর button disable করুন, তারপর booking refresh |
| Deposit কাটার মাঝে booking cancel বা expire | `409` | দুজনই। booking refresh |
| Decline দুবার | `409` | Artist |
| Deposit ছাড়া reschedule | `400` | দুজনই (আগে artist পারত) |
| ছুটি, বন্ধের দিন, কাজের সময়ের বাইরে বা break-এ booking | `409` | Customer। slot list refresh |
| রাত ১২টা পার হওয়া booking | `409` | Customer |
| Booking থাকা দিনে ছুটি বা date block | `409` | Artist। কোন booking আটকাচ্ছে message-এ আছে |
| Unsigned completed booking (শেষ ১৪ দিন) থাকলে account delete | `409` | দুজনই |
| অন্যের booking-এর timeline | `403` / `404` | দুজনই |
| Chat বা bug report-এ অন্যের `bookingId` | `403` / `404` | দুজনই |
| অন্যের service বদলানো বা মোছা | `403` / `404` | Artist |
| Socket `booking:join` অন্যের booking-এ | `chat:error` event | দুজনই। event-টা handle করুন |

### আচরণ বদলেছে, সাধারণত code বদলাতে হবে না

- **Penalty checkout:** আগের link খোলা থাকলে সেই একই `checkoutUrl` আর `sessionId` ফেরত আসে। Pay হয়ে গেলে `400`।
- **Stripe onboarding refresh link:** `?account=` এর বদলে `?token=`, ২৪ ঘণ্টা চলে। আগের পাঠানো link আর কাজ করবে না। Refresh URL যদি app-এর কোনো page হয়, তাহলে `token` parameter-টা server-এ পাঠাতে হবে।
- **Signup:** verify না করা email দিয়ে আবার signup করলে নতুন নাম, password আর role বসে।
- **Late cancel:** পুরো payment করা booking-এ wallet credit আলাদা করে ফেরত যায় না। যা দিয়েছে তার বেশি কখনো ফেরত যায় না।

---

## B. Dashboard (Admin)

| # | কোথায় | কী বদলেছে | Dashboard-এ কী করবেন |
| --- | --- | --- | --- |
| 1 | Artist list আর verification screen | private field আর `/artist/all`-এ নেই | `GET /artist/admin/all` ব্যবহার করুন (উপরে দেখুন) |
| 2 | Finance overview, `tab=refunds` | wallet refund row-ও আসে: `transactionId` = `TXN-<bookingNumber>-WALLET-REFUND`, `type` = `REFUND`, `status` = `REFUNDED` | এই row-তে শুধু `transactionId`, `type`, `status`, `currency`, `amount`, `createdAt`, `user`, `artist` থাকে। অন্য field না থাকলেও যেন table না ভাঙে |
| 3 | `DELETE /schedules/:id` | login লাগে | token পাঠান |
| 4 | Booking cancel | appointment শুরুর পরেও admin পারে; payment চলা অবস্থায় `400` | message দেখান |
| 5 | Booking decline | আগেই handle হয়ে থাকলে `409` | list refresh |
| 6 | Reschedule | deposit ছাড়া `400` | message দেখান |

---

## Test করার ছোট checklist

1. Artist list আর artist profile screen ঠিক দেখাচ্ছে।
2. Dashboard-এর artist verification screen-এ licence আর selfie দেখা যাচ্ছে (নতুন `/artist/admin/all` দিয়ে)।
3. Schedule delete হচ্ছে।
4. OTP ভুল দিলে সঠিক message।
5. Booking, deposit, balance payment, cancel: Stripe test mode-এ একবার করে।
6. Dashboard-এর refunds tab।
