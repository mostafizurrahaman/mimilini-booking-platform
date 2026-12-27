# Full Test Scenario: Normal Booking + Quotation Booking + Dashboard

Payment, cancel, no-show, reschedule, ar puro flow. Sob API er age `/api/v1` hobe.

> Ei list **code porhe** banano. Ei scenario gulo ekhono chalano hoyni. Test kore "Result" ghore ✅ / ❌ likhben.
>
> **Age section 0 ar section Z porun.** Z te je somossa gulo code e thik kora hoyeche segulo ache.

---

## 0. Test er prostuti

**Sudhu test server + test database + Stripe test key diye korben. Live e na.**

### Account
| Ke | Ki lagbe |
| --- | --- |
| C1 (customer) | saved card, ekta address (artist er radius er moddhe), ekta address (radius er baire) |
| C2 (customer) | saved card (double booking test er jonno) |
| A1 (artist) | Stripe connected, profile complete, working hours set, GST **nai** |
| A2 (artist) | A1 er moto, kintu GST **ache** |
| A3 (artist) | Stripe connected **na** |
| Admin | super admin |

### Card (Stripe test)
| Card | Ki hobe |
| --- | --- |
| `4242 4242 4242 4242` | sob somoy success |
| `4000 0000 0000 0341` | card save hoy, kintu taka katte gele fail |

### Hisab er dhorona
Nicher sob taka dhora hoyeche: service **$1000**, GST nai, travel fee nai, commission 20% (+10% GST), promo/wallet nai, jorimana default. Admin settings alada hole taka o alada hobe.

| | Normal | Quote | Quote (7 diner vitore accept) |
| --- | --- | --- | --- |
| Deposit 20% | 200 | 200 | 1000 eksathe |
| Deposit er fee | 3.60 | 3.60 | 3.36 (bhag kora) |
| Balance 80% | 800 | 800 | — |
| Balance er fee | 13.50 | 13.50 | 13.44 (bhag kora) |
| Artist mot pabe | 766.50 | 766.50 | 766.56 |
| Artist advance | — | 286.50 | 286.56 |

### Cron kokhon chole
Server restart dileo sathe sathe ekbar chole (payout bade).

| Kaj | Koto por por |
| --- | --- |
| Balance auto kata | 10 min |
| Balance fail hole cancel / retry | 2 min |
| Deposit na dile cancel | 2 min |
| Artist reply na dile expire | 2 min |
| Reschedule expire | 2 min |
| Quote expire | 2 min |
| Advance release (backup) | 60 min |
| Pending artist payout | protidin 9 AM |

Opekkha na korte chaile test DB te field er somoy pichiye din: `balancePayment.dueDate`, `balancePayment.rectificationDeadline`, `initialPayment.dueDate`, `quote.respondBy`, `quote.validUntil`, `createdAt`. No-show test er jonno `bookingDate` + `startTime` pichate hobe.

### Proti test e ja mila ben
1. API response ar booking `status`
2. `initialPayment.status`, `balancePayment.status`
3. Customer wallet (koto, koto din meyad)
4. Stripe dashboard (charge, transfer, reversal)
5. `PaymentTransaction` record
6. Invoice / receipt / credit note PDF
7. Notification, email, timeline

---

# Flow Test: shuru theke shesh porjonto

Ekta flow er step gulo **porpor** chalan. Proti step er por `GET /bookings/:id` (quote hole `GET /quotes/:id`) diye status milan. Taka $1000 er hisab e (section 0).

Niche `status / deposit / balance` mane `status`, `initialPayment.status`, `balancePayment.status`.

## Request body gulo

| API | Body |
| --- | --- |
| `POST /bookings` | `{artist, services:[id], visitType:"salon_visit" ba "home_visit", address, bookingDate:"YYYY-MM-DD", startTime:"10:00", guestCount:1, paymentMethodId}` |
| `POST /bookings/:id/confirm-payment` | `{paymentMethodId}` |
| `POST /bookings/:id/pay-balance` | `{paymentMethodId}` |
| `PATCH /bookings/:id/decline` | `{reason}` |
| Sob cancel route | `{reason}` |
| `POST /bookings/:id/sign` | `{customerSignature}` |
| `POST /bookings/:id/reschedule-request` | `{newDate, newStartTime, reason}` |
| `POST /bookings/:id/reschedule-respond` | `{action:"accept" ba "decline", declineReason}` |
| `report-no-show`, `report-artist-no-show` | `{reason}` |
| `verify-no-show`, `verify-artist-no-show` | `{isApproved:true ba false, adminNotes}` |
| `POST /quotes` | `{artist, bookingDate, startTime:"10:00", endTime:"12:00", visitType, address, guestCount, requirements, budgetMin, budgetMax}` |
| `PATCH /quotes/:id/price` | `{quotedAmount:1000, note}` |
| `POST /quotes/:id/accept` | `{advanceConsent:true, paymentMethodId}` |
| `POST /quotes/:id/close` | `{reason}` |

---

## 1. Success flow

### S1. Normal booking (salon visit)
| Step | Ke | Ki korbe | status / deposit / balance | Taka | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | C1 | `POST /bookings` (10 din por) | requested / pending / pending | kichu na | |
| 2 | A1 | `PATCH /:id/accept` | confirmed / captured / pending | 200 katlo | |
| 3 | Cron / C1 | 24h age auto, ba `pay-balance` | confirmed / captured / captured | 800 katlo | |
| 4 | A1 | shuru somoy er por `complete` | completed / captured / captured | | |
| 5 | C1 | `sign` | completed / captured / captured | artist 766.50 | |

### S2. Normal booking (home visit)
S1 er moto, `visitType:"home_visit"` + address. Travel fee total e jog hobe ar artist pura pabe.

