# তৃতীয় retest — কোথায় সমস্যা (28 Dec)

আমি শুধু check করেছি, **কোনো code বদলাইনি**। আগের fix (`bfb95a3`) `main`-এ merge হয়েছে (PR #68) এবং live-এ চলছে, কারণ নতুন `/payment/onboarding-complete` page 200 দিচ্ছে।

| # | Issue | ফলাফল | কী লাগবে |
|---|---|---|---|
| 1 | Refresh link 401 | route ঠিক আছে; সম্ভবত পুরনো link। **নিশ্চিত না** | নতুন link দিয়ে test |
| 2 | Success page 404 | নিশ্চিত: `.env` / website | GitHub secret বদলানো |
| 3 | Artist timeline "Booking Accepted" | নিশ্চিত: code bug | code fix |
| 4 | S20J-এর $800 | test হয়নি | Stripe check |

## ১. Refresh link 401

**Live check:**
- `/api/v1/account/refresh` (token ছাড়া) → 401 "Invalid JWT token"
- `/api/v1/accounts/refresh` (token ছাড়া) → একই

আগের 404 আর নেই। Token ছাড়া 401 আসাটা **ইচ্ছাকৃত**: না হলে যে কেউ অন্য artist-এর account id দিয়ে তার onboarding খুলতে পারত।

401 আসতে পারে যদি:
- link পুরনো (`?account=acct_...`, deploy-এর আগে বানানো) → সবচেয়ে সম্ভাব্য,
- `?token=...` কেটে গেছে,
- link ২৪ ঘণ্টার পুরনো (তখন লেখা আসে "JWT token has expired")।

**Test:** artist app থেকে আবার "Connect" চাপুন, নতুন link নিন। Link reload করলে বা আবার খুললে Stripe `.../refresh?token=eyJ...` এ পাঠাবে, সেখান থেকে আবার Stripe-এ যাওয়ার কথা। এতেও 401 এলে পুরো URL-টা (token-এর প্রথম কয়েক অক্ষর সহ) আর error লেখাটা দিন। নতুন token দিয়ে live-এ আমি test করতে পারিনি, কারণ artist login লাগে।

**একটা দুর্বলতা:** fail হলে artist কাঁচা JSON error দেখে। "App-এ ফিরে আবার Connect চাপুন" লেখা একটা page দেখানো ভালো।

## ২. Success page 404

`https://stunneralert.com.au/success` → **404** (website-এর home page 200)। এই page website-এর, backend-এর না।

**আগের দফায় আমার পরামর্শ অসম্পূর্ণ ছিল।** `deploy.yml` প্রতি deploy-এ GitHub secret `ENV_FILE` থেকে server-এর `.env.development` নতুন করে লেখে। তাই server-এ হাতে বদলালে পরের deploy-এ মুছে যাবে।

**করণীয়:** GitHub → Settings → Secrets and variables → Actions → `ENV_FILE`-এ এই line বদলান, তারপর আবার deploy:

```
STRIPE_RETURN_URL=https://backend.stunneralert.com/payment/onboarding-complete
```

Secret-এর পুরনো value GitHub দেখায় না, তাই **পুরো file-টা** আবার বসাতে হবে (server-এর `.env.development` থেকে copy করে নিন)। বদলানোর পর artist-কে নতুন link নিতে হবে।

আগে app developer-কে জিজ্ঞেস করুন app `/success` ঠিকানা দেখে webview বন্ধ করে কিনা। বিকল্প: website-এ `/success` page বানানো।

## ৩. Artist timeline-এ "Booking Accepted"

**কোথায়:**
- `apps/server/src/app/modules/Quote/quote.services.ts` (প্রায় line 615): price পাঠালে "Quote sent" entry রাখা হয় `ARTIST_ACCEPTED` milestone দিয়ে। Client-এর লেখা দেওয়া আছে, **artist-এর লেখা দেওয়া নেই**।
- `apps/server/src/app/modules/Booking/booking.services.ts` (প্রায় line 6005): artist-এর লেখা না থাকলে এই milestone-এ default বসে: "Booking Accepted / You accepted ... booking request"।

**উদাহরণ:** artist $900 price পাঠাল → client দেখে "Quote received" (ঠিক), artist দেখে "Booking Accepted" (ভুল, client এখনো accept করেনি)।

**Fix:** "Quote sent" হলে artist-কে "Quote sent — আপনি price পাঠিয়েছেন" দেখানো। পুরনো entry-তেও ভুল লেখা save হয়ে আছে, তাই পড়ার সময় ঠিক করতে হবে।

**একই ধরনের আরেকটা (code পড়ে পাওয়া):** "Quote requested" entry `BOOKING_CREATED` দিয়ে রাখা, তাই artist দেখে "New Booking Request", আর client দেখে "Booking request submitted"। এটাও একসাথে ঠিক করা উচিত।

## ৪. S20J-এর আগে কাটা $800

আগের fix শুধু **নতুন** booking-এ এটা আটকাবে; `BK-2612-S20J`-এর data নিজে থেকে ঠিক হবে না। আর আমার ধরা কারণটা ওই booking-এর log/Stripe দেখে প্রমাণ করা হয়নি।

**Check করুন:** Stripe-এ এই booking-এর $800 সফল charge আছে কিনা।
- **আছে** → টাকা সত্যিই আগে কাটা হয়েছে, কারণ অন্য। Server log দিন।
- **নেই** → শুধু database-এ "paid" দেখাচ্ছে। Sign-off-এর আগে `balancePayment` আবার `pending` করতে হবে, নইলে artist না-আসা টাকার payout পেতে পারে।

নতুন test-এর জন্য: card 0341 দিয়ে deposit fail → 4242 দিয়ে retry, কয়েকবার। প্রতিবার balance `pending` থাকার কথা।
