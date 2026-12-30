# 29 Dec retest: notun 4-ta issue-r fix

4-tai code-e fix kora hoyeche. Test server-e deploy/restart korle tarpor kaj korbe.

## 1. Pending payout retry hocchilo na

**Karon:** retry job chilo, kintu **dine matro ekbar, server time 09:00-e**. 10:41 UTC-te toiri row oi diner run miss koreche. Ar balance kom thakle job row-te kichu likhto na, tai `updatedAt` bodlayni.

**Fix:**
- Job ekhon server start-e ekbar, tarpor **proti 10 minute-e** chole (`booking.jobs.ts`).
- Stripe fail result-o idempotency key diye replay kore, tai key ekhon ghontar bodole 10 minute-e bodlay (`artist-payout.ts`).
- Balance kom hole log-e lekha hoy: koto lagbe, koto ache.

**Stripe check (30 Dec, dupur 2:10, read-only):**
- `BK-2612-SVIJ` ar `BK-2612-9UWB`: **duto-i 480 AUD transfer hoye geche** (`tr_1Us8R6RQ...`, `tr_1Us8R3RQ...`).
- Platform balance: available **212.68 AUD**, pending 30,092.51 AUD.
- 12:31 UTC-te balance koto chilo ta ami dekhini. Ei machine-er log-e sudhu test run-er entry peyechi, tester-er run-er job log pai ni.
- Database-e oi duto row ekhon `SUCCEEDED` kina ami check korini.

## 2. Customer-er late-cancellation credit

Notun field: **`lateCancellationCredit`**, booking details ar booking list-e, sudhu client/admin-er jonno. `artistNetPayout` age-r motoi lukano.

| Obostha | Value |
|---|---|
| Puro paid | professional net payout-er 50% ($1000 example-e 390) |
| Sudhu deposit paid | je platform credit wallet-e ferot jabe (na thakle 0) |
| Quote booking | late cancel rule onujayi credit |
| Deposit paid na, ba booking closed | field thakbe na |

Eta "late cancel korle koto pabe". 24 ghontar (quote-e 7 din) beshi age cancel korle hishab alada.

**App team-er kaj:** cancel screen-e ei field porte hobe, 80% fallback bad dite hobe. App update na howa porjonto vul amount dekhate pare.

## 3. Timeline-e email

`GET /bookings/:id/timeline` ar booking details-er timeline theke `performedBy.email` bad deoa hoyeche. Admin age-r motoi dekhbe.

**Baki (ei issue-r baire, bodlaini):** `GET /bookings/:id` response-er `artist.email` ar `customer.email` ekhono jay. Sorate chaile bolben, app e field use kore kina age dekhte hobe.

## 4. Failed payment-e `paidAt`

Charge fail hole ba balance abar `pending` hole `balancePayment.paidAt` ekhon `null` hoy.

Purono record (jemon `BK-2612-3SFN`) nije thik hobe na. Chaile mongosh-e ei command chalan (ami chalaini):

```js
db.bookings.updateMany(
  { 'balancePayment.status': { $in: ['failed', 'pending'] }, 'balancePayment.paidAt': { $ne: null } },
  { $set: { 'balancePayment.paidAt': null } }
)
```

## Test

- Notun 4-ta test jog korechi (credit ar timeline email). `promo-payout-timeline.test.ts`: 27/27 pass.
- Baki 5-ta test file: 72/72 pass.
- `type-check`: 7-ta error age theke chilo, ekhono 7-ta. Amar bodlano file-e kono error nei.
- Retry job-er 10 minute timer ar live API response chaliye dekhini.

## Tester-ke pathanor reply

> 1. There was a retry job, but it ran only once a day (09:00 server time). It now runs on startup and every 10 minutes. Stripe shows both 480 payouts for BK-2612-SVIJ and BK-2612-9UWB as transferred.
> 2. New field `lateCancellationCredit` on booking details and list (client/admin only). The app needs to read it instead of `artistNetPayout`.
> 3. `performedBy.email` is removed from the timeline for non-admins.
> 4. `balancePayment.paidAt` is now empty when a charge fails. Older records keep the old value until cleaned up.
>
> Please retest after the server is redeployed.