Result:

### S3. Deposit card fail, tarpor success
| Step | Ki korbe | status / deposit / balance | Result |
| --- | --- | --- | --- |
| 1 | `0341` card diye booking | requested / pending / pending | |
| 2 | A1 accept | accepted / failed / pending | |
| 3 | 1 ghontar moddhe `confirm-payment` (valid card) | confirmed / captured / pending | |
| 4 | S1 er step 3-5 | completed | |

### S4. Balance fail, tarpor success
| Step | Ki korbe | status / deposit / balance | Result |
| --- | --- | --- | --- |
| 1 | S1 step 1-2, tarpor card `0341` kore dewa, balance due | confirmed / captured / failed | |
| 2 | 2 ghontar moddhe `pay-balance` (valid card) | confirmed / captured / captured | |
| 3 | complete + sign | completed | |

### S5. Quote booking (7 din er beshi age)
| Step | Ke | Ki korbe | status / deposit / balance | Taka | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | C1 | `slot-check`, `preview` | | | |
| 2 | C1 | `POST /quotes` (20 din por) | requested / pending / pending, quote `requested` | | |
| 3 | A1 | `PATCH /quotes/:id/price` | requested, quote `quoted` | | |
| 4 | C1 | `accept` | confirmed / captured / pending, quote `accepted` | 200 katlo | |
| 5 | Cron | 7 din age | confirmed / captured / captured | 800 katlo, artist 286.50 | |
| 6 | A1 | `complete` | completed | | |
| 7 | C1 | `sign` | completed | artist 480.00 | |

### S6. Quote booking (7 din er vitore accept)
| Step | Ki korbe | status / deposit / balance | Taka | Result |
| --- | --- | --- | --- | --- |
| 1 | request (3 din por) + price | requested | | |
| 2 | accept | confirmed / captured / captured | 1000 katlo, artist 286.56 | |
| 3 | complete + sign | completed | artist 480.00 | |

### S7. Reschedule hoye success
| Step | Ki korbe | status | Result |
| --- | --- | --- | --- |
| 1 | S1 ba S5 er accept porjonto | confirmed | |
| 2 | `reschedule-request` | confirmed, request `pending` | |
| 3 | onno pokkho `accept` | rescheduled, notun dueDate | |
| 4 | balance, complete, sign | completed | |

---

## 2. Cancellation flow

### Normal booking
| ID | Step gulo | Shesh e status / deposit / balance | Customer pabe | Artist | Result |
| --- | --- | --- | --- | --- | --- |
| CF-1 | book → customer cancel | cancelled / pending / pending | 0 | 0 | |
| CF-2 | book → accept → customer cancel (24h+) | cancelled / refunded / pending | 196.40 | 0 | |
| CF-3 | book → accept → balance → customer cancel (24h+) | cancelled / refunded / refunded | 982.90 | 0 | |
| CF-4 | book → accept → customer cancel (24h er vitore, 80% kata jay nai) | cancelled / captured / pending | 0 | 0 | |
| CF-5 | book → accept → balance → customer cancel (24h er vitore) | cancelled / captured / refunded | 383.25 | 383.25 | |
| CF-6 | book → artist cancel (taka dewar age) | cancelled / pending / pending | 0 | jorimana nai | |
| CF-7 | book → accept → artist cancel (14d+) → `my-penalties` → pay | cancelled / refunded / pending | 196.40 | jorimana 50, pay korle block uthbe | |
| CF-8 | book → accept → balance → artist cancel (48h er vitore) → pay | cancelled / refunded / refunded | 982.90 | jorimana 100 + suspended, pay korle active | |
| CF-9 | book → accept → balance → admin cancel | cancelled / refunded / refunded | 1000 | 0 | |
| CF-10 | book → accept fail → 1 ghonta (system) | cancelled / failed / pending | 0 | 0 | |
| CF-11 | book → accept → balance fail → 2 ghonta (system) | cancelled / refunded / failed | 196.40 | 0 | |

### Quote booking
| ID | Step gulo | Shesh e status / deposit / balance | Customer pabe | Artist / Platform | Result |
| --- | --- | --- | --- | --- | --- |
| CF-12 | request → customer close | cancelled, quote `closed` | 0 | 0 | |
| CF-13 | request → price → customer close | cancelled, quote `closed` | 0 | 0, slot khali | |
| CF-14 | accept → customer cancel (7d+) | cancelled / refunded / pending | 196.40 | 0 / 0 | |
| CF-15 | accept → 800 kata → customer cancel (late) | cancelled / captured / refunded | 243.25 | 543.25 / 200 | |
| CF-16 | late accept (1000) → customer cancel | cancelled / captured / refunded | 243.28 | 543.28 / 200 | |
| CF-17 | accept → 800 fail → customer cancel (late) | cancelled / captured / failed | 0 | 0 / 200 | |
| CF-18 | accept → artist cancel (7d+) | cancelled / refunded / pending | 196.40 | jorimana / 0 | |
| CF-19 | accept → 800 kata → artist cancel | cancelled / refunded / refunded | 982.90 | 286.50 ferot + jorimana / 0 | |
| CF-20 | accept → 800 fail → 2 ghonta → retry fail (system) | cancelled / captured / failed | 0 | 0 / 200 | |

Proti cancel er por check korben: wallet, slot abar khali kina, credit note, dui jon er notification, timeline.

---

## 3. Decline / reject / expire flow

