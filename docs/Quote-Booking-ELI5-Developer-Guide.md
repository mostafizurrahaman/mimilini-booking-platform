# Quote Booking – ELI5 Developer Guide

> Branch: `qoutation_task` · Plan it follows: [Quote-Booking-Simple-Plan.md](./Quote-Booking-Simple-Plan.md)
> Audience: a developer who has never seen this feature. Read top to bottom once, then use the tables as a map.

---

## 1. The idea in one minute (ELI5)

A normal booking is like **buying from a menu**: the price is already written down.

A quote is like **ordering a custom cake**:

1. You say what you want and **when** (the date and time window).
2. The baker says "that costs $X".
3. You say yes and pay **half** up front.
4. You pay the other half the day before.

**The one big trick:** a quote is **not a new thing**. It is a normal `Booking` row with `source = 'quote'`.
Because of that, the calendar, the 24h balance charge, reminders, reschedule, no-show, reviews and payout all keep working. We only add the "ask → price → accept" part in front.

```
Customer asks (no money)  →  Artist sends price  →  Customer accepts + pays 50%
        │                          │                         │
   slot is HELD               slot re-checked           slot re-checked AGAIN
                                                              │
                                    7 days later: 30% advance goes to the artist
                                    24h before:   last 50% charged (existing job)
                                    after sign-off: artist gets the rest
```

---

## 2. The money in 20 seconds

Worked example: artist quotes **$1,000 (ex GST)**, GST-registered → customer total **$1,100**.

| Part | % | Amount | When | Who gets it |
|:---|---:|---:|:---|:---|
| Deposit | 20% | $220 | Customer accepts | Platform (existing 20% rules) |
| Advance | 30% | $330 | Same payment as the deposit | Platform holds it, **sends to artist after 7 days**. Never refundable if the customer leaves |
| Balance | 50% | $550 | Charged automatically 24h before the event (**existing job, unchanged**) | Platform, then artist after sign-off |

- Customer pays **one** Stripe charge of $550 on accept. We store it as two lines (deposit + advance) that point at the same PaymentIntent.
- The balance is always **the remainder** (`total − deposit − advance`), so cents never go missing.
**Travel fee is a separate line.** The artist's quote is the **service price only**. The server adds travel itself: `distance(artist → customer address) × travelingFeePerKm` (same rule as a normal booking), and rejects addresses outside the artist's travel radius. Travel has **no commission** (pass-through to the artist) but **GST applies**, and the 20/30/50 split is taken on the full total.

Example: $1,000 service + $50 travel, GST-registered → GST $105, total **$1,155**, deposit $231, advance $346.50, balance $577.50. Commission stays $200 (+$20 GST) because it is only on the service price.

- Code: `calculateQuoteBreakdown()` in `apps/server/src/app/modules/Booking/booking.utils.ts`. Tests: `Booking/__tests__/booking.quote.test.ts` (checks the $1,100 example and artist net payout **$864.99**).

---

## 3. How the schedule, timeline and slots are protected (the part that must never break)

**Rule: the artist's calendar is the single source of truth, and one function decides if a window is free.**

That function is `checkQuoteSlot()` in `Quote/quote.slots.ts`. It is called **three times** in a quote's life, so the calendar can never be double-booked between steps:

| When | Why we check again |
|:---|:---|
| 1. Customer requests the quote | Don't even create a request for a window that is taken |
| 2. Artist sends the price | The artist may have blocked the date or booked something else since the request |
| 3. Customer accepts (**before money moves**) | Last chance: never charge a customer for a slot that is gone |

What `checkQuoteSlot()` checks, in order:

1. Window shape: start before end, same day, in the future
2. Blocked dates (`ArtistBlockedDate`)
3. Vacation (`Availability.isVacationEnabled`)
4. Weekly working day and working hours, and **break times** (`Availability.weeklySchedule`)
5. Minimum notice (`Availability.minNotice`) – skipped when the artist/accept step re-checks
6. Max bookings per day (`Availability.maxBookingPerDay`)
7. Overlap with any other live booking on that artist/day

**"Held slot" rule.** The moment a quote request is created it is a Booking with status `requested`. The existing `createBooking` already treats every booking that is not `cancelled`/`declined` as blocking, so **a pending quote automatically holds the slot** for normal bookings too. We re-use that rule instead of inventing a second one. The slot is freed when the quote ends: declined, withdrawn or expired (the booking becomes `declined`/`cancelled`).

**The timeline the apps show** is returned as `schedule` on every quote response:

