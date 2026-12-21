# Quote Booking – Simple Plan (ELI10)

> A short, easy version of the quotation feature. It **replaces the heavy parts** of [Quotation.md](./Quotation.md) (no separate `Quotation` / `CustomOffer` collections, no new chat card system in v1).
> The idea: **a quote is just a normal Booking with `source = 'quote'`.**

**Contents:** 1 Idea · 2 Money · 3 Customer confirmation · 4 Flow · 5 Cancellation & refunds (customer and artist) · 6 GST · 7 Stripe · 8 Invoicing · 9 Code changes · 10 Why this way · 11 Build order · 12 Questions for the client

---

## 1. The idea in one minute

Today we have one kind of booking:

```
Customer books  →  Artist accepts  →  20% paid  →  80% charged 24h before  →  Service  →  Artist paid
```

We add a second kind, **a quote booking**:

```
Customer asks for a quote  →  Artist sends a price  →  Customer confirms + pays 50%
   →  50% charged 24h before  →  Service  →  Artist paid
```

Think of it like ordering a **custom cake**:

1. You tell the baker what you want (quote request).
2. The baker says "that will cost $1,000 plus GST" (the quote).
3. You say yes and pay half now: part of it is a deposit, and part of it is **"ingredients money"** the baker needs straight away. You can't get the ingredients money back if you change your mind.
4. You pay the other half just before pickup.

We keep **two kinds of booking** in one table, told apart by one field:

| `source` | Meaning |
|:---|:---|
| `null` (or missing) | Normal booking. Nothing changes. |
| `'quote'` | Quote booking (this document). |

---

## 2. How the money works

All examples in this document use **one worked example**, so sections 5 to 8 use the same numbers.

> **Worked example.** The artist is GST-registered and quotes **$1,000 (ex GST)**. GST is $100, so the customer's total is **$1,100**. No promo code, no platform credit, no travel fee.

| Part | % | Amount | When | Who gets it | Refundable? |
|:---|---:|---:|:---|:---|:---|
| **Deposit** | 20% | $220 | Customer accepts the quote | Platform holds it (**existing 20% rules**) | **Yes, only under the existing 20% rules** (see section 5) |
| **Advance** | 30% | $330 | Customer accepts the quote (same payment) | Platform holds it, then **sends it to the artist 7 days later** | **Never, if the customer leaves. Always refunded if the artist is at fault** |
| **Balance** | 50% | $550 | Auto-charged 24h before the booking | Platform holds it until the service is done (**existing 80% rules**) | Existing balance rules |

So when the customer accepts, **one payment of 50% ($550)** is taken. We store it as two lines (20% and 30%) so every rule stays clean.

The percentages are taken from what the customer actually pays by card (after promo code and platform credit), exactly like today.

### Who gets what at the end

- **Day 7 after payment:** the platform sends the **advance** to the artist.
- **After the service and customer sign-off:** the platform sends the artist's normal payout **minus the advance already sent**.

The artist gets the same total as a normal booking. Part of the money just arrives earlier.

---

## 3. The customer must confirm the 30% (hard rule)

Before the customer can accept the quote, the screen shows:

> **You will pay 50% now ($550).**
> 20% ($220) is your deposit.
> **30% ($330) is non-refundable and will be released to the artist in advance (after 7 days).**
> ☐ I understand and agree that the 30% advance is non-refundable and will be released to the artist in advance.

- The **Accept & Pay** button stays disabled until the box is ticked.
- The server **also** checks it: if `advanceConsent` is not `true`, the API refuses (the app alone is not enough).
- We save the proof: time, IP address and the exact wording shown (`advanceConsent.agreedAt`, `ip`, `textVersion`). This helps in a dispute or chargeback.

---

## 4. The flow, step by step

