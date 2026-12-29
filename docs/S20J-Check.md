# BK-2612-S20J — check-এর ফলাফল (28 Dec)

আমি database আর Stripe শুধু **পড়েছি**, কিছু বদলাইনি। Stripe **test mode**, তাই আসল টাকা যায়নি। (এই computer-এর `.env.development`-এর database দিয়ে পড়েছি।)

## ফলাফল

- **$800 কখনো কাটা হয়নি।** Stripe-এ শুধু $200-এর সফল charge আছে।
- তবুও database বলেছিল balance নেওয়া হয়েছে।
- Booking cancel হওয়ায় customer **$982.90 wallet credit** পেয়েছে, অথচ দিয়েছিল মাত্র $200। বাড়তি প্রায় **$786**।

## কীভাবে হলো (সময় UTC)

| সময় | কী হলো |
|---|---|
| 06:46:25 | Card 0341-এ $200 fail |
| 06:46:35 | 4242-এ $200 সফল |
| 06:46:39 | S20J-এর **দুটো** invoice একসাথে তৈরি হলো (থাকার কথা একটা) |
| 06:46:42 | একই customer-এর অন্য booking `Q065`-এর invoice বাতিল হলো, তার **$10,212.20 credit** customer-এর account-এ ফিরল |
| 06:46:42 | S20J-এর একটা invoice সেই credit থেকে $1000 নিয়ে নিজে থেকেই "paid" হলো |
| 06:46:43 | Server "paid" দেখে balance "captured" করল |
| 06:46:54 | Customer cancel করল → পুরো $1000-এর হিসাবে wallet credit পেল |

আগে বলা আমার ধারণাটাই ঠিক, এখন প্রমাণ আছে।

## এখন কী অবস্থা

**Live-এর fix (`bfb95a3`) এই ঘটনাটা আটকায়:** $0 দিয়ে "paid" হওয়া invoice আর balance captured করে না।

**আংশিক credit-এর ফাঁকটাও এখন ঠিক করা হয়েছে (commit / deploy হয়নি):**

1. **কম টাকা এলে captured হবে না।** উদাহরণ: balance $800, অন্য booking-এর credit লেগে invoice-এ বাকি $300। Client $300 দিলে সেটা **refund** হবে, balance `pending` থাকবে, due date-এ saved card থেকে পুরো $800 কাটবে। Client-কে আলাদা notification যায় না, শুধু server log হয়।
2. **Credit আর leak হবে না।** একটা invoice তৈরি হওয়ার সময় একই customer-এর অন্য invoice বাতিল হতে পারবে না; একটার পর একটা চলবে।

Test: নতুন ২টা আগে fail করছিল, এখন pass। মোট retest 10, money 22, security 21, unit 22 pass। আসল Stripe-এ চালিয়ে দেখা হয়নি।

## আপনার করণীয়

1. **S20J-এর wallet:** test data, চাইলে বাড়তি প্রায় $786 credit কমিয়ে দিন। Booking cancelled, তাই `--apply` script এখানে কিছু করবে না।
2. **আরেকটা booking একই অবস্থায়:** `BK-2611-N5JF` — balance $29.91 "captured", Stripe-এ কোনো সফল charge নেই। আগে দেখুন artist payout গেছে কিনা, তারপর:

```bash
pnpm exec tsx src/scripts/check-uncharged-balance.ts BK-2611-N5JF --apply
```

3. Cancel হওয়া পুরনো booking-ও এভাবে বাড়তি wallet credit দিয়ে থাকতে পারে। Script শুধু চালু (confirmed) booking দেখে, তাই এগুলো আমি check করিনি।