| ID | Step gulo | Shesh e ki hobe | Taka | Result |
| --- | --- | --- | --- | --- |
| DF-1 | book → artist `decline` | `declined`, customer notification | kate nai, wallet credit ferot | |
| DF-2 | book → reason chara decline | error, `requested` e thakbe | | |
| DF-3 | accept er por `decline` | error | | |
| DF-4 | book → 24 ghonta chup | `declined` (system) | kate nai | |
| DF-5 | `declined` booking e accept / cancel / pay | sob error | | |
| DF-6 | book → accept (card decline) | `accepted`, deposit `failed` | kate nai | |
| DF-7 | accept → due date er **age** `pay-balance` (card decline) | booking ager motoi, balance `pending` | | |
| DF-8 | quote request → artist `close` (price dewar age) | `declined`, quote `closed` | kate nai | |
| DF-9 | quote price → artist `close` | `declined`, quote `closed`, slot khali | kate nai | |
| DF-10 | quote → 72 ghonta price nai | `declined`, quote `expired` | kate nai | |
| DF-11 | quote price → 7 din accept nai | `declined`, quote `expired` | kate nai | |
| DF-12 | closed / expired quote e price ba accept | error | | |
| DF-13 | quote accept (card decline) → onno card | age `quoted`, pore `confirmed` | ekbar-i katbe | |
| DF-14 | reschedule request → `decline` | ager date, status ager moto | | |
| DF-15 | reschedule request → 24 ghonta chup | request `expired` | | |
| DF-16 | customer no-show report → admin reject | abar `confirmed` | kichu nore na | |
| DF-17 | artist no-show report (quote) → admin reject | abar `confirmed` | kichu nore na | |

---

## 4. No-show flow (approve)

| ID | Step gulo | Shesh e ki hobe | Result |
| --- | --- | --- | --- |
| NSA-1 | normal: accept → balance → `report-no-show` → admin approve | `no_show`, artist 766.50 | |
| NSA-2 | quote: accept → 800 kata → `report-no-show` → admin approve | `no_show`, artist baki 480.00 | |
| NSA-3 | quote: accept → 800 kata → `report-artist-no-show` → admin approve | `cancelled`, customer 1000, artist 286.50 ferot + jorimana 100 + suspended | |

---

## 5. Dashboard flow (shuru theke shesh)

App / Postman diye booking er kaj korben, tarpor **admin** diye dashboard e milaben. Taka $1000 er hisab e.

### DB-1. Normal booking success
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | S1 step 1 (book) | recent ar list e ashbe, `pending` filter e, label "Pending" | |
| 2 | artist accept | `confirmed` filter e, label "Partial (20% Paid)" | |
| 3 | balance | label "Paid"; finance `booking_payments` e deposit ar balance row | |
| 4 | complete + sign | `completed`; total revenue +1000; finance `withdrawals` e artist payout | |
| 5 | report dekha | revenue, commission (200), top artist e jog hobe | |

### DB-2. Customer cancel, refund review
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | CF-2 chalan | list e `cancelled`, label "Refunded" | |
| 2 | refund page | amount 196.40, status Approved, total +196.40 | |
| 3 | refund detail | asol card, "24-Hour" policy, credit note | |
| 4 | `approve` (review) | timeline e "Refund Approved by Admin"; taka / wallet bodlabe na | |

### DB-3. Late cancel (kichu ferot nai)
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | CF-4 chalan | label "Partial Refund" (list ar recent dui jaygay) | |
| 2 | refund page | amount 0, total barbe na | |

### DB-4. Artist cancel, jorimana
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | CF-8 chalan (pay na kore) | refund 982.90; jorimana list e 100 `pending`; artist `suspended` | |
| 2 | admin `waive` | jorimana `waived`, artist `active` | |

### DB-5. Admin cancel
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | confirmed, 100% paid booking e admin `cancel` | `cancelled`, timeline e "by Admin" | |
| 2 | refund page | amount 1000, label "Refunded" | |

### DB-6. Decline
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | DF-1 chalan | `cancelled` filter e `declined` booking, label "No Payment" | |
| 2 | refund page | amount 0 | |

### DB-7. Customer no-show
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | artist `report-no-show` | `disputed` filter e, detail e report er karon | |
| 2 | admin approve | `no_show`; finance `withdrawals` e artist payout | |

### DB-8. Quote booking success
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | C1 quote request | `source = quote`, `pending` filter e, dam 0 | |
| 2 | artist price | detail e `quote.status = quoted`, dam ashbe | |
| 3 | accept | `confirmed`, label "Partial (20% Paid)" | |
| 4 | admin cancel chesta | 403 | |
| 5 | balance (7 din age) | label "Paid"; `withdrawals` e ADVANCE-RELEASE (30%) | |
| 6 | complete + sign | `completed`; baki payout row; revenue te jog | |

### DB-9. Quote late cancel
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | CF-15 chalan | label "Partial Refund" | |
| 2 | refund page / detail | 243.25, "7-Day Quote" policy | |
| 3 | finance `withdrawals` | ADVANCE-RELEASE ar LATE-CANCEL row | |

### DB-10. Artist no-show (quote)
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | customer `report-artist-no-show` | `disputed` filter e | |
| 2 | `verify-artist-no-show` approve | `cancelled`; refund 1000; jorimana 100; artist `suspended` | |
| 3 | finance `refunds` tab | ADVANCE-REVERSAL row | |

### DB-11. Settings bodol
| Step | Ki korbe | Dashboard e ki dekhbe | Result |
| --- | --- | --- | --- |
| 1 | commission 20 → 15 | finance er commission box e 15 | |
| 2 | notun booking | commission 150; purono booking e 200 i thakbe | |
| 3 | abar 20 kore din | | |

---

# Part 1: Normal Booking

Niche proti ta bishoy er alada alada (detail) test.