| Field | Meaning |
|:---|:---|
| `artistMustReplyBy` | After this the quote expires (72h) |
| `customerMustAcceptBy` | After this the quote expires (default 7 days, never later than 24h before the event) |
| `advanceReleaseAt` / `advanceReleasedAt` | When the 30% goes to the artist (7 days after paying) / when it actually did |
| `balanceChargeAt` | Event start − 24h (existing balance job charges then) |
| `eventStartsAt` | The event itself |

**Why accept must be more than 24h before the event:** the balance is charged 24h before. If you accept later, there is nothing left to charge in time. The API refuses it.

---

## 4. Modules: who owns what

| Module / file | Job (ELI5) |
|:---|:---|
| `packages/db` → `Booking` model | Stores everything. Adds `source`, `quote{}`, `advancePayment{}`, `advanceConsent{}`, `stripeAdvanceFee`. **Normal bookings leave these empty, so nothing old changes.** |
| `packages/db` → `PaymentTransaction` constants | Adds `ADVANCE_30` and `BALANCE_50` types |
| `server/modules/Quote/quote.slots.ts` | **The calendar guard.** One function answers "is this window free?" |
| `server/modules/Quote/quote.services.ts` | The brain: request, price, accept, close, read |
| `server/modules/Quote/quote.validations.ts` | Zod rules for every request body/query |
| `server/modules/Quote/quote.controllers.ts` | Thin: read request → call service → send response |
| `server/modules/Quote/quote.routes.ts` | URL → auth role → validation → controller |
| `server/modules/Quote/quote.constants.ts` | 72h reply window, 7-day validity, 24h rule, consent text |
| `server/modules/Booking/booking.utils.ts` | `calculateQuoteBreakdown()` – the 20/30/50 maths (old function untouched) |
| `server/jobs/quote.jobs.ts` | Two timers: **expire quotes** (frees slots) and **release the advance** |
| `server/jobs/booking.jobs.ts` | Starts the new timers; the old "24h auto-decline" now **skips quotes** |
| `server/modules/Booking/booking.services.ts` | Two small guards: normal "accept" refuses a quote; sign-off payout = net payout − advance already sent |

Why a **new `Quote` module** and not more code in `Booking`? `booking.services.ts` is already ~6,600 lines. A separate module keeps the quote flow readable and testable, while still storing data in the same `Booking` collection.

---

## 5. API endpoints: what, who, and *why this one exists*

All routes are mounted at **`/quotes`**. Everything needs login.

| # | Method + path | Who | What it does | Why it exists |
|:---|:---|:---|:---|:---|
| 1 | `GET /quotes/slot-check?artist&bookingDate&startTime&endTime[&quoteId]` | Customer, Artist | Returns `{ available, reason }` for a window. Changes nothing | Lets the request form say "taken / outside working hours / on vacation" **before** the customer types the whole form. It is the same function every later step uses, so the answer is never different |
| 1b | `POST /quotes/preview` | Customer | Body: `artist`, `visitType`, `address` (+ optional `quotedAmount`). Returns travel distance/fee, GST config, and the full price split if an amount is given | Lets the customer see the **travel fee before sending the request**, and lets the app show "what you will pay" exactly like the normal booking checkout preview. Changes nothing |
| 2 | `POST /quotes` | Customer | Creates the request (no payment). Calculates and stores the **travel fee**. **Holds the slot** | This is step 1 of the flow. We need a record the artist can see and price |
| 3 | `GET /quotes` | Customer, Artist, Admin | Own quotes, filter by `status`, paginated | Quote inbox/list. A customer sees only theirs, an artist only theirs, admin all |
| 4 | `GET /quotes/:id` | Customer, Artist, Admin | One quote + `preview` (same shape as booking checkout preview: `quote`, `travel`, `artist`, `taxConfig`, `breakdown`, `paymentSchedule`) + `schedule` timeline + consent text | **One call shows the customer everything at once**, like at booking time: service price, travel fee, GST, total, then deposit / advance / balance with dates, plus the exact "non-refundable" wording |
| 5 | `PATCH /quotes/:id/price` | Artist | Sends (or revises) the **service price** in AUD **ex GST** (travel is added by the server). Server adds GST and computes all stages. Re-checks the slot | The artist is the only one who knows the price. `PATCH` because it updates the existing request. Revising is allowed until accepted |
| 6 | `POST /quotes/:id/accept` | Customer | Needs `advanceConsent: true`. Re-checks the slot, recomputes the price, takes **one 50% Stripe payment**, confirms the booking | The only place money moves for a quote. Consent is checked **on the server** (the app alone is not enough) and saved with time + IP + wording version as proof for disputes |
| 7 | `POST /quotes/:id/close` | Customer or Artist | Ends an **unaccepted** quote. Artist → `declined`, customer → `cancelled`. Frees the slot | Both sides need a way out before any money is taken. It refuses accepted quotes on purpose: those must use the normal cancel flow because money is involved |

