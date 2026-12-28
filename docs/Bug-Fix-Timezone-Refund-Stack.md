# তিনটা bug: timezone, refund status, stack trace

2026-12-27। Code `qoutation_task` branch-এ; `main`-এ merge না হওয়া পর্যন্ত deploy হবে না। Timezone backfill চালানো হয়েছে।

## ১. QLD booking-এ ভুল timezone: data ঠিক করা হয়েছে

**কারণ:** `BK-2612-FNUZ` আর `BK-2612-ZYDO`-তে কোনো `timezone` সেভ করা নেই। দুটোই timezone-এর পরিবর্তনের আগের booking। এমন booking-কে server `Australia/Sydney` ধরে পড়ে। এদের address আর artist-এর coordinates থেকে ঠিকঠাক `Australia/Brisbane` আসে।

Database-এর ১২৮টা booking-এর মধ্যে ১২৪টার timezone নেই।

**সমাধান:** আগে থেকে থাকা backfill script চালানো হয়েছে। Code বদলানো লাগেনি।

```bash
cd apps/server
pnpm exec tsx src/scripts/backfill-booking-timezone.ts --apply
```

ফল: ১২৪টা booking-এ timezone লেখা হয়েছে, timezone ছাড়া আর কোনো booking নেই। `FNUZ` আর `ZYDO` এখন `Australia/Brisbane`।

| Timezone | Booking |
| --- | --- |
| `Australia/Sydney` | 85 |
| `Australia/Brisbane` | 26 |
| `Australia/Adelaide` | 7 |
| `Australia/Melbourne` | 4 |
| `Asia/Dhaka` | 2 |

- `Asia/Dhaka`-র ২টার location বাংলাদেশে। সম্ভবত test data।
- Script চলেছে local `.env.development`-এর database-এ। Deploy করা server অন্য database ব্যবহার করলে সেখানেও script চালাতে হবে।
- নতুন booking-এ timezone সেভ হয়, যদি server-এ নতুন code চলে।

## ২. Refund status: code ঠিক করা হয়েছে

List আর detail এখন একই নিয়ম ব্যবহার করে: টাকা ফেরত গেছে কি না।

| অবস্থা | `GET /admin/refunds` | `GET /admin/refunds/:id` |
| --- | --- | --- |
| ফেরত গেছে | `Approved` | `Paid` |
| ফেরত যায়নি (unpaid বা fee কাটা গেছে) | `No Refund` | `No Refund` |

- `pending` filter এখন সবসময় খালি, আর `pendingRefunds` সবসময় `0`। কারণ wallet refund সাথে সাথে হয়ে যায়, অপেক্ষায় কিছু থাকে না।
- Payment করা booking cancel হয়ে টাকা ফেরত না পেলে list-এ আগে `Approved` দেখাত, এখন `No Refund`।
- **Dashboard developer-কে জানাতে হবে:** list-এ নতুন `No Refund` status আসবে, আর `Pending` / `Processing` আসবে না।

## ৩. Error response-এ stack trace: code ঠিক করা হয়েছে

**কারণ:** deploy করা server-ও `NODE_ENV=development`-এ চলে (`ecosystem.config.js`)।

- `stack` field এখন শুধু `NODE_ENV=local` হলে আসে। অন্য সব জায়গায় field-টাই থাকে না।
- 500 error-এর stack এখন server log-এ লেখা হয়।
- `NODE_ENV` বদলানো হয়নি, কারণ এতে cookie আর payout-এর আচরণও বদলে যেত।

## কোন file-এ কী বদলেছে

### `apps/server/src/app/modules/AdminOperations/admin-operations.services.ts`

- নতুন `isRefunded()` function: wallet credit দেওয়া হলে, অথবা initial বা balance payment `refunded` হলে `true`।
- List-এর `status` আর detail-এর `refundStatus` দুটোই এই function থেকে আসে।
- `approved` filter একই নিয়মে খোঁজে। আগে শুধু wallet credit দেখত।
- `pending` filter খালি list দেয়।
- `pendingRefunds` metric-এর database query বাদ দিয়ে `0` বসানো হয়েছে।

### `apps/server/src/app/middlewares/global-error-handler.ts`

- `stack` field শুধু `NODE_ENV=local` হলে response-এ যোগ হয়।
- Status 500 বা তার বেশি হলে `logger.error` দিয়ে log হয়।

### Timezone

কোনো file বদলায়নি, শুধু database-এর data বদলেছে। আগের অবস্থায় ফেরাতে হলে যে ১২৪টা booking বদলেছে তাদের id `logs/backfill-timezone-ids.json`-এ আছে (এই file git-এ যায় না)। এদের `timezone` field মুছে দিলেই আগের মতো হবে।

## যাচাই

Type-check-এ ৭টা error আছে, পরিবর্তনের আগেও ৭টাই ছিল। বদলানো দুই file-এ কোনো error নেই। API call করে পরীক্ষা করা হয়নি।