## A. Full flow (sob thik thakle)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| N-01 | `POST /bookings/preview` studio visit | dam, 20%, 80% thik dekhabe | |
| N-02 | `POST /bookings/preview` home visit | travel fee jog hobe | |
| N-03 | `POST /bookings/preview/public` login chara | dam dekhabe | |
| N-04 | C1 `POST /bookings` (10 din por) | `requested`, taka katbe na | |
| N-05 | A1 `PATCH /bookings/:id/accept` | $200 katbe, `confirmed` | |
| N-06 | dueDate ashle cron (24 ghonta age) | $800 katbe, balance `captured`, invoice + receipt + RCTI | |
| N-07 | N-06 er bodole C1 `POST /:id/pay-balance` | same result | |
| N-08 | Shuru somoy er por A1 `POST /:id/complete` (6 ta porjonto photo) | `completed` | |
| N-09 | C1 `POST /:id/sign` | artist er kache $766.50 transfer | |
| N-10 | `GET /:id/invoice`, `/receipt`, `/artist-invoice`, `/timeline` | sob khulbe, taka mile jabe | |
| N-11 | A2 (GST) diye same flow | total 1100, deposit 220, balance 880 | |
| N-12 | 24 ghontar vitore booking + accept | deposit katbe, cron 80% o sathe sathe katbe | |
| N-13 | Home visit full flow | travel fee artist pura pabe (commission kate na) | |
| N-14 | 2 jon guest, 2 ta service | dam ar somoy dui-i guest onujayi barbe | |

## B. Booking banate na para

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| N-20 | Past date/time | error | |
| N-21 | Artist er blocked date | error | |
| N-22 | Vacation / off day / break / working hour er baire | booking hobe na | |
| N-23 | minNotice er vitore | error | |
| N-24 | maxBookingPerDay shesh | 409 | |
| N-25 | Onno booking er sathe overlap | 409 | |
| N-26 | Nijer service nije book | error | |
| N-27 | Onno artist er service ID | error | |
| N-28 | Home visit, address nai | error | |
| N-29 | Address radius er baire | error | |
| N-30 | Onno customer er address / card | 403 | |
| N-31 | A3 (Stripe nai) ke book | error | |
| N-32 | Jorimana baki ache emon artist | 403 | |
| N-33 | Reason chara cancel / decline | error | |

## C. Accept, decline, payment fail

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| N-40 | A1 decline (reason soho) | `declined`, taka kate nai, wallet ferot | |
| N-41 | 24 ghonta artist kichu korlo na | `declined` (cron) | |
| N-42 | 24 ghonta por accept | error | |
| N-43 | Kharap card, A1 accept | `accepted`, deposit `failed`, 1 ghonta somoy | |
| N-44 | N-43 er por valid card diye `POST /:id/confirm-payment` | `confirmed` | |
| N-45 | N-43 er por 1 ghonta kichu na | `cancelled`, wallet credit ferot | |
| N-46 | $800 auto charge fail | balance `failed`, 2 ghonta somoy, notification | |
| N-47 | N-46 er por `pay-balance` valid card | `captured`, booking thakbe | |
| N-48 | N-46 er por 2 ghonta kichu na | `cancelled`, wallet e **196.40** | |
| N-49 | 80% na dile complete / sign | error | |
| N-50 | Deposit paid na, `pay-balance` | error | |
| N-51 | Balance paid, abar `pay-balance` | error | |
| N-52 | Shuru somoy er age complete | error | |

## D. Customer cancel (normal)

`POST /bookings/:id/customer-cancel` body `{ "reason": "..." }`

| ID | Obostha | Customer pabe (wallet, 12 mash) | Artist pabe | Result |
| --- | --- | --- | --- | --- |
| NC-01 | `requested`, taka dey nai | 0 (kate nai) | 0 | |
| NC-02 | `accepted`, deposit dey nai | 0 (kate nai) | 0 | |
| NC-03 | 24 ghonta+ age, 20% paid | 196.40 | 0 | |
| NC-04 | 24 ghonta+ age, 100% paid | 982.90 | 0 | |
| NC-05 | 24 ghontar vitore, 20% paid | 0 | 0 | |
| NC-06 | 24 ghontar vitore, 100% paid | 383.25 | 383.25 (transfer) | |
| NC-07 | NC-06, transfer fail | 383.25 | `PENDING`, 9 AM e abar chesta | |
| NC-08 | Thik 24h 5min age | NC-03/04 er niyom | | |
| NC-09 | Thik 23h 55min age | NC-05/06 er niyom | | |
| NC-10 | Pending reschedule thaka obosthay cancel | reschedule `declined` | | |

Sob ta te: status `cancelled`, credit note, dui jon notification, slot abar khali.

## E. Artist cancel (normal) ar jorimana

`POST /bookings/:id/artist-cancel`

| ID | Obostha | Ki howar kotha | Result |
| --- | --- | --- | --- |
| NA-01 | Customer taka dey nai | cancel, kono jorimana nai | |
| NA-02 | 14 din+ age, 20% paid, $1000 | customer 196.40, jorimana **$50** | |
| NA-03 | 48h theke 14 din, 100% paid | customer 982.90, jorimana **$50** | |
| NA-04 | 48 ghontar vitore | jorimana **$100** + account `suspended` | |
| NA-05 | Dam ≤ $300: 14d+ / majhe / 48h | $20 / $30 / $50 | |
| NA-06 | Dam > $1500: 14d+ / majhe / 48h | $50 / $100 / $250 | |
| NA-07 | Jorimana por artist search / new booking | search e nai, booking nibe na | |
| NA-08 | Cancel er por oi din | calendar auto block | |
| NA-09 | Customer er response | onno artist er suggestion (max 6) | |
| NA-10 | Suspended artist booking API dake | 403 | |
| NA-11 | Suspended artist `GET /penalties/my-penalties`, `POST /penalties/:id/pay` | parbe | |
| NA-12 | Jorimana pay (Stripe test) | block uthe jabe, `active` hobe | |
| NA-13 | Admin `POST /penalties/:id/waive` | jorimana maf, block uthbe | |
| NA-14 | 2 ta jorimana, 1 ta pay | ekhono block | |
| NA-15 | Suspended artist er **onno** confirmed booking | complete korte parbe kina dekhun (403 hote pare) | |

