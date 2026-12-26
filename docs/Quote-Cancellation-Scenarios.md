# Quotation Booking Cancellation: Scenario ও উত্তর

ফাঁকা **উত্তর** ঘরগুলো আপনি পূরণ করবেন।

## টাকার ধাপ (আপনার নিয়ম অনুযায়ী)

উদাহরণ: GST সহ মোট দাম **$১০০০**।

| ধাপ | কখন | টাকা |
| --- | --- | --- |
| Deposit ২০% | Quote accept করার সময় | $২০০ |
| Balance ৮০% | Booking-এর ৭ দিন আগে (auto) | $৮০০ | 

ব্যালান্স পেমেন্ট অটো বুকিং ডেট এর ৭ দিন আগে কেটে নেওয়া হবে বাকি ৮০% এবং টোটাল পেমেন্টের ৩০% ঐ ৮০% থেকে Artist এর প্রোফাইলে transfer হবে।

তাই:

- **Late সময়ের আগে** (৭ দিনের বেশি বাকি): customer শুধু $২০০ দিয়েছে। Artist কিছু পায়নি।
- **Late সময়ের মধ্যে** (৭ দিন বা কম বাকি): customer $১০০০ দিয়েছে (যদি কাটা সফল হয়)। Artist $৩০০ পেয়েছে।

## যা আগে থেকেই করা আছে (accept-এর আগে)

| কী হলে | ফল |
| --- | --- |
| Customer quote তুলে নিল | `cancelled`, কোনো টাকা কাটে না |
| Artist quote ফিরিয়ে দিল | `declined`, কোনো টাকা কাটে না |
| Artist সময়মতো দাম দিল না | `expired`, slot খালি হয় |
| Customer সময়মতো accept করল না | `expired`, slot খালি হয় |
| Customer accept না করে decline korlo| `declined`, slot খালি হয় |


## ক. প্রথমে যে নিয়মগুলো ঠিক করতে হবে

**Q1.** "দেরিতে বাতিল" বলতে কত সময় ধরব? (আপনার আগের note-এ ৭ দিন, normal booking-এ ২৪ ঘণ্টা)

**উত্তর:** booking date er 7 din age. 

**Q2.** Balance ৮০% কখন কাটা হবে, আর artist কখন ৩০% পাবে?

**উত্তর:** ৭ দিনে আগে পরে মোট বুকিং এর ৩০% আর্টিস্ট কে দিয়ে দিবে ট্রান্সপার করে। 

**Q3.** Customer-এর ফেরত টাকা wallet credit হবে, নাকি card-এ যাবে? Wallet হলে কত মাস চলবে?

**উত্তর:** wallet credit. 36 month

**Q4.** ৮০% কাটা সফল হওয়ার সাথে সাথেই ৩০% ($৩০০) artist-কে transfer হবে, নাকি কিছুদিন পরে?

**উত্তর:** sathe sathe e

**Q5.** ৩০% ($৩০০) থেকে কোনো Stripe fee কাটা হবে?

**উত্তর:** Yes. 

## খ. Customer বাতিল করলে

**C1.** Late সময়ের **আগে** বাতিল। শুধু deposit $২০০ দেওয়া।

**উত্তর:**
- Customer wallet-এ পাবে:20% after reducing stripe fee for 20%
- Artist পাবে: 0
- Stripe fee কে দেবে: platform will bear
- ৮০% আর কাটা হবে না, ঠিক তো: yes. 

**C2.** Late সময়ের **মধ্যে** বাতিল। পুরো $১০০০ কাটা, artist $৩০০ পেয়ে গেছে।

**উত্তর:**
- Deposit $২০০: not refundable platform will take this
- Artist-এর পাওয়া $৩০০ (রেখে দেবে, নাকি ফেরত দেবে): It will retrived from artist
- বাকি $৫০০ কীভাবে ভাগ হবে: er 50% customer pabe bakita artist pabe after reducing stripe fee from 80%
- Stripe fee কার ভাগ থেকে যাবে: 20% stripe fee will bear platform, rest of the 80% will bear artist. 

**C3.** Late সময়ের **মধ্যে** বাতিল, কিন্তু ৮০% কাটা যায়নি (card fail)। শুধু $২০০ দেওয়া।

**উত্তর:** 2 gonta por abar retry kora hove jodi na pay cancel hoye jabe
- Deposit $২০০: platfrom rekhe dive
- Artist পাবে: 0
- Platform পাবে: purota
- পরে ৮০% আবার কাটার চেষ্টা হবে কিনা: retry korbe 2 gonta pore akbar fail hoile uporer rule ta manbe