| # | Who | What happens | Booking status |
|:---|:---|:---|:---|
| 1 | Customer | Taps **Request a Quote** on the artist profile. Fills in date, time, place, guests and requirements (and an optional budget). No payment. | `requested` (`source=quote`, `quote.status=requested`) |
| 2 | Artist | Sees it in the normal requests list (marked "Quote"). Sends a **price** (can add a note and an expiry date). Or declines. | `requested` (`quote.status=quoted`) or `declined` |
| 3 | Customer | Sees the price, the 20/30/50 breakdown and the confirmation box. | still `requested` |
| 4 | Customer | Ticks the box, taps **Accept & Pay**. The server takes **50%**. | `confirmed` |
| 5 | System | **7 days after step 4:** sends the 30% advance to the artist. | `confirmed` |
| 6 | System | **24h before the booking:** charges the last 50% (existing job). If it fails: existing 2-hour fix window. | `confirmed` |
| 7 | Artist + customer | Service, completion, sign-off (existing). Artist payout = net payout − advance already sent. | `completed` |

If the customer never accepts, the quote **expires** and **nothing was ever charged**.

---

## 5. Cancellation and refunds (customer and artist)

We reuse the existing rules. The only new thing is the **30% advance**.

**Decided rule (from the client discussion):** the **30% advance is never refundable** when the customer cancels. **Only the 20% deposit is refundable, under the same rules as today** (more than 24 hours before: credit; less than 24 hours before: the late-cancel rule).

**Easy trick:** split the money into two buckets.

- **Bucket A: non-refundable** = the 30% advance.
- **Bucket B: normal rules** = the 20% deposit + the 50% balance (if already charged).

> **Refund method.** Same as today: refunds are paid as **Platform Credit** (paid amount minus Stripe fees), not back to the card. A card refund is an **admin-approved exception** only (for example a chargeback or goodwill).
> **Credit expiry:** the code says 12 months, the legal terms say a minimum of 36 months. This must be checked before launch (see section 12).

### 5.1 Customer cancels (what the customer gets, what the artist gets)

Amounts use the worked example and the fee rule from section 7 ("the Stripe fee follows the money").

| Situation | Customer gets | Artist gets | Platform keeps | Rule source |
|:---|:---|:---|:---|:---|
| Cancels **before accepting** the quote | Nothing was paid | 0 | 0 | New (no money involved) |
| Cancels **more than 24h** before (only the upfront 50% was paid) | **$216.25 credit**: only the 20% deposit ($220) minus its $3.75 Stripe fee | **$324.37**: the advance ($330) minus its $5.63 fee, sent on day 7 | $0 | Existing >24h rule for the deposit; the advance is new (non-refundable) |
| Cancels **less than 24h** before (everything was paid, $1,100) | **$432.50 credit** (50% of the artist's net payout) | **$432.49** (the other 50%; the $324.37 advance counts toward this) | $216.25 (deposit minus its fee) | Existing late-cancel rule (50/50 split of the artist's net payout), now including the advance |
| **No-show** by the customer | Per the existing no-show flow | Advance, plus the existing no-show share | Per the existing flow | Existing |
| **Balance charge fails** and is not fixed in 2 hours | Per the existing auto-cancel rule | Advance kept | Per the existing flow | Existing |

Rules to remember:

- The advance is **never** credited back when the **customer** is the one who leaves.
- In the late-cancel case, the artist's share can never be lower than the advance already sent (guard: `artistShare = max(advance after fee, 50% of net payout)`).
- If the customer cancels **before day 7**, the advance is **still sent on day 7**, as promised on the confirmation screen.

### 5.2 Artist cancels, declines or does not show up (what the customer gets, what the artist loses)

| Situation | Customer gets | Artist gets / loses | Rule source |
|:---|:---|:---|:---|
| Artist **declines the request** or the **quote expires** | Nothing was paid | 0 | Existing / new |
| Artist **cancels before the balance charge** (paid $550) | **$540.62 credit** (everything paid minus Stripe fees of $9.38, **including the advance**) | $0. The advance is **cancelled** if not yet sent, or **reversed** if already sent. Plus the **artist penalty** | Existing artist-cancel rule, plus advance reversal (new) |
| Artist **cancels after the balance** (paid $1,100) | **$1,081.24 credit** ($1,100 minus fees of $18.76) | $0, with the same advance reversal and penalty | Existing, plus advance reversal (new) |
| Artist **no-show** | Same as above | Same as above | Existing penalty, plus advance reversal (new) |