## F. Admin cancel, permission, bhul status

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| NF-01 | Admin `POST /:id/cancel`, 20% paid | wallet e pura **200** | |
| NF-02 | Admin cancel, 100% paid | wallet e pura **1000** | |
| NF-03 | Onno customer / onno artist cancel | 403 | |
| NF-04 | `cancelled` abar cancel | error, wallet e dui bar taka jabe na | |
| NF-05 | `completed` / `declined` / `no_show` cancel | error | |
| NF-06 | `/cancel` customer token diye | customer er niyom cholbe | |
| NF-07 | `/cancel` artist token diye | artist er niyom cholbe | |

## G. Customer ashe nai (no-show)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| NS-01 | 15 min er age A1 `POST /:id/report-no-show` | error | |
| NS-02 | 15 min por report | `no_show_pending` | |
| NS-03 | Report er somoy 80% baki | katar chesta hobe | |
| NS-04 | Admin `verify-no-show` `{isApproved:true}` | `no_show`, artist 766.50 | |
| NS-05 | `{isApproved:false}` | abar `confirmed` | |
| NS-06 | 80% fail obosthay approve | payout `PENDING` | |
| NS-07 | Customer / onno artist report | 403 | |

## H. Reschedule (normal)

`POST /:id/reschedule-request`, `POST /:id/reschedule-respond {action}`

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| NR-01 | Customer request, artist accept | `rescheduled`, balance dueDate = notun somoy − 24h | |
| NR-02 | Artist request, customer accept | same | |
| NR-03 | Decline | ager somoy thakbe | |
| NR-04 | Nije nijer request accept | 403 | |
| NR-05 | Deposit na diye customer request | error | |
| NR-06 | Appointment er 2 ghontar vitore customer request | error | |
| NR-07 | 24 ghonta keu uttor dilo na | `expired` | |
| NR-08 | Same date-time / past date | error | |
| NR-09 | Blocked / off / overlap somoy | 409 | |
| NR-10 | Request er por keu oi slot niye nilo, tarpor accept | 409 | |
| NR-11 | Balance `failed` obosthay reschedule | error | |
| NR-12 | Reschedule er por cancel | **notun** somoy theke 24h gona hobe | |

## I. Wallet ar promo

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| NW-01 | Wallet credit diye booking | dam kombe | |
| NW-02 | NW-01, 24h+ age cancel | cancel credit + ager wallet credit dui-i ferot | |
| NW-03 | NW-01, artist / admin cancel | wallet credit ferot | |
| NW-04 | NW-01, decline / expire | wallet credit ferot | |
| NW-05 | Promo diye booking, cancel | promo abar use kora jabe | |
| NW-06 | Expired / limit shesh / minimum er niche promo | discount hobe na | |
| NW-07 | Wallet credit diye pura dam cover | $0 charge, flow atkabe na | |

---

# Part 2: Quotation Booking

## J. Request, price, accept

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| Q-01 | `GET /quotes/slot-check` khali slot | `available: true` | |
| Q-02 | Booked / blocked / off day slot | `available: false` + karon | |
| Q-03 | `POST /quotes/preview` | travel fee **0** | |
| Q-04 | C1 `POST /quotes` (20 din por) | `requested`, taka nai, artist notification | |
| Q-05 | 25 ghontar vitorer date | error | |
| Q-06 | Guest 0 / requirements nai / budgetMax < budgetMin | error | |
| Q-07 | Home visit radius er baire | error | |
| Q-08 | Jorimana / suspended / Stripe nai artist | error | |
| Q-09 | C1 request er por C2 same slot e request | hobe (request slot atkay na) | |
| Q-10 | A1 `PATCH /quotes/:id/price {quotedAmount:1000}` | `quoted`, slot atke gelo | |
| Q-11 | Q-09 er C2 request e price dite chesta | 409 | |
| Q-12 | Q-10 er por oi slot e normal booking | 409 | |
| Q-13 | Price abar change kora | notun dam, purono dam bad | |
| Q-14 | Onno artist price dilo / amount 0 | error | |
| Q-15 | `validUntil` diye price, event er 24h er por | 24h age porjonto kete dibe | |
| Q-16 | `GET /quotes/:id` | schedule, breakdown, consent text | |
| Q-17 | `advanceConsent:false` diye accept | error | |
| Q-18 | Accept, 7 din+ age | **$200** katbe, `confirmed` | |
| Q-19 | Accept, 7 diner vitore | **$1000** katbe, advance 286.56 sathe sathe | |
| Q-20 | Kharap card diye accept | error, `quoted` e thakbe, onno card e hobe | |
| Q-21 | Card nai | error | |
| Q-22 | Onno customer accept | 403 | |
| Q-23 | Meyad sesh / 24h er vitore accept | error | |
| Q-24 | Accept button dui bar eksathe | ekbar-i taka katbe | |
| Q-25 | Artist `PATCH /bookings/:id/accept` quote e | error | |
| Q-26 | A2 (GST) quote | total 1100, deposit 220, advance 330 | |
| Q-27 | `GET /quotes` customer / artist / admin, status filter | je jar ta dekhbe | |

