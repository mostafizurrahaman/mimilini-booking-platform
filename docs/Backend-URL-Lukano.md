# Backend URL লুকানো — আসলে কী করা উচিত

## ছোট উত্তর

**URL লুকানোর চেষ্টা করবেন না।** প্রস্তাবের দুটো উপায় (firewall, গোপন header) আপনার project-এ বসালে app ভেঙে যাবে। Backend-কে "সবাই ঠিকানা জানে" ধরে নিয়ে সুরক্ষিত করতে হবে।

## কেন প্রস্তাবটা এখানে খাটে না

প্রস্তাবটা ধরে নিয়েছে শুধু Next.js server backend-কে ডাকে। এখানে তা না। (এই repo-তে শুধু backend আছে; app আর website-এর code আমি দেখিনি।)

| কে ডাকে | firewall / গোপন header দিলে |
|---|---|
| Mobile app (phone থেকে সরাসরি) | firewall: app বন্ধ। header: secret app-এর ভেতরে রাখতে হবে, APK খুলে যে কেউ বের করতে পারে |
| Stripe webhook | আটকালে payment status update হবে না |
| Stripe থেকে artist ফেরত (`/accounts/refresh`) ও payment success/cancel page | browser থেকে আসে, header থাকে না |

**উদাহরণ:** app-এ `x-secret: abc123` বসালেন। একজন নিজের phone-এর traffic দেখল, header পেয়ে গেল। এরপর সে আগের মতোই সরাসরি ডাকতে পারে।

**কখন খাটে:** যদি কোনো অংশ (যেমন admin dashboard) শুধু Next.js server থেকেই ডাকে। তবুও একই API app-ও ব্যবহার করে, তাই পুরো backend বন্ধ করা যাবে না।

## বরং যা করবেন (গুরুত্ব অনুযায়ী)

1. **Database password আর JWT secret বদলান, GitHub repo private করুন।** Repo public, আর পুরনো commit-এ এগুলো আছে। URL লুকানোর চেয়ে এটা হাজার গুণ জরুরি।
2. **প্রতিটা endpoint-এ নিজের পাহারা।** Login, role, আর "এই data কি এই user-এর?"। আগের দফায় কয়েকটা ঠিক করেছি, কিছু বাকি:
   - `/services/all`, `/services/active`: login করা যে কেউ artist-দের email / phone দেখতে পায়।
   - `/blocked-dates/all`, `/schedules/all`: login ছাড়াই খোলা।
3. **Login-এ আলাদা কড়া rate limit।** এখন সব API মিলিয়ে একটাই: ১৫ মিনিটে ৫০০। Password আন্দাজ করার জন্য এটা অনেক বেশি।
4. **`trust proxy` check করুন।** Code-এ এটা set করা নেই। Server যদি nginx বা অন্য proxy-র পেছনে থাকে, তাহলে সব user একটাই IP হিসেবে গোনা হয়, ফলে সবাই মিলে ৫০০ request হলেই সবাই আটকে যাবে।
5. **Server-এ শুধু 80/443 port খোলা রাখুন।** Node-এর port আর database সরাসরি internet-এ থাকবে না। Firewall-এর আসল কাজ এটাই।

## ফাঁসের পথ যাচাই (প্রস্তাবের ৩ নম্বর)

URL ফাঁস হওয়া সমস্যা না। App-এর traffic দেখলেই এটা জানা যায়। বরং দেখুন error message-এ stack trace, secret বা অন্যের data যাচ্ছে কিনা। Stack trace live-এ লুকানো আগেই করা হয়েছে (`3b666d6`)।

## আপনার সিদ্ধান্ত

২ (বাকি endpoint), ৩ আর ৪ code-এ করা যায়। বললে করে দেব। তবে ২-এ email / phone সরালে app কোথাও ওগুলো দেখায় কিনা আগে app developer-কে জিজ্ঞেস করতে হবে।