Rules to remember:

- **Advance not sent yet:** the release is **cancelled** (the job skips cancelled-by-artist bookings).
- **Advance already sent:** reverse the Stripe transfer (`transfers.createReversal`). If the artist's balance is too low, record an **artist debit** that is taken from future payouts and tell the admin (this uses the existing `Penalty` flow).
- The **penalty tiers** (by booking value and by time before the booking) and the **48h hard block** stay as they are today.
- Open point: today the customer bears the Stripe fee even when the **artist** cancels. We copy that for now, but it is worth asking whether the platform should absorb the fee when the artist is at fault (see section 12).

### 5.3 Admin override and special cases

- **Admin override** (for example force majeure): admin can issue a full credit or a card refund, including the advance. Every override needs a reason and is logged with the admin's name.
- **Chargeback on the upfront payment:** the evidence is the saved consent (section 3). If the customer wins, the advance transfer is reversed and recovered from the artist's future payouts.
- **Reschedule:** the existing reschedule flow applies. Payments stay as they are, the balance charge moves to 24h before the new date, and the day-7 advance release **does not move**.
- **Booking date is less than 7 days away:** the advance is released on day 7, or together with the final payout if that happens first. The artist is never paid twice.

> The amounts in this section follow today's rules as closely as possible. The remaining open points are in section 12.

---

## 6. GST

We use the **same GST rules as normal bookings**. Nothing new is invented. The only new question is when GST is counted for the advance (see the accountant question in section 12).

| Item | Rule | Example |
|:---|:---|:---|
| **Service GST** | 10% on service + travel + parking, **only if the artist is GST-registered**. If not registered, no GST is added. | $1,000 × 10% = $100 |
| **Customer total** | Price + GST − promo − platform credit | $1,100 |
| **Platform commission** | 20% of the **service price only**. Travel and parking are passed through to the artist at cost. | $200 |
| **GST on commission** | 10% of the commission. The platform always charges this. | $20 |
| **Platform earnings** | Commission + GST on commission | $220 |

Quote-specific points:

- **Who enters the price?** The artist enters the quote **excluding GST** (the same as `servicePrice` today). The server adds GST and shows the customer the total including GST. This avoids confusion for non-GST artists.
- **One GST calculation for the whole quote.** GST is worked out once on the accepted price. The 20% / 30% / 50% split is just a payment schedule, so each part carries its share of GST (for example, the $330 advance includes $30 GST).
- **The price cannot change after acceptance.** If the scope changes, the artist and customer agree a **new quote** (or the booking is cancelled and re-booked).
- **Refunds and GST:** a credit note reverses GST **only on the amount credited back**. Money kept by the artist or the platform (the non-refundable advance, late-cancel fees) is still a payment for a service or a cancellation fee. Its GST treatment is for the **accountant to confirm** (section 12).
- **Invoices** use the existing `stripeGstTaxRateId` so GST shows as a separate line.

---

## 7. Stripe

We keep the existing Stripe set-up (**separate charges and transfers**): the platform takes the customer's money first and pays artists later with `stripe.transfers.create`. That is why the advance can be held for 7 days and then sent.

### 7.1 Payments

