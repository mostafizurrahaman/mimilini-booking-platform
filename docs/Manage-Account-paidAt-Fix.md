# Manage Account ar paidAt fix (31 Dec)

**Duita issue-i code e fix hoyeche.** Commit ba deploy kora hoy ni.

## 1. "Manage Account" 400 error
- Active Stripe account e `POST /api/v1/accounts/connect` ekhon Stripe Express dashboard er `url` dey.
- Response er shape ager moto (`data.url`), tai URL ta open korlei hobe. Protibar notun kore API call korte hobe; link ekbar-i use hoy.
- Asol Stripe account diye test kora hoy ni (test e Stripe fake). Deploy er por ekbar button ta chepe dekhben.

## 2. paidAt bhul
- Karon: charge shuru hole `paidAt` database e boshe, kintu code er copy te `null`-i thakto. Tai fail hole `null` abar save hoto na.
- Eki bug no-show report er charge fail holeo hoto (status `pending`, `paidAt` boshe thakto). Seta-o fix.

## Test
- `money-bugs.repro.test.ts`: 25 ta pass (3 ta notun; fix er age fail korto).
- Baki sob test file pass.
- `tsc` te `booking.emails.ts` e 7 ta type error ache. Ami oi file e haat dei ni.

## Deploy er por: purono data thik kora
Age theke bhul `paidAt` thaka booking gulo nije thik hobe na. Production e chalaben:

```js
db.bookings.updateMany(
  { 'balancePayment.status': { $in: ['failed', 'pending'] }, 'balancePayment.paidAt': { $ne: null } },
  { $set: { 'balancePayment.paidAt': null } }
)
```