## K. Close ar expire (accept er age)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| QE-01 | Customer `POST /quotes/:id/close {reason}` | `cancelled`, quote `closed`, slot khali | |
| QE-02 | Artist close | `declined`, quote `closed` | |
| QE-03 | Accept er por close | error | |
| QE-04 | Artist 72 ghonta price dilo na | quote `expired` | |
| QE-05 | Customer 7 din accept korlo na | `expired`, slot khali | |
| QE-06 | Event er din chole elo | `expired` | |
| QE-07 | Normal booking er 24h cron | quote ke chhobe na | |
| QE-08 | Admin unaccepted quote `/cancel` | 403 | |

## L. Balance, advance, shesh porjonto

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| QL-01 | 7 din age cron | $800 katbe, artist **286.50** pabe | |
| QL-02 | Cron abar chole | dui bar taka katbe na / jabe na | |
| QL-03 | Complete + sign | artist baki **480.00** (mot 766.50) | |
| QL-04 | Late accept (Q-19) complete + sign | baki 480.00 (mot 766.56) | |
| QL-05 | $800 fail | 2 ghonta somoy | |
| QL-06 | QL-05 er por `pay-balance` success | `captured`, advance jabe | |
| QL-07 | 2 ghonta por retry success | `captured`, advance jabe | |
| QL-08 | Retry o fail | `cancelled`, platform 200 rakhbe, customer 0, artist 0 | |
| QL-09 | Artist er Stripe account nai release er somoy | pore abar chesta, hariye jabe na | |
| QL-10 | Invoice, receipt, RCTI | $800 er age o pore thik status | |

## M. Customer cancel (quote)

`POST /bookings/:id/customer-cancel`. "Late" = 7 din ba kom. Wallet meyad **36 mash**.

| ID | Obostha | Customer pabe | Artist er kache mot | Platform | Result |
| --- | --- | --- | --- | --- | --- |
| QC-01 | 7 din+ age, 20% paid | 196.40 | 0 | 0 | |
| QC-02 | Late, 1000 kata (age 200, pore 800) | 243.25 | 543.25 | 200 | |
| QC-03 | Late, 1000 eksathe (Q-19) | 243.28 | 543.28 | 200 | |
| QC-04 | Late, 800 kata jay nai | 0 | 0 | 200 | |
| QC-05 | Accept er porpor cancel (7 din+) | 196.40 | 0 | 0 | |
| QC-06 | 7 din 1 ghonta vs 6 din 23 ghonta | early vs late niyom | | | |
| QC-07 | QC-01 er por cron | $800 **katbe na** | | | |
| QC-08 | QC-02 te transfer fail | `PENDING`, pore jabe | | | |
| QC-09 | Cancel dui bar | ditiyo ta error | | | |
| QC-10 | Balance `processing` obosthay | error | | | |
| QC-11 | Work shuru / complete er por | error | | | |
| QC-12 | Credit note PDF | ke koto pelo lekha thakbe | | | |
| QC-13 | Cancel er por slot-check | slot khali | | | |

## N. Artist cancel (quote)

| ID | Obostha | Customer pabe | Artist | Result |
| --- | --- | --- | --- | --- |
| QA-01 | 7 din+ age | 196.40 | jorimana $50 (14d+ / majhe) | |
| QA-02 | Late, 1000 kata | 982.90 | 286.50 ferot (reversal) + jorimana | |
| QA-03 | Late accept, 1000 kata | 983.20 | 286.56 ferot + jorimana | |
| QA-04 | Late, 800 kata jay nai | 196.40 | jorimana | |
| QA-05 | 48 ghontar vitore | upor er moto | $100 + `suspended` | |
| QA-06 | Advance reversal fail (artist balance 0) | same | jorimana = 100 + **300** | |
| QA-07 | Oi din | | calendar block | |
| QA-08 | Adjustment note PDF | | advance ar jorimana alada line | |

## O. Permission ar no-show (quote)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| QO-01 | Admin accepted quote cancel (3 ta route-i) | 403 | |
| QO-02 | Customer ashe nai: report + approve (advance gese) | artist baki **480.00** | |
| QO-03 | Customer ashe nai: reject | `confirmed` | |
| QO-04 | Artist ashe nai: 15 min er age `report-artist-no-show` | error | |
| QO-05 | 15 min por report | `no_show_pending` | |
| QO-06 | Admin `verify-artist-no-show` approve | customer **1000**, 286.50 ferot, jorimana $100, `suspended` | |
| QO-07 | Reject | `confirmed` | |
| QO-08 | Normal booking e artist no-show report | error | |
| QO-09 | Artist report ke `verify-artist-no-show` e, customer report ke `verify-no-show` e (ulta) | dui-i error | |

## P. Reschedule (quote)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| QR-01 | Accept er por reschedule | balance dueDate = notun somoy − 7 din | |
| QR-02 | Notun date theke cancel | notun date diye late/early | |
| QR-03 | 800 kata hoye gese, pore dure reschedule, tarpor customer cancel | customer prai pura ferot, artist er advance ferot ana hobe (Z-1) | |
| QR-04 | Late booking reschedule | abar $800 katbe na | |

---

# Part 3: Duitar jonno

## Q. Timezone

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| T-01 | Sydney artist, studio booking 10:00 | `timezone` Sydney, `startAt` thik | |
| T-02 | Perth er address e home visit 10:00 | Perth er 10:00 dhora hobe | |
| T-03 | Phone er timezone Dhaka kore booking dekha | somoy bodlabe na (service er jaygar) | |
| T-04 | 24h / 7 din er cancel simana, Perth booking | Perth er somoy diye gona | |
| T-05 | Sydney 10:00 ar Perth 08:00 booking, same artist | asol moment e overlap dhorbe | |
| T-06 | Daylight saving bodol er din er booking | somoy 1 ghonta sorbe na | |

