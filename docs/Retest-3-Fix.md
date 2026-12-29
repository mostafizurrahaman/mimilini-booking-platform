# তৃতীয় দফার fix (28 Dec)

অবস্থা: code ঠিক করা হয়েছে, **commit / push / deploy হয়নি**। সব test pass (নতুন 8, money 22, security 21, unit 22)। Type-check-এ আগের ৭টা error-ই আছে। Page-গুলো browser-এ দেখে যাচাই করিনি।

## ১. আপনার `.env` link

```
STRIPE_SUCCESS_URL=https://backend.stunneralert.com/payment/success
STRIPE_CANCEL_URL=https://backend.stunneralert.com/payment/cancel
STRIPE_REFRESH_URL=https://backend.stunneralert.com/api/v1/account/refresh
STRIPE_RETURN_URL=https://backend.stunneralert.com/payment/onboarding-complete
```

- `success` আর `cancel` page আগে থেকেই আছে, live-এ 200 দিচ্ছে।
- `onboarding-complete` page এখন একই design-এ বানানো (deploy-এর পরে নতুন design দেখাবে)।
- **GitHub secret `ENV_FILE`-এ বদলান** (server-এ হাতে বদলালে পরের deploy-এ মুছে যায়), তারপর deploy।

## ২. Refresh link-এর 401

এখানে আলাদা কোনো "authorization middleware" নেই, login লাগে না। 401 আসে link-এর `token` না থাকলে বা পুরনো হলে।

**Token check আমি তুলিনি।** তুলে দিলে `?account=acct_...` দিয়ে যে কেউ অন্য artist-এর payout setup link পেতে পারে, আর Stripe form-এ নিজের তথ্য বসানোর সুযোগ পেতে পারে। ক্ষতিটা artist-দের টাকার।

**যা করেছি:** কাঁচা JSON error-এর বদলে এখন page দেখায়: "This link has expired — open the app and tap Connect again"। নতুন link ঠিকমতো Stripe-এ নিয়ে যাওয়ার কথা।

তবুও যদি token check তুলতে চান, জানান যে উপরের ঝুঁকিটা বুঝেছেন, তখন আলোচনা করব।

## ৩. Artist timeline

| কখন | আগে artist দেখত | এখন |
|---|---|---|
| Price পাঠালে | Booking Accepted | Quote sent — "You quoted $900 (ex GST)." |
| Client quote চাইলে | New Booking Request | New Quote Request |

পুরনো booking-এও ঠিক দেখাবে, database বদলাতে হবে না।

## ৪. S20J-এর আগে কাটা / "captured" $800

নতুন booking-এ এটা আটকানোর fix আগেই live-এ গেছে। পুরনো data ঠিক করতে একটা script বানিয়েছি। **আমি এটা চালাইনি** (database আর Stripe access নেই)।

Deploy-এর পরে server-এ, `apps/server` folder থেকে:

```bash
pnpm exec tsx src/scripts/check-uncharged-balance.ts BK-2612-S20J
```

- "charged ... Nothing to repair" → টাকা সত্যিই কাটা হয়েছে। Refund করবেন কিনা আপনার সিদ্ধান্ত (Stripe dashboard থেকে)।
- "Stripe has NO successful charge" → টাকা কাটা হয়নি। ঠিক করতে:

```bash
pnpm exec tsx src/scripts/check-uncharged-balance.ts BK-2612-S20J --apply
```

Balance আবার `pending` হবে, due date-এ কাটবে। নিচের দুটো খেয়াল রাখুন:

- Script যে transaction row-গুলো দেখায় তাতে artist payout থাকলে `--apply`-এর আগে থামুন।
- Stripe-এর invoice "paid" হয়েই থাকবে, দরকার হলে dashboard থেকে দেখুন।

সব booking একসাথে check করতে booking number ছাড়া চালান (শুধু দেখায়)।