**C4.** ৮০% কাটার ঠিক আগে (যেমন ৭ দিন ১ ঘণ্টা বাকি) বাতিল। C1-এর মতোই হবে?

**উত্তর:** 7 diner range a duklei try korbe.

**C5.** Accept-এর পরপরই (যেমন ১ ঘণ্টার মধ্যে) বাতিল। কোনো free সময় থাকবে?

**উত্তর:**

**C6.** Booking-এর ৭ দিনের কম বাকি থাকতে accept করল।

**উত্তর:**
- Accept-এর সময় কত কাটবে (২০%, নাকি পুরো ১০০%): 100% katbe
- Artist ৩০% কখন পাবে: er por 30% platform nibe. 
- সাথে সাথে বাতিল করলে কী হবে: ar jodi payment kora age cancel kore taile canceled e hove for customer. artist o same. r jodi payment kore dey taile 7days er bitor er rule gulo apply hove

## গ. Artist বাতিল করলে

**A1.** Late সময়ের **আগে** বাতিল। Customer শুধু $২০০ দিয়েছে।

**উত্তর:**
- Customer পাবে: 20% platform credit after reducing stripe fee
- Stripe fee কে দেবে: platform will bear. 
- Artist-এর জরিমানা: Jodi ager policy te joriman thake taile hove noyto hove na

**A2.** Late সময়ের **মধ্যে** বাতিল। পুরো $১০০০ কাটা, artist $৩০০ পেয়ে গেছে।

**উত্তর:**
- Platform pabe: platform will keep 20% deposited one
- Customer পাবে: total 80% balance payment as platform credit after reducing stripe fees. 
- Artist থেকে $৩০০ কীভাবে ফেরত আসবে: Stripe er moaddobe platform a niye aste hove. Jodi available thake na thakle penalty er sathe oi amount alada mention kore add kore dite hove. 
- Stripe fee কে দেবে: for 80% we are reducing the stripe of 80% and we are giving customer platform credit 
- Artist-এর জরিমানা: it will be as like previous flow just we have to add penalty amount if platform failed to retrive the amount from artist connected account to platform due to unavailablilty. Penalty + 30% amount what we transfered. 
- Account suspend হবে কিনা: it will as like previous flow

**A3.** Late সময়ের **মধ্যে** বাতিল, ৮০% কাটা যায়নি।

**উত্তর:**
- Customer পাবে: 0
- Artist-এর জরিমানা:
- Account suspend হবে কিনা:

**A4.** জরিমানার টেবিল কি normal booking-এর মতোই থাকবে?

**উত্তর:** yes

**A5.** Artist $৩০০ ফেরত না দিলে কী হবে?

**উত্তর:** it will be added into penalty amount

## ঘ. Admin বাতিল করলে

**AD1.** Customer কত ফেরত পাবে? Fee কাটা হবে?

**উত্তর:** Admin batil er option rakhbo na

**AD2.** ৩০% ($৩০০) artist-এর কাছে চলে গেলে সেই টাকার কী হবে?

**উত্তর:** Platform refund nibe platform a jodi back na ante pare taile pentalty te add kore dive

## ঙ. নিজে নিজে বাতিল

**S1.** ৮০% কাটা গেল না, ঠিক করার সময়ও শেষ।

**উত্তর:**
- ঠিক করার সময় কত: 2 hours time thakbe er bitor payment na dile 20% platform rekhe dive
- Deposit $২০০: platform rekhe dive
- Artist পাবে: 0 

## চ. No-show

**N1.** Customer এল না, পুরো টাকা কাটা আছে।

**উত্তর:** Artist will get full payment

**N2.** Customer এল না, ৮০% কাটা যায়নি।

**উত্তর:** eita to howar kotha na, payment to agei newa hove always. 


## ছ. অন্যান্য

**O1.** Accept-এর সময় wallet credit ব্যবহার করলে বাতিলের পর সেটা ফেরত যাবে?

**উত্তর:** Yes

**O2.** Promo code আবার ব্যবহার করা যাবে?

**উত্তর:** You can take dicision what will be best for you

**O3.** Reschedule করার পর বাতিল করলে সময় কোন তারিখ থেকে গোনা হবে?

**উত্তর:** Jodi artist accept kore, taile reschedule onujai time count kora hove. 

**O4.** কাজ শুরু হয়ে গেলে (`in_progress`) বাতিল করা যাবে?

**উত্তর:** You can take dicision what will be best for you.

**O5.** বাতিল হলে credit note আর invoice-এ artist-এর ৩০% কীভাবে দেখাবে?

**উত্তর:** You can take dicision what will be best for you. 
