# দ্বিতীয় retest (28 Dec) — ৫টা সমস্যা, কারণ ও fix

অবস্থা: code ঠিক করা হয়েছে, **commit / push / deploy হয়নি**।
Test: নতুন ৭টা test pass (এর মধ্যে ৪টা fix-এর আগে fail করছিল), পুরনো money (22), security (21) ও unit (22) test pass। Type-check-এ আগের ৭টা error-ই আছে (`booking.emails.ts`), নতুন কোনো error নেই। আসল Stripe বা database দিয়ে কিছু চালানো হয়নি।

---

## ১. HIGH — deposit retry-র পরপরই $800 balance "captured"

**কী ভুল ছিল:** Stripe-এর invoice "paid" হলেই server ধরে নিত client balance দিয়েছে। কিন্তু টাকা না কেটেও invoice "paid" হতে পারে:

- invoice-এর total $0 (যেমন line item যোগ হওয়ার আগেই draft finalize হলো),
- Stripe-এর customer credit দিয়ে পুরোটা cover হলো,
- আমরা নিজেরাই "paid outside Stripe" mark করলাম।

তখন booking-এ balance "captured" হতো, **কোনো timeline entry ছাড়া**। আপনার দেখা লক্ষণের সাথে এটা মেলে।

**উদাহরণ:** $1000-এর booking, deposit $200 কাটা হলো। ৮ সেকেন্ড পরে $0 invoice "paid" হলো → app দেখাল $800 নেওয়া হয়ে গেছে, অথচ card থেকে কিছুই যায়নি।

**Fix:**
- শুধু তখনই captured হবে, যখন invoice-এ Stripe সত্যিই card থেকে টাকা নিয়েছে।
- Professional-এর RCTI invoice এই হিসাবে ধরা হবে না।
- খালি draft invoice আর reuse/finalize হবে না।
- একই customer-এর দুটো invoice একসাথে তৈরি হওয়ার ফাঁক বন্ধ।

**সৎ কথা:** `BK-2612-S20J`-তে ঠিক কী হয়েছিল তা **নিশ্চিত না** — live log আর Stripe আমি দেখতে পারিনি। উপরেরটা code পড়ে পাওয়া সবচেয়ে সম্ভাব্য কারণ।

### আপনাকে যা check করতে হবে (জরুরি)

1. Server log-এ খুঁজুন: `Balance paid directly via raised Stripe Invoice for booking BK-2612-S20J`। এটা থাকলে উপরের কারণ নিশ্চিত।
2. Stripe dashboard-এ এই booking-এর invoice ও payment দেখুন।
   - **$800-এর সফল charge নেই** → client-এর টাকা কাটা হয়নি, কিন্তু booking "paid" দেখাচ্ছে। এই অবস্থায় sign-off হলে artist এমন টাকার payout পেতে পারে যা আসেনি। booking-এর `balancePayment.status` আবার `pending` করতে হবে (`paidAt` খালি), আর `TXN-BK-2612-S20J-02` row ঠিক করতে হবে।
   - **$800-এর সফল charge আছে** → কারণটা অন্য। তখন আমাকে ওই সময়ের log দিন।
3. অন্য booking-ও check করুন: যেগুলোর balance "captured", তাদের `balancePayment.stripePaymentIntentId` Stripe-এ `succeeded` কিনা।

## ২. Stripe onboarding refresh link 404

**কারণ:** server-এর `.env`-এ URL `/api/v1/account/refresh`, কিন্তু route ছিল `/api/v1/accounts/refresh` (একটা `s`)।
**Fix:** দুটো ঠিকানাই এখন কাজ করে।
**খেয়াল রাখুন:** পুরনো `?account=...` ওয়ালা link আর চলবে না (security কারণে এখন token লাগে)। Artist app থেকে আবার "Connect" চাপলে নতুন link পাবে।

## ৩. Onboarding success page ভাঙা (404 / 502)

**কারণ:** `https://stunneralert.com.au/success` page-টা website-এর, এই repo-র না।
**Fix:** backend-এ একটা page বানিয়ে দিয়েছি: `/payment/onboarding-complete`।

**আপনাকে করতে হবে** — deploy-এর পরে server-এর `.env`-এ:

```
STRIPE_RETURN_URL=https://backend.stunneralert.com/payment/onboarding-complete
```

এটা না বদলালে সমস্যা থেকেই যাবে। **আগে app developer-কে জিজ্ঞেস করুন**: app যদি `stunneralert.com.au/success` ঠিকানা দেখে webview বন্ধ করে, তাহলে তাকেও নতুন ঠিকানা বসাতে হবে। বিকল্প: website-এ `/success` page-টা ঠিক করা, তখন `.env` বদলাতে হবে না।

## ৪. Quote timeline-এ ভুল লেখা

**আগে:** "paid in full ($1000)" এবং "Advance released" — দুই জায়গাতেই "You paid 20% deposit"।
**এখন:**
- Quote accepted → "You paid in full ($1000)." (অথবা deposit হলে "You paid the 20% deposit ($200).")
- Advance released → "Part of your payment was sent to your professional as an advance"

পুরনো booking-এর (যেমন `BK-2612-Z1YD`) timeline-ও ঠিক দেখাবে, database বদলাতে হবে না।

## ৫. Minimum quote budget শুধু app-এ ছিল

**Fix:** server-ও এখন $1000-এর কম `budgetMin` / `budgetMax` ফিরিয়ে দেয়। Budget একদম না দিলে আগের মতোই চলে।
**উদাহরণ:** $100–500 → error "Quote budget must be at least $1000"।