| Step | Stripe object | Details |
|:---|:---|:---|
| **Accept & Pay (50%)** | **One** PaymentIntent for $550 on the platform account | Card is saved for later (`setup_future_usage: off_session`). Metadata: `source=quote`, `bookingId`, `stage=deposit+advance`. Idempotency key: `quote-upfront-{bookingId}`. |
| **Record in our database** | `initialPayment` (20%) and `advancePayment` (30%), **same PaymentIntent id** | The webhook marks **both** lines captured and writes two `PaymentTransaction` rows (`INITIAL_20`, `ADVANCE_30`). |
| **Balance (50%)** | Existing off-session PaymentIntent, 24h before | The job already charges the stored `balancePayment.amount`, so 50% works without changes. |
| **Advance release (day 7)** | `stripe.transfers.create` to the artist's connected account | Uses `transfer_group: GRP-{bookingNumber}` and `source_transaction` = the charge of the upfront payment, so Stripe ties the transfer to that charge. Idempotency key: `quote-advance-{bookingId}`. |
| **Final payout** | Existing transfer after customer sign-off | Amount = net payout − advance already sent. |

### 7.2 Stripe fees: "the fee follows the money"

Stripe charges **1.65% + $0.30** (Australia) on every charge. We charge the customer twice (upfront 50% and balance 50%), so there are two fees. Today the platform pays the fee on the 20% deposit and the artist pays the fee on the 80% balance. We keep that idea:

| Money | Who pays the Stripe fee | Example |
|:---|:---|:---|
| 20% deposit (platform money) | **Platform** | $3.75 |
| 30% advance (artist money) | **Artist**, deducted from the advance when it is sent | $5.63 |
| 50% balance (artist money) | **Artist** (existing rule) | $9.38 |

How we split the upfront fee: the fee is charged once on $550 (1.65% × 550 + $0.30 = **$9.38**). It is split in proportion to the lines: deposit 20/50 = **$3.75**, advance gets the rest = **$5.63**. The artist therefore receives **$330 − $5.63 = $324.37** on day 7.

New field on the booking: `stripeAdvanceFee` (the existing `stripeInitialFee` and `stripeBalanceFee` stay).

### 7.3 Full money picture (worked example)

| Who | How much | Calculation |
|:---|---:|:---|
| Customer pays | **$1,100.00** | $220 + $330 + $550 |
| Artist net payout (total) | **$864.99** | $1,100 − $220 platform earnings − $5.63 advance fee − $9.38 balance fee |
| of which sent on day 7 | $324.37 | $330 − $5.63 |
| of which sent after sign-off | $540.62 | $864.99 − $324.37 |
| Platform keeps | **$216.25** | $220 platform earnings − $3.75 deposit fee |
| Stripe fees (total) | $18.76 | $3.75 + $5.63 + $9.38 |

Check: $864.99 + $216.25 + $18.76 = **$1,100.00**.

### 7.4 Refunds in Stripe