## R. Eksathe / security

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| S-01 | C1 ar C2 same slot eksathe book | ekta-i hobe | |
| S-02 | Customer ar artist eksathe cancel | wallet e ekbar, transfer ekbar | |
| S-03 | Cancel ar balance cron eksathe | cancel booking e taka katbe na | |
| S-04 | Token chara / bhul role | 401 / 403 | |
| S-05 | Onno manush er booking / invoice GET | 403 | |
| S-06 | Bhul / onnorkom ID | 400 / 404, 500 na | |

## S. Shesh e taka milano

Proti cancel / complete er por:

**Customer dilo = customer wallet e ferot + artist pelo + platform rakhlo + Stripe fee**

Jorimana alada hisab. Stripe dashboard er sathe `PaymentTransaction` mila ben.

---

# Part 3B: Dashboard (Admin)

Sob API admin token diye. Age Part 1 ar 2 er kichu flow chalan, jate dashboard e data thake (CF-1, CF-2, CF-4, CF-5, CF-8, CF-15, S1, S5, NSA-1).

Dashboard er code ei repo te nei, tai nicher test **API ja pathay** tar upor. Screen e API er man er sathe mila ben.

## D1. Home / overview (`GET /admin/dashboard`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AD-01 | Total user, artist, pending verification, active user card | DB er sathe milbe | |
| AD-02 | Notun booking banano | total bookings ar recent list e ashbe | |
| AD-03 | Total revenue | sudhu `completed` booking er total | |
| AD-04 | Booking analytics `pending` | requested + accepted + confirmed (booking list er "pending" theke alada) | |
| AD-05 | Recent list e quote booking | service name nai, "Beauty Service" dekhabe; dam na deya hole 0 | |
| AD-06 | Mash er chart | Sydney time e mash dhora hobe | |

## D2. Booking list (`GET /bookings/admin/all`, `/admin/recent`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AB-01 | `page`, `limit` | pagination thik | |
| AB-02 | `search` = booking number / naam / email | thik booking ashbe | |
| AB-03 | `status=pending` | requested + accepted (dam na deya quote o) | |
| AB-04 | `status=confirmed` | confirmed + rescheduled | |
| AB-05 | `status=cancelled` | cancelled + declined | |
| AB-06 | `status=disputed` | no_show + no_show_pending | |
| AB-07 | `status=completed`, `accepted` | sudhu oi status | |
| AB-08 | `visitType=home_visit` / `salon_visit` | thik filter | |
| AB-09 | `category=<id>` | oi category r booking (quote ashbe na; multi service e prothom service chara o check korun) | |
| AB-10 | `startDate`, `endDate` (ek din) | oi diner sob booking, age/porer din na | |
| AB-11 | `paymentStatus=paid` | balance `captured` gulo | |
| AB-12 | `paymentStatus=pending` sathe `status=completed` | sudhu completed booking | |
| AB-13 | `paymentStatus=refunded` sathe `search` | dui filter-i lagbe | |
| AB-14 | `sortBy`, `sortOrder` | thik order | |
| AB-15 | Upor er stats (total, today, pending, completed, cancelled) | filter dileo sob booking er mot | |
| AB-16 | Payment label: 20% paid / balance paid / cancel | "Partial (20% Paid)" / "Paid" / "Refunded" ba "Partial Refund" | |
| AB-17 | Taka na diye cancel (CF-1) | label "No Payment" | |
| AB-18 | CF-4 ke list ar recent dui jaygay dekha | dui jaygay "Partial Refund" | |
| AB-19 | Perth er booking | `bookingDateLocal`, `startTime`, `timezone` dekhabe | |

## D3. Booking detail, timeline, note

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AT-01 | `GET /bookings/admin/:id` (id ebong booking number dui bhabe) | customer, artist, taka, invoice, timeline | |
| AT-02 | Cancelled booking | ke cancel korlo, credit note PDF khulbe | |
| AT-03 | No-show pending booking | report er karon (`noShowDetails`) | |
| AT-04 | Reschedule pending | `rescheduleRequest` dekhabe | |
| AT-05 | `GET /bookings/admin/:id/timeline` | sob ghotona porpor | |
| AT-06 | `PATCH /bookings/admin/:id/notes {adminNotes}` | save hobe, customer / artist dekhbe na | |
| AT-07 | Khali note / bhul ID | 400 / 404 | |
| AT-08 | Quote booking detail | `GET /quotes/:id` o khulbe | |

## D4. Admin action

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AA-01 | Normal booking cancel (CF-9) | wallet e pura taka, dui jon notification, timeline e "by Admin" | |
| AA-02 | Accepted / unaccepted quote cancel | 403, screen e bhul message na | |
| AA-03 | No-show approve / reject (customer) | NS-04, NS-05 | |
| AA-04 | Artist no-show approve / reject (quote) | QO-06, QO-07 | |
| AA-05 | Ek report dui bar approve | ditiyo ta error | |
| AA-06 | `GET /penalties?status=pending&artistId=` | list, filter, advance recovery taka | |
| AA-07 | `POST /penalties/:id/waive {reason}` | `waived`, shesh jorimana hole artist er block uthbe | |
| AA-08 | Paid jorimana waive | error | |
| AA-09 | Suspended artist er shesh jorimana waive | account abar `active` | |
| AA-10 | Artist verify / reject, user block (`PATCH /auth/update-status/:id`) | block hole login / booking bondho | |

