# Frontend developer-দের করণীয় (App + Dashboard) — 28 Dec

এটাই সর্বশেষ list (`App-Dashboard-Changes.md`-এর জায়গায়)। Frontend-এর code এই repo-তে নেই, তাই কোন screen কী ব্যবহার করে তা মিলিয়ে দেখা হয়নি।

**কোনটা live:** `bfb95a3` পর্যন্ত `main`-এ আছে। **"⏳" চিহ্নের গুলো এখনো commit / deploy হয়নি।**

---

## A. Mobile App — আগে এগুলো

### ১. Stripe onboarding (artist payout setup) ⏳

Stripe শেষে artist যাবে: `https://backend.stunneralert.com/payment/onboarding-complete` (server-এর `.env` বদলানোর পরে)।

- App যদি webview বন্ধ করে `stunneralert.com.au/success` ঠিকানা দেখে, তাহলে **নতুন ঠিকানাটাও ধরুন**।
- Page-এর "Return to app" button এই deep link খোলে:
  - সফল: `stunneralert://payment-result?status=success&type=onboarding`
  - পুরনো link: `stunneralert://payment-result?status=cancel&type=onboarding`
- `type=onboarding` পেলে **payment success/cancel message দেখাবেন না**। Webview বন্ধ করে `GET /api/v1/accounts` আবার ডেকে payout status দেখান।
- "Success" মানে details জমা হয়েছে, account চালু হয়েছে তা না। `status` দেখে সিদ্ধান্ত নিন।
- Onboarding link জমা রেখে পরে ব্যবহার করবেন না। প্রতিবার "Connect" চাপলে `POST /api/v1/accounts/connect` থেকে নতুন `url` নিন।

### ২. Quote budget

`POST /quotes`-এ `budgetMin` / `budgetMax` ১০০০-এর কম হলে error। App-এ দুটো field-এই একই minimum রাখুন। Budget না পাঠালে সমস্যা নেই।

### ৩. Timeline

`title` আর `description` server থেকে যা আসে **তাই দেখান**; app-এ নিজে থেকে "Booking Accepted" বা "20% deposit" লিখবেন না।

| কখন | এখন আসবে |
|---|---|
| Artist price পাঠালে (artist দেখে) ⏳ | Quote sent |
| Client quote চাইলে (artist দেখে) ⏳ | New Quote Request |
| Quote পুরো payment | You paid in full ($1000). |
| Advance ছাড়া হলে | Advance released to professional |

`milestone` আগের মতোই `artist_accepted` থাকে price পাঠানোর সময়। App যদি `milestone` দেখে icon বা লেখা বানায়, তাহলে `title` ব্যবহার করুন।

### ৪. আর যা করতে হবে

| কোথায় | কী করবেন |
|---|---|
| `DELETE /schedules/:id` | `Authorization: Bearer` পাঠান |
| `GET /artist/all` | email, phone, licence, selfie, ABN, `location`, penalty field আর আসে না। `userDetails`-এ শুধু `_id`, `name`, `profileImage`, `verificationStatus` |
| Certificate যোগ করা | file upload করুন; আমাদের S3-র URL হাতে লিখে দিলে `400` |
| OTP ৫ বার ভুল | `429`: message দেখান, resend ১৫ মিনিট বন্ধ |
| "Pay balance" / "Confirm payment" | চাপার পর button disable, তারপর booking refresh |

### ৫. Error: server-এর `message` দেখান

| কখন | Code |
|---|---|
| Appointment শুরুর পরে customer cancel | `400` |
| Payment চলা অবস্থায় cancel, বা একই payment দুবার | `400` |
| Deposit ছাড়া reschedule | `400` |
| Deposit কাটার মাঝে booking cancel/expire; decline দুবার | `409` → booking refresh |
| ছুটি, কাজের সময়ের বাইরে, break, রাত ১২টা পার হওয়া booking | `409` → slot refresh |
| Booking থাকা দিনে ছুটি / date block | `409` |
| ১৪ দিনের মধ্যে unsigned completed booking থাকলে account delete | `409` |
| অন্যের booking, service, chat | `403` / `404`; socket-এ `chat:error` |

### ৬. জানা থাকলে ভালো

- Penalty checkout link খোলা থাকলে একই `checkoutUrl` ফেরত আসে; pay হয়ে গেলে `400`।
- Signup verify না করা email দিয়ে আবার করলে নতুন নাম, password, role বসে।
- Late cancel-এ যা দিয়েছে তার বেশি কখনো ফেরত যায় না।

---

## B. Dashboard (Admin)

| কোথায় | কী করবেন |
|---|---|
| Artist list আর verification screen | **`GET /api/v1/artist/admin/all`** (ADMIN / SUPER_ADMIN token) |
| Finance, `tab=refunds` | wallet refund row আসে (`TXN-<bookingNumber>-WALLET-REFUND`)। এতে শুধু `transactionId`, `type`, `status`, `currency`, `amount`, `createdAt`, `user`, `artist`; অন্য field না থাকলে table যেন না ভাঙে |
| `DELETE /schedules/:id` | token পাঠান |
| Cancel / decline / reschedule error | message দেখান, list refresh |

**Artist API:** query `page`, `limit` (সর্বোচ্চ ১০০), `searchTerm`, `sortBy`, `sortOrder`, `fromDate`, `toDate`। Response `data` + `meta`, প্রতি row-তে `userDetails`। এতে **সব** artist আসে (অসম্পূর্ণ, pending-ও), দরকার হলে `userDetails.status` দিয়ে বাছুন।

## C. Website (stunneralert.com.au)

`/success` এখন 404। Server-এর `STRIPE_RETURN_URL` backend page-এ বদলালে website-এ কিছু করতে হবে না।

---

## Test checklist

1. Artist onboarding: শেষ করে app-এ ফেরা; পুরনো link খুলে "expired" page।
2. $500 budget দিয়ে quote → error।
3. Quote: price পাঠানোর পর artist আর client দুজনের timeline।
4. Deposit fail (card 0341) → 4242 দিয়ে retry → balance `pending` থাকছে।
5. Dashboard: verification screen-এ licence/selfie, refunds tab।