- **Platform Credit refunds** (the normal case) do **not** touch Stripe. They are wallet entries (`WalletLedger`), exactly like today.
- **Card refund (admin only):** `stripe.refunds.create` on the PaymentIntent. Because we use separate charges and transfers, an advance that was already sent must be pulled back with `transfers.createReversal` first.
- **If the advance transfer fails** (no connected account, or the artist account is restricted): the release job keeps retrying daily, notifies the artist and shows a warning to the admin. The money stays safely on the platform.
- **Webhooks:** the existing `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `charge.dispute.created` and `account.updated` handlers are reused. The only change is that one PaymentIntent now settles **two** booking lines (deposit and advance).
- **Money safety:** the webhook is the only source of truth for "paid". Every create call has an idempotency key. A repeated webhook leaves the same final state.

---

## 8. Invoicing flow

We reuse the existing invoice code: `issueCustomerStripeInvoice`, `issueArtistRctiStripeInvoice`, `booking.pdf.generator.ts` (receipt and credit note), and `voidOrCreditNoteInvoice`. **One booking has one customer invoice**, updated at each stage. It is not split into three invoices.

### 8.1 Documents and timing

| # | When | Document | To | What it shows |
|:---|:---|:---|:---|:---|
| 1 | Artist sends the quote | *(Optional)* Quote PDF. It is **not** a tax invoice. | Customer | Price, GST, the 20/30/50 schedule, validity date |
| 2 | Customer accepts and pays 50% | **Customer tax invoice** (Stripe invoice, `stripeInvoiceId`) + payment receipt | Customer | Full price, GST, total $1,100, **paid $550**, **balance $550 due on {date}**, and the line "30% advance non-refundable" |
| 3 | Day 7: advance sent | *(No tax document.)* Notification, email and an internal `PaymentTransaction` (`STRIPE_TRANSFER`) | Artist | "$324.37 advance released" |
| 4 | 24h before: balance charged | **Receipt PDF** (`customReceiptPdf`), updated to 100% paid | Customer | Running total and the balance payment |
| 5 | Balance paid / service completed | **Artist RCTI** (recipient-created tax invoice, `artistStripeInvoiceId`) | Artist | Service, GST, platform commission + GST, Stripe fees, **net payout $864.99**, **less advance already received $324.37**, **final payout $540.62** |
| 6 | Any cancellation or refund | **Credit note** (`customCreditNotePdf`, `CR-{bookingNumber}`), and the Stripe invoice is voided or credit-noted | Customer, and artist if affected | Only the amount **credited back** and its GST. The kept advance is shown as "retained (non-refundable)" with no credit |

### 8.2 Rules

- **Amounts come from the stored booking and `PaymentTransaction` records**, never recalculated for display, so documents always match what Stripe charged.
- **Invoice numbers** stay sequential per document type (existing `INV-`, `CR-` patterns) and are never reused.
- **The invoice total cannot change** after the quote is accepted. A change needs a new quote.
- **Artist is the supplier of the service; the platform is the supplier of the facilitation service.** The artist's RCTI is created by the platform on the artist's behalf (the existing arrangement under the Terms). The commission is shown on the same RCTI as today.
- **The advance is not a separate sale.** It is a part payment of the same invoice, so it appears as "amount paid" and not as its own tax invoice.
- **Cancellation by the customer:** the customer invoice is credit-noted for the credited part only. The advance retained by the artist stays on the invoice as paid and is not reversed.
- **Cancellation by the artist:** the invoice is voided or credit-noted in full (as today), the advance reversal is recorded, and the artist gets a credit note or a debit record for it.
- **Storage:** PDFs are stored in media-hub, linked from the booking, emailed when created and downloadable in both apps (the existing `getBookingInvoice`, `getBookingReceipt` and `getArtistInvoice` endpoints).
- **Accountant check before launch:** the timing of GST on the advance, and whether retained non-refundable amounts and late-cancel fees stay taxable (see section 12).

---

## 9. What to change in the code

### 9.1 Database (`packages/db`)

| File | Change |
|:---|:---|
| `Booking/booking.constants.ts` | Add `BOOKING_SOURCE = { QUOTE: 'quote' }` |
| `Booking/booking.interfaces.ts` + `booking.model.ts` | Add `source` (default `null`, indexed) |
| | Add `quote` object: `status` (`requested`, `quoted`, `expired`), `requirements`, `eventType`, `guestCount`, `budgetMin`, `budgetMax`, `quotedAmount`, `quotedNote`, `quotedAt`, `validUntil` |
| | Add `advancePayment` (same shape as `initialPayment`) plus `releaseDate`, `releasedAt`, `stripeTransferId`, `refundable: false` |
| | Add `advanceConsent`: `agreedAt`, `ip`, `textVersion` |
| | Add `stripeAdvanceFee` (artist pays; the existing `stripeInitialFee` and `stripeBalanceFee` stay) |
| `PaymentTransaction/payment-transaction.constants.ts` | Add `ADVANCE_30` and `BALANCE_50` (or one `BALANCE_REMAINDER`). The day-7 release reuses `STRIPE_TRANSFER`. |
| `PlatformSettings` | Add `quoteAdvancePercent` (30), `quoteDepositPercent` (20) and `quoteAdvanceReleaseDays` (7), so admin can change them without a deploy |

### 9.2 Money maths (`booking.utils.ts`)

Add an optional `source` to `calculateBookingBreakdown`. For `source = 'quote'` the function returns:

```
initialDepositAmount = 20%
advanceAmount        = 30%
balanceDueAmount     = total − deposit − advance   (always the remainder, so cents never go missing)
upfrontFee           = 1.65% × (deposit + advance) + $0.30
stripeInitialFee     = upfrontFee × deposit / (deposit + advance)   → platform
stripeAdvanceFee     = upfrontFee − stripeInitialFee                → artist
stripeBalanceFee     = 1.65% × balance + $0.30                      → artist
artistNetPayout      = subtotal − platform earnings − advance fee − balance fee
```

Normal bookings go through the old path, so **no existing test changes**. Add new unit tests next to `booking.financials.test.ts`, including the worked example in this document (total $1,100, net payout $864.99).

### 9.3 Server (`booking.services.ts` and routes)

| New function | Route | Who | What it does |
|:---|:---|:---|:---|
| `createQuoteRequest` | `POST /bookings/quote-request` | Customer | Creates the booking: `source=quote`, `status=requested`, no money taken |
| `sendQuote` | `PATCH /bookings/:id/quote` | Artist | Saves `quotedAmount` (ex GST), note and `validUntil`, then notifies the customer |
| `acceptQuote` | `POST /bookings/:id/quote/accept` | Customer | Checks `advanceConsent === true`, recalculates the price on the server, takes the **50%** in one Stripe payment, writes the deposit and advance lines, and issues the customer invoice |

`acceptQuote` mostly **reuses `executeInitialDepositPayment`**; the only difference is that the amount is 50% and two stage lines are saved. Always recompute the amounts on the server and never trust numbers from the app.

Existing pieces to touch:

- **`customerCancelBooking` / `artistCancelBooking` / `cancelBooking`:** add a branch for `source === 'quote'` using the Bucket A / Bucket B rules in section 5. Best to put the logic in one helper, for example `splitQuoteRefundBuckets(booking)`. Add the advance reversal to the artist-cancel branch.
- **Complete / customer sign-off payout (`customerSign`, ~line 4604):** payout = `artistNetPayout − advance already released`. If the advance has not been released yet, release it here so the artist is never paid twice.
- **Deposit-timeout job:** today an accepted booking is auto-cancelled if the deposit is not paid within 1 hour. For quotes the customer gets until `quote.validUntil`, so skip quotes in that job and add a small "expire old quotes" job.
- **Credit note and invoice code (`booking.pdf.generator.ts`, `booking.invoice.utils.ts`):** these read `initialPayment` and `balancePayment` today. Add the advance line, the "paid vs due" schedule, and the "retained (non-refundable)" line on credit notes. Add the advance and "final payout" lines to the artist RCTI.

### 9.4 Jobs (`jobs/booking.jobs.ts`)

| Job | Change |
|:---|:---|
| **Balance charge (24h before)** | **No change.** It already charges the stored `balancePayment.amount`, so 50% works automatically. Only fix the "80%" wording in the notification text. |
| **New: release advance** | Runs every hour. Finds quote bookings where `advancePayment.status = captured`, `releasedAt = null` and `releaseDate <= now`, and the booking is not cancelled by the artist. Calls `stripe.transfers.create` for `advance − advance fee` and saves `releasedAt` and `stripeTransferId`. It copies the pattern of the existing payout job (~line 869). |
| **New: expire quotes** | Marks quotes as `expired` after `validUntil` or after N days with no artist reply. |

### 9.5 Apps (customer and artist)

- **Customer:** "Request a Quote" button on the artist profile and a quote form. A "Quote" badge in My Bookings. A quote screen with the price breakdown (20 / 30 / 50, GST shown), the confirmation checkbox, and **Accept & Pay**.
- **Artist:** "Quote" badge in requests. A "Send price" form (amount ex GST, note, expiry). A booking detail showing the advance status (waiting, released on {date}) and the final payout.
- **Invoices and receipts:** show the three payments (deposit, advance, balance) and the paid-vs-due schedule.
- **Emails and notifications:** quote requested, quote sent, quote accepted (with receipt), advance released, plus the existing balance and cancellation emails.

---

## 10. Why this is the best way (and not the alternatives)

| Option | Verdict |
|:---|:---|
| **A. Quote = Booking with `source` (this plan)** | **Chosen.** Calendar, reminders, balance job, cancel, reschedule, no-show, invoices, reviews and payout all keep working. Smallest change. |
| B. Separate `Quotation` + `CustomOffer` collections (earlier plan) | More models, more endpoints, and the data must be copied into a Booking later. Can be added later if we need many offer versions. |
| C. Send the 30% straight to the artist at payment (destination charge) | Money leaves before we can refund an artist-fault cancellation. **Holding it for 7 days and then transferring is safer.** |

Why "hold then transfer"? The platform already pays artists with `stripe.transfers.create` after completion, so holding the 30% for 7 days and then sending it uses **the same tools**, with no new Stripe setup. If something goes wrong in the first 7 days, we still have the money.

---

## 11. Build order (small steps)

1. **DB and maths:** `source`, `quote`, `advancePayment`, constants, and `calculateBookingBreakdown` for quotes (including GST and the Stripe fee split), with unit tests for the worked example.
2. **Request and price:** `createQuoteRequest` and `sendQuote`, plus notifications.
3. **Accept and pay:** `acceptQuote` with the consent check, the 50% charge and the customer invoice.
4. **Money later:** the release-advance job, the payout minus advance, and checking that the balance job charges 50%.
5. **Cancellation:** the quote branches in the cancel functions (customer and artist), with tests for every row in section 5.
6. **Invoices:** the advance line on invoice, receipt, RCTI and credit note.
7. **Polish:** emails, the expire-quotes job, and the app screens.

Test everything in Stripe test mode before release, including a declined card, a cancelled booking before and after day 7, a failed advance transfer, and an artist cancel after the advance was sent.

---

## 12. Questions for the You (NAZ)

**Already decided**

- [x] **Customer cancels:** the 30% advance is **non-refundable**. Only the 20% deposit is refundable, under the same rules as today (more than 24h before: credit; less than 24h before: the late-cancel rule).

**Refunds and cancellation**

- [ ] **Late-cancel (less than 24h):** the proposal counts the advance toward the artist's 50% share (section 5.1). Confirm this, or should it be charged on top?
- [ ] **Artist cancel:** is the 30% fully returned to the customer if the artist cancels? (Proposed: yes.)
- [ ] **Stripe fee on artist cancel:** should the platform absorb the Stripe fee when the artist is at fault? (Today the customer bears it.)
- [ ] **Credit expiry:** 12 months (code today) or at least 36 months (legal terms)?
- [ ] **Refund method:** Platform Credit only (as today), or can the customer choose a card refund?

**Money and Stripe**

- [ ] **Release day:** 7 days after payment (proposed), or 7 days before the booking date?
- [ ] **Stripe fees:** is "the fee follows the money" (section 7.2) acceptable? That means the platform pays on the 20%, the artist pays on the 30% and 50%.
- [ ] **Platform Credit:** can the customer use Platform Credit toward the 50% payment?
- [ ] **Failed advance transfer:** how long do we keep retrying before the admin steps in?

**GST and accounting**

- [ ] **Quote price:** is the artist's quote entered **excluding GST** (proposed)?
- [ ] **Accountant:** confirm when GST is counted for the advance, and the GST treatment of the non-refundable advance and late-cancel fees. This must be confirmed before launch.
- [ ] **RCTI:** confirm the RCTI wording when part of the artist's share is paid early.

**Quote rules**

- [ ] **Quote expiry:** how long can a quote stay open? (Suggested: 72 hours for the artist to reply, 7 days for the customer to accept.)
- [ ] **Minimum price or lead time:** is there a minimum quote value, and a minimum number of days before the event? (The balance is charged 24h before, so it must be more than 24h after accepting.)
- [ ] **Legal wording:** can the lawyer or client approve the exact "non-refundable" text and the Terms? (Australian Consumer Law.)