## D5. Cancellation / refund page (`GET /admin/refunds`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AR-01 | List | cancelled, declined, refunded booking | |
| AR-02 | CF-2 er row (196.40 ferot) | refund amount 196.40 | |
| AR-03 | CF-4 er row (kichu ferot nai) | refund amount 0 | |
| AR-04 | CF-1 er row (taka-i dey nai) | refund amount 0 | |
| AR-05 | `totalRefundValue` card | asol ferot taka r jog  | |
| AR-06 | `status=approved / pending / rejected` | thik filter  | |
| AR-07 | `dateRange`, custom date | thik filter | |
| AR-08 | `searchTerm` | sudhu cancel / refund booking theke  | |
| AR-09 | `GET /admin/refunds/:id` | customer, artist, policy, card, timeline asol data  | |
| AR-10 | `PATCH /admin/refunds/:id/action {action:"reject"}` | sudhu timeline e lekha, taka nore na | |
| AR-11 | `{action:"approve"}` cancelled booking e; tarpor active booking e | prothom ta review lekha hobe, ditiyo ta error | |

## D6. Finance (`GET /admin/finance/overview`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AF-01 | Total / mash / ajker revenue | `completed` booking er jog | |
| AF-02 | Growth percentage | data bodlale bodlano uchit  | |
| AF-03 | `tab=refunds`, `tab=failed` | sudhu oi status er transaction | |
| AF-04 | `tab=commissions`, `withdrawals` | alada data howa uchit  | |
| AF-05 | `searchTerm` = transaction ID | thik row | |
| AF-06 | Quote er ADVANCE-RELEASE, ADVANCE-REVERSAL, LATE-CANCEL row | amount ar status thik | |
| AF-07 | Commission settings box | settings er sathe milbe  | |

## D7. Report (`GET /admin/reports/...`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AP-01 | `/analytics?year=&month=` | DB er sathe milbe | |
| AP-02 | `/user-growth` daily / weekly / monthly / yearly | thik gona, Sydney time | |
| AP-03 | `/booking-analytics?months=6` | status bhag thik; no_show_pending `no_show` e | |
| AP-04 | `/revenue-analytics` | revenue, commission; cancel hole bad | |
| AP-05 | `/top-artists`, `/popular-services`, `/location-analytics` | thik order (quote er service nai) | |
| AP-06 | `/customer-retention` | thik | |
| AP-07 | `/export?type=analytics / revenue / artists / services` | file namabe, screen er sathe milbe | |

## D8. Settings (`GET` / `PATCH /platform-settings`)

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AS-01 | Commission 20 → 15 | **notun** booking e 15, purono ager moto | |
| AS-02 | GST % bodlano | notun booking / quote e lagbe | |
| AS-03 | Quote price deyar por commission bodlano, customer accept | accept er hisab notun rate e hote pare, payout dekhun | |
| AS-04 | Jorimana tier / amount bodlano | porer cancel e notun jorimana | |
| AS-05 | `mediumMaxAmount` ≤ `lowMaxAmount`, negative, % > 100 | error | |

## D9. Permission

| ID | Ki korbe | Ki howar kotha | Result |
| --- | --- | --- | --- |
| AX-01 | Customer / artist token diye D1-D8 er API | 403 | |
| AX-02 | Token chara | 401 | |

**Ei list e nai:** banner, category, FAQ, content, promo code, review moderation, broadcast notification, bug report er screen.

**Quote chinhito kora:** booking list, recent ar detail e ekhon `source`, `quote`, `advancePayment` ashe. `source = "quote"` hole quote booking.

---

# Part Z: Thik kora somossa (abar test korun)

Egulo code e **thik kora hoyeche**. Niche ja howa uchit seta lekha.

| ID | Kivabe test | Ekhon ki howa uchit | Result |
| --- | --- | --- | --- |
| Z-1 | Quote accept (20 din age) → `pay-balance` → customer cancel | customer 982.90, artist theke **286.50 ferot** (reversal). Reversal fail hole artist er namey 286.50 baki (penalty), pay na kora porjonto notun booking nai | |
| Z-2 | Complete er age `sign` | error. Complete er por sign hobe | |
| Z-3 | Due date er age kharap card diye `pay-balance` | error message, booking ager motoi, kono 2 ghonta deadline nai. Due date er por fail hole deadline shuru | |
| Z-4 | Unaccepted quote `/cancel` | `cancelled`, `quote.status` = `closed` | |
| Z-5 | Unaccepted quote `/decline` | `declined`, `quote.status` = `closed` | |
| Z-6 | Unaccepted quote reschedule | error | |
| Z-7 | Price deyar por artist er jorimana, C1 accept | 403, taka katbe na | |
| Z-8 | `no_show_pending` / `in_progress` booking cancel (customer / artist) | error. Admin parbe (normal booking) | |
| Z-9 | Wallet credit diye, 24h er vitore customer cancel | wallet credit ferot ashbe | |
| Z-10 | Promo booking, deposit er age artist cancel | customer promo abar use korte parbe | |
| Z-11 | Cancel request eksathe 2-3 ta | ekta success, baki error, taka ekbar | |

## Dashboard er thik kora somossa

| ID | Kothay | Ekhon ki howa uchit | Result |
| --- | --- | --- | --- |
| D-Z1 | Refund `approve` / `reject` | Sudhu cancelled / declined booking e. Sudhu review hishebe timeline e lekha hoy, payment status bodlay na (refund cancel er somoy-i wallet e jay) | |
| D-Z2 | Refund list / detail | amount = asol wallet refund (na thakle 0, "No Refund") | |
| D-Z3 | `totalRefundValue` | sudhu wallet e ferot deya taka r jog | |
| D-Z4 | Refund filter / search | approved, pending, rejected, processing (khali) kaj kore. Search cancel booking er vitorei | |
| D-Z5 | Refund detail | asol card brand + last4, quote hole 7-din policy, taka na dile "Not Paid" | |
| D-Z6 | Finance | growth asol hisab, commission settings theke, `minWithdrawal` / `maxWithdrawal` = `null`, tab onujayi transaction ar tar naam | |
| D-Z7 | Booking list | `paymentStatus` filter ar status / search eksathe kaj kore | |