### Existing endpoints that now also work for quotes

| Endpoint | Behaviour for a quote |
|:---|:---|
| `GET /bookings/my-bookings`, `GET /bookings/:id`, timeline | Quote bookings appear like any booking (use `source === 'quote'` to show a "Quote" badge) |
| Balance job (24h before) | Unchanged. It already charges the stored `balancePayment.amount` (the 50%) |
| `POST /bookings/:id/sign` | Payout = artist net − advance already released. If the advance hasn't been sent yet, this payout includes it and marks it released (never paid twice) |
| `PATCH /bookings/:id/accept` | **Refuses** a quote with a clear message ("use PATCH /quotes/:id/price"). Otherwise it would charge 20% of $0 |

### Status map

```
booking.status      quote.status
requested     +     requested   → customer asked
requested     +     quoted      → artist sent a price
confirmed     +     accepted    → customer paid 50%   (normal booking rules take over)
declined|cancelled + closed     → artist declined / customer withdrew
declined      +     expired     → nobody acted in time
```

---

## 6. Background jobs

| Job | Runs | What and why |
|:---|:---|:---|
| `processExpiredQuotes` | every 2 min | Artist silent past `respondBy`, or customer silent past `validUntil`, or the event date arrived → status `expired`, **slot freed**, both notified. No money to undo. The old 24h "requested booking" job skips quotes because quotes need longer than 24h |
| `processQuoteAdvanceReleases` | every hour | 7 days after payment, sends `advance − advance Stripe fee` to the artist's connected account. Idempotency key `quote-advance-{bookingId}` so a retry can never pay twice. Only for live bookings |

---

## 7. Safety rules (why the code looks paranoid)

- **Never trust the client's numbers.** Totals, GST and the three stages are computed on the server. On accept we recompute and refuse if the price moved since it was sent.
- **One charge per quote.** Stripe idempotency key `quote-upfront-{bookingId}`, plus an in-memory lock, plus an atomic DB update `requested+quoted → confirmed+accepted`. If two taps race and the charge already happened, the loser is **refunded automatically**.
- **State checks first.** Every action checks the current status and fails with a clear message if the move is not allowed.
- **Ownership checks.** Only the customer/artist on the quote (or admin) can read or act on it.

---

## 8. What is built vs. NOT built yet

**Built (this branch)**

- [x] DB fields, constants, `ADVANCE_30` / `BALANCE_50`
- [x] 20/30/50 maths + unit tests (worked example passes)
- [x] Slot guard used at request, price and accept
- [x] Request, price, accept (50% charge + consent proof), close, list, get, slot-check
- [x] Expire-quotes job, release-advance job, sign-off payout minus advance

**Not built yet (do these next, in this order)**

1. **Cancellation rules for accepted quotes** (customer: advance never refunded; artist: advance reversed with `transfers.createReversal` + penalty). Until then, **cancelling an accepted quote through the normal cancel endpoints uses the old 20/80 rules and is wrong for quotes.** Treat as a blocker before release.
2. **Invoices and receipts:** quote accept deliberately does **not** call `issueCustomerStripeInvoice` yet (it assumes 20/80 and would show wrong numbers). Add the advance line to invoice, receipt, RCTI and credit note.
3. **Emails** for quote requested / sent / accepted / advance released (notifications are already sent in-app).
4. **Promo code and platform credit** are not supported on quotes in v1 (open client question).
5. Parking fee is always 0 for quotes (no input for it yet).
6. Move the constants in `quote.constants.ts` and `booking.utils.ts` (20/30/7) into `PlatformSettings` so admin can change them.
7. A customer-facing "reschedule" check for the advance release date, and a Stripe webhook test for the shared PaymentIntent (one charge settles two stage lines).
8. Integration tests against a test DB + Stripe test mode. Only the maths has automated tests today; the endpoints were type-checked but **not run end to end**.

---

## 9. How to try it (Stripe test mode)

1. Artist has Stripe connected, a working-hours schedule, and the customer has a saved default card.
2. `GET /quotes/slot-check?...` → `available: true`.
3. Customer `POST /quotes` with a date at least 2 days away.
4. Artist `PATCH /quotes/:id/price` `{ "quotedAmount": 1000 }`.
5. Customer `GET /quotes/:id` → check `breakdown` (220 / 330 / 550) and `schedule`.
6. Customer `POST /quotes/:id/accept` `{ "advanceConsent": true }` → booking becomes `confirmed`, $550 charged once.
7. Try step 3 again with the same window → the slot-check now returns `available: false`.
8. `POST /quotes/:id/close` on a fresh unaccepted quote → the slot becomes free again.

Run the maths tests: `cd apps/server && npm run test:unit`.
