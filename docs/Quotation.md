# Custom Quotation & Milestone Payment Module – Full Plan

Dec 19, 2026 · Mostafizur Rahaman

---

## 1. Overview and scope

A customer asks an artist for a quotation on a large booking or event, they negotiate in the inbox chat, and the artist sends a custom offer. Accepting the offer creates a normal booking, which is paid in three stages: 20% to confirm, 30% or more as an advance sent directly to the artist, and the balance charged to the platform 24 hours before the booking date.

### Goals

- Handle large or custom bookings that the fixed-price flow cannot cover.
- Keep the negotiation in the inbox chat, so requirements, offer and payments sit in one record.
- Treat the accepted offer as a booking, so the calendar, reminders, completion, payout, invoices, cancellation, reschedule, no-show and reviews reuse the existing booking code.
- Send the advance straight to the artist's connected Stripe account.

### In scope

- Quotation request form (customer) with event details and requirements.
- Quotation thread in the inbox, linked to normal chat.
- Custom offer: create, revise, accept, reject, expire.
- Conversion of the accepted offer into a booking.
- The advance stage (new) and the 24-hour balance charge (existing job, reused).
- Cancellation, refund and invoice rules for custom bookings.
- Emails, in-app notifications, admin visibility.

### Out of scope (for v1)

- Multi-artist group quotations.
- Payment percentages other than those in section 3.
- A new dispute screen; admin handles disputes manually.

### Terms used in this document

| Term | Meaning |
|:---|:---|
| Quotation request | The customer's requirement submission to one artist. |
| Custom offer | The artist's formal priced proposal sent after discussion. |
| Custom booking | A booking created from an accepted custom offer. |
| Confirmation payment | Stage 1: 20% of the total, paid when the customer accepts the offer. Kept by the platform. |
| Advance payment | Stage 2: 30% or more, paid by the due date in the offer, directly to the artist. |
| Balance payment | Stage 3: the remainder, charged automatically to the platform 24 hours before the booking date. |

---

## 2. Actors and end-to-end flow

A request moves from the customer to one artist, is negotiated in the inbox, becomes a priced offer, and turns into a booking when the customer accepts and pays the first 20%.

> *Flow diagram (not included in this file).* The dashed loop is the negotiation: a revision request sends the artist back to chat and a new offer version. From step 4 onwards it is a normal booking, so steps 6 to 8 are the existing balance job, completion and payout. The highlighted step is the advance that goes straight to the artist.

| Actor | Role in this module |
|:---|:---|
| Customer | Submits the request, negotiates in chat, accepts the offer, pays the 20% and the advance, keeps a card on file for the balance, confirms completion |
| Artist | Replies in chat, builds and sends the offer, receives the advance directly, completes the booking |
| Platform | Hosts the chat, calculates totals, creates the booking, collects stage 1 and stage 3, charges the balance 24 hours before, pays out, handles refunds and reminders |
| Admin | Monitors quotations and custom bookings, handles disputes, adjusts settings |
| Stripe | Processes the three payments and sends the advance to the artist's connected account |

---

## 3. Payment structure

The customer pays the offer total in three stages: 20% on acceptance, at least 30% as an advance that goes directly to the artist, and the remainder charged to the platform 24 hours before the booking date.

| # | Stage | Amount | When | Who receives it |
|:---|:---|:---|:---|:---|
| 1 | Confirmation payment | 20% of total | Customer accepts the offer | Platform (its commission; same as the existing 20% deposit) |
| 2 | Advance payment | 30% or more, chosen by the artist (max 80%) | By the due date in the offer | Artist's connected Stripe account, directly |
| 3 | Balance payment | Total minus stages 1 and 2 | Charged automatically 24 hours before the booking date | Platform; paid out to the artist after the booking is completed |

### Worked example: offer total AUD 5,000, advance 30%

| Stage | Calculation | Amount (AUD) | Goes to |
|:---|:---|---:|:---|
| Confirmation | 20% × 5,000 | 1,000 | Platform |
| Advance | 30% × 5,000 | 1,500 | Artist, immediately |
| Balance | 5,000 − 1,000 − 1,500 | 2,500 | Platform, then artist after completion |

Over the whole booking the artist receives the advance plus the balance, which is the same 80% share as in a normal booking, less Stripe fees. The only difference from a normal booking is that part of that 80% arrives early, straight from the customer.

### Rules

- The artist sets the advance percentage (minimum 30%, maximum 80%) and its due date when creating the offer. The due date must be at least 72 hours before the booking date. The customer cannot change either; they can ask for a revision in chat.
- All amounts are stored in cents. Stages 1 and 2 are rounded; stage 3 is always the remainder, so the stages add up to the offer total. If the advance is 80%, stage 3 is zero and the balance job skips it.
- Currency is AUD. GST, commission and Stripe fee rules are the same as for normal bookings.
- The artist needs a Stripe Connect account with charges and payouts enabled before sending an offer; without it the advance cannot go directly to them.
- The booking date is locked for the artist from the moment stage 1 is paid, using the existing availability and blocked-date checks.
- Stage 3 uses the card saved at stage 1 and the existing balance job. If it fails, the customer gets the existing 2-hour rectification window; if they do not pay, the booking is cancelled under the existing rule (section 10.2).
- Because stage 3 is charged 24 hours before the date, the booking date must be more than 24 hours after acceptance. The advance due date therefore falls before the balance charge.

---

## 4. Quotation status lifecycle

The quotation has its own status until the customer pays stage 1. From then on the booking record carries the status, and the quotation only shows **Booked** with a link to it. No money is taken before the offer is accepted.

> *Status diagram (not included in this file).* `Closed` is reachable from Requested, Negotiating or Offer sent (the customer rejects, the artist withdraws, or the request or offer expires). After Booked, the usual booking rules apply: cancel is possible from Booked or Advance paid, and a failed balance charge that is not fixed in the 2-hour window also cancels the booking. The offer keeps its own status (draft, sent, accepted, rejected, withdrawn, expired), so one quotation can hold several offer versions.

| Transition | Triggered by | Side effects |
|:---|:---|:---|
| Requested to Negotiating | Artist's first reply | Chat thread active |
| Negotiating to Offer sent | Artist sends offer | Offer card in chat, customer notified |
| Offer sent to Booked | Stage 1 payment succeeds (webhook) | Booking created as confirmed, date locked, card saved, invoice started |
| Booked to Advance paid | Stage 2 payment succeeds (webhook) | Funds go to the artist, receipt sent |
| Advance paid to Balance paid | Balance job, 24 hours before the booking date | Off-session charge of the remainder; existing 2-hour fix window on failure |
| Balance paid to Completed | Artist completes and customer signs off (existing flow) | Payout to the artist, final invoice, review request |

---

## 5. Data model

Two new collections (`Quotation`, `CustomOffer`) cover the negotiation. When the customer pays stage 1, the server creates a normal `Booking` from the offer, so most of the existing booking fields, jobs and screens work unchanged. Models live in `packages/db/src/apps/modules/`.

### Quotation (the customer's request and its thread)

| Field | Type | Notes |
|:---|:---|:---|
| quotationNumber | string | Unique, e.g. QT-000123 |
| customer, artist | ObjectId (User) | One quotation = one customer and one artist |
| chat | ObjectId (Chat) | The inbox conversation, created or reused on submit |
| eventTitle, eventType | string | Wedding, corporate, shoot, other |
| eventDate, startTime, endTime | date, string | Requested window |
| location | object | Address snapshot and visit type |
| guestCount | number | People needing service |
| requirements | string | Free-text brief |
| attachments | string[] | Reference images or files |
| budgetMin, budgetMax | number (optional) | Customer's range, AUD |
| status | enum | requested, negotiating, offer_sent, booked, closed |
| activeOffer | ObjectId (CustomOffer) | Latest non-withdrawn offer |
| booking | ObjectId (Booking) | Set when the offer is accepted and paid |
| expiresAt | date | Auto-close if the artist never responds |

### CustomOffer (the artist's priced proposal, versioned)

| Field | Type | Notes |
|:---|:---|:---|
| quotation | ObjectId | Parent request |
| version | number | Increments on each revision; old versions are kept |
| lineItems | array | Description, quantity, unit price |
| subtotal, gstAmount, total | number | Computed on the server only |
| bookingDate, startTime, endTime, location | fields | What the booking will be created with |
| advancePercentage | number | 30 to 80, set by the artist |
| advanceDueDate | date | At least 72 hours before bookingDate |
| terms | string | Scope, inclusions, cancellation terms |
| validUntil | date | Offer expiry |
| status | enum | draft, sent, accepted, rejected, withdrawn, expired |
| booking | ObjectId (Booking) | Set on acceptance |

The three payment amounts are not stored on the offer. They are calculated from the total and `advancePercentage`, and stored on the booking once it exists.

### Changes to existing models

- **Booking:** add `isCustomOffer`, `customOffer`, `quotation`, and a new `advancePayment` stage (same shape as `initialPayment` and `balancePayment`: percentage, amount, status, PaymentIntent id, paid date, due date). Set `initialPayment` to 20%, `balancePayment.amount` to the remainder, and `balancePayment.dueDate` to 24 hours before the booking date. Add `advanceReceivedByArtist` so the final payout deducts what the artist already received.
- **PaymentTransaction:** add type `ADVANCE`. The stage 1 and stage 3 payments reuse `INITIAL_20` and the balance type; because the balance is no longer always 80%, add `BALANCE_REMAINDER` and have the balance job and webhook accept both.
- **Chat message:** add message types `quotation_card`, `offer_card` and `system`, with an optional `refType` and `refId`. Text and image types stay as they are.
- **Booking history:** record quotation events in the same history collection used for bookings.

---

## 6. API endpoints

A new server module `Quotation` under `apps/server/src/app/modules/` handles the negotiation and the advance. Once a booking exists, the existing Booking routes handle everything else. All routes require authentication.

### New endpoints

| Method and path | Role | Purpose |
|:---|:---|:---|
| `POST /quotations` | Customer | Submit a request to an artist; creates or reuses the chat |
| `GET /quotations` | Customer, Artist | List own quotations, filter by status |
| `GET /quotations/:id` | Customer, Artist | Quotation with active offer and linked booking |
| `PATCH /quotations/:id/cancel` | Customer, Artist | Close a quotation before an offer is accepted |
| `POST /quotations/:id/offers` | Artist | Create and send a custom offer (version 1 or a revision) |
| `PATCH /offers/:id` | Artist | Edit a draft offer |
| `PATCH /offers/:id/withdraw` | Artist | Withdraw a sent offer before acceptance |
| `POST /offers/:id/accept` | Customer | Accept: re-check the date, create the booking, return the stage 1 payment |
| `POST /offers/:id/reject` | Customer | Reject with an optional reason |
| `POST /bookings/:id/advance/pay` | Customer | Pay the advance (destination charge to the artist) |
| `GET /admin/quotations` | Admin | Review and search quotations and custom bookings |

### Existing endpoints reused for custom bookings

- Pay balance manually if the 24-hour charge failed (`payBalance`).
- Complete booking, customer sign-off, and payout.
- Customer and artist cancel, reschedule request and response.
- No-show report and verification.
- Invoice, receipt and credit note downloads.
- The Stripe webhook, extended to recognise the advance by its metadata.

### Rules for every endpoint

- Validate input with the same schema layer as the other modules (see `booking.validations.ts`).
- Never trust amounts from the client. Totals, GST, commission and the three stage amounts are computed on the server.
- State changes check the current status first and fail with a clear error if the transition is not allowed (section 4).
- Payment creation is idempotent: one open payment intent per stage, keyed by booking id and stage.
- Only the artist and customer on the quotation can read it; admins can read everything.

---

## 7. Inbox chat integration

The negotiation happens in the existing Chat module (REST plus `chat.socket.ts`), so the quotation needs no second messaging system. The chat gains structured cards for the quotation and the offer.

1. **Submit.** When the customer submits a quotation, the server finds or creates the chat between that customer and artist, then posts a `quotation_card` message with the event summary. The artist sees it in the inbox in real time over the socket.
2. **Discuss.** Both sides use normal text and image messages to clarify requirements. The chat header shows a quotation badge and a link to the full request.
3. **Offer.** When the artist sends an offer, the server posts an `offer_card` message: total, three-stage schedule, valid-until date, and Accept and Reject buttons for the customer.
4. **Updates.** Each status change (revised, accepted, rejected, expired, booking created, advance paid, balance charged, completed) posts a short system card so the conversation doubles as the audit trail.

### Chat changes needed

- Extend `CHAT_MESSAGE_TYPE` with `quotation_card`, `offer_card` and `system`; add an optional `refType` and `refId` on the message schema.
- Add a `quotation` filter to the conversation list filters, next to `booking_active`.
- Messages of the new types are created only by the server, never through the public send-message endpoint.
- Cards re-fetch the current quotation status on render, so an old card never shows a stale Accept button.

---

## 8. Stripe Connect design

Each stage is its own PaymentIntent. Stages 1 and 3 reuse the existing booking payment code and the 24-hour balance job; only the advance is new, and it uses a destination charge so the money reaches the artist's connected account immediately while the platform can still refund it.

| Stage | Stripe object | Money flow |
|:---|:---|:---|
| 1 Confirmation | PaymentIntent on the platform account, card saved for later (existing deposit code) | Stays on the platform balance as commission |
| 2 Advance | PaymentIntent with `transfer_data.destination` = artist's connected account, no application fee | Moves to the artist on success |
| 3 Balance | Off-session PaymentIntent on the saved card, created by the existing job 24 hours before the booking date | Platform collects; transfer to the artist after completion |

**Artist payout at completion.** The existing payout amount (`artistNetPayout`) is the artist's full share. The transfer at completion is that amount minus the advance the artist already received (`advanceReceivedByArtist`). With the AUD 5,000 example this is the 2,500 balance, less fees.

**Metadata on every custom-booking intent:** `type=custom_booking`, `bookingId`, `quotationId`, `offerId`, `stage` (confirmation, advance, balance), `customerId`, `artistId`. The webhook reads this to update the right booking.

### Webhook events to handle

- `payment_intent.succeeded`: mark the stage paid, write a PaymentTransaction, post a chat card, move the status forward. For stage 1, this is where the booking becomes confirmed.
- `payment_intent.payment_failed`: mark the stage failed and notify the customer. A failed balance starts the existing 2-hour fix window.
- `charge.refunded` and `charge.dispute.created`: update the stage and flag the booking for admin review.
- `account.updated`: if the artist loses payout capability, block new offers and warn about open custom bookings.

### Money safety rules

- Idempotency keys on every Stripe create call: `custom-{bookingId}-{stage}`.
- The webhook is the only source of truth for "paid". A client redirect never marks a stage as paid.
- Webhook handlers are idempotent: a repeated event leaves the same final state.
- The balance job must skip a custom booking whose advance is unpaid and past due; that booking goes to the cancellation rule in section 10.2 instead.
- Who bears Stripe fees on the advance is an open question (section 12).

---

## 9. Notifications and emails

Every step sends an in-app notification through the Notification module and an email through the existing `email-sender` and `email-templates` packages, as `booking.emails.ts` does today.

| Event | Customer | Artist |
|:---|:---|:---|
| Quotation submitted | Confirmation email | In-app, push and email: new request |
| Offer sent or revised | In-app and email with the offer summary | Confirmation |
| Offer expiring in 24 hours | Reminder | In-app only |
| Offer accepted, stage 1 paid, booking created | Receipt, schedule and booking details | In-app and email: booking confirmed |
| Advance due in 3 days and 1 day | Reminder with pay link | In-app only |
| Advance paid | Receipt | In-app and email: funds received |
| Balance auto-charged, 24 hours before (existing) | Receipt | In-app and email: balance collected |
| Balance failed, 2 hours to fix (existing) | Urgent: pay now | Notice that payment is pending |
| Booking completed and paid out (existing) | Final invoice, review request | Payout notice and RCTI |
| Cancelled or refunded | Refund details | Cancellation details |

Scheduled reminders and auto-expiry run in the existing `jobs` folder next to `booking.jobs.ts`.

---

## 10. Cancellation, refunds, invoicing and edge cases

A custom booking follows the existing booking rules wherever it can. This section lists where it does, and where the advance forces a new rule. New rules are proposals for the client to confirm; their numbers should live in `PlatformSettings` so the admin can change them without a deploy.

### 10.1 Edge cases before and during the booking

| Situation | Rule |
|:---|:---|
| Artist never replies to a quotation | Auto-close after 72 hours; customer notified (confirm the window) |
| Offer not accepted by its valid-until date | Offer expires; the artist may send a new version |
| Artist edits an offer after sending | Creates a new version; the older offer is withdrawn and cannot be accepted |
| Booking date less than 24 hours after acceptance | Not allowed, because the balance is charged 24 hours before the date |
| Date clash | Availability is checked when the offer is sent and again on acceptance |
| Advance unpaid at its due date | Reminders, then a 24-hour grace period, then auto-cancel (row 3 in section 10.2) |
| Balance charge fails at 24 hours | Existing rule: 2-hour window to fix, then auto-cancel (row 9) |
| Artist's Stripe account becomes restricted | Block new offers; open custom bookings get an admin warning |
| Customer wants a change after stage 1 | Agree in chat; a price change needs a new variation offer (section 12) |
| Reschedule | Existing reschedule request and response. Payments stay; the balance due date moves to 24 hours before the new date. If the new date falls inside the advance due window, the due date moves too |

### 10.2 Cancellation and refund scenarios

Amounts use an offer total of AUD 5,000 with a 30% advance (stage 1 = 1,000, stage 2 = 1,500, stage 3 = 2,500), ignore Stripe fees, and show the platform's 1,000 as the commission it holds. The last column says whether the rule already exists for normal bookings.

| # | Scenario | Customer gets back | Artist keeps | Platform keeps | Rule source |
|:---|:---|:---|:---|:---|:---|
| 1 | Customer rejects the offer, or it expires | Nothing was paid | 0 | 0 | New, no money involved |
| 2 | Customer cancels after stage 1, before the advance | 0 | 0 | 1,000 | New (normal bookings return the deposit as credit when cancelled more than 24 hours ahead) |
| 3 | Advance unpaid after its due date plus 24-hour grace period | 0 | 0 | 1,000 | New |
| 4 | Customer cancels after the advance, 30 or more days before the date | 1,500 | 0 | 1,000 | New tier |
| 5 | Same, 14 to 29 days before | 750 | 750 | 1,000 | New tier |
| 6 | Same, less than 14 days but more than 24 hours before | 0 | 1,500 | 1,000 | New tier |
| 7 | Same, less than 24 hours before (balance already charged) | 1,250 | 1,500 + 1,250 | 1,000 | Existing 50/50 split of the artist's net payout, applied to the part not yet paid out |
| 8 | Artist cancels at any time | Everything paid: 2,500 before the balance charge, 5,000 after | 0, the advance is reversed | 0 | Existing credit rule and penalty tiers, plus the advance reversal (new) |
| 9 | Balance fails and is not fixed within 2 hours | 1,000 | 1,500 | 0 | Existing rule for stage 1; the advance stays with the artist |
| 10 | Customer no-show | Per the existing no-show flow | Advance, plus the existing no-show share | Per the existing flow | Existing |
| 11 | Artist no-show | As row 8 | 0, the advance is reversed | 0 | Existing penalty, plus the advance reversal (new) |

If the client prefers to keep the normal-booking rules unchanged, rows 2 to 6 collapse into the existing rule (more than 24 hours before: everything paid comes back as credit), and only the advance reversal needs new code. This is the first open question in section 12.

**Chargeback.** If the customer's bank disputes the advance, the loss falls on the artist's connected account. The booking is flagged and the artist gets Stripe's evidence request.

**Force majeure.** Admin can override any row with a full credit or refund and a note. The override is logged with the admin's name and reason.

### 10.3 How refunds are paid

Normal bookings refund as Platform Credit (paid amount minus Stripe fees, valid 12 months), not to the card. Custom bookings do the same, so the finance logic stays in one place.

| Stage | What happens on a refund | Money comes from |
|:---|:---|:---|
| 1 Confirmation | Credit issued from the platform's holding | Platform balance |
| 2 Advance | Transfer to the artist is reversed in Stripe, then credit issued | Artist's connected account |
| 3 Balance | Credit issued; if the artist payout already went out, that transfer is reversed too | Platform, then artist |

- Card refunds are an admin-approved exception, for example for a chargeback or an agreed goodwill refund.
- If the artist's balance is too low for a reversal, the shortfall becomes an artist debit, deducted from future payouts; admin is notified.
- Every refund writes a `REFUND` PaymentTransaction, posts a chat card, emails both parties, and issues a credit note.

### 10.4 Invoicing

Invoicing reuses the booking module (`booking.invoice.utils.ts`, `booking.pdf.generator.ts`, the Stripe invoice and RCTI functions). One booking has one customer invoice that is updated at each stage, not three separate invoices.

| Document | Issued when | To | Contents |
|:---|:---|:---|:---|
| Customer tax invoice | Stage 1 succeeds (booking created) | Customer | Line items, GST, total, three-stage schedule |
| Payment receipt | Each stage succeeds | Customer | Stage, amount, date, card, running balance (advance receipt is new) |
| Recipient-created tax invoice (RCTI) | Balance is paid, or 24 hours before the date if the balance is zero | Artist | Total, GST, commission, net payout; shows the advance as already received |
| Credit note | Any refund or cancellation | Customer and artist | Refunded amount, GST adjustment, reference to the original invoice |

- Invoice numbers are sequential per document type and never reused.
- Amounts on every document are read from the stored booking and PaymentTransaction records, so documents match what Stripe charged.
- PDFs are stored in media-hub, linked from the booking, emailed on creation, and downloadable from both apps.
- The total cannot change after stage 1 is paid. A scope or price change is a separate variation offer.
- The GST treatment of an advance paid directly to the artist needs the accountant's confirmation before launch.

### 10.5 Security and abuse

- Role and ownership checks on every route; an artist cannot see another artist's quotations.
- Rate-limit quotation submission per customer and per artist, to prevent spam.
- Warn users in chat that payments outside the platform are not protected, and block phone numbers and emails in quotation threads if the client agrees.
- Attachments go through the existing media-hub with type and size limits.
- Log every status change with actor and time, in the same way as booking history.

---

## 11. Implementation phases and task breakdown

Five phases, each ending in something that can be tested on its own. No dates are set yet; estimates need the team's capacity.

### Phase 1: Foundation
*Done when a customer can submit a request and the artist sees it in the inbox.*

- [ ] `Quotation` and `CustomOffer` models, interfaces and constants in `packages/db`
- [ ] Chat message types `quotation_card`, `offer_card`, `system` and the `refType`/`refId` fields
- [ ] Quotation module: submit, list, get, cancel, with validation
- [ ] Socket event and notification for a new quotation

### Phase 2: Offers and booking creation
*Done when accepting an offer creates a confirmed booking after stage 1.*

- [ ] Offer create, edit, version, withdraw endpoints with server-side totals, GST and commission, and rounding tests
- [ ] Offer card in chat with accept and reject actions
- [ ] Accept: re-check availability, create the Booking from the offer, take the 20% through the existing deposit code
- [ ] Expiry and auto-close jobs

### Phase 3: Advance and balance
*Done when all three stages move money correctly in Stripe test mode.*

- [ ] `advancePayment` on Booking and the `ADVANCE` transaction type
- [ ] Advance destination charge to the artist; reminders; due-date handling; auto-cancel after the grace period
- [ ] Balance job: use the remainder amount, accept `BALANCE_REMAINDER`, skip a booking whose advance is overdue
- [ ] Payout at completion minus the advance already received
- [ ] Webhook routing by metadata, idempotent handlers
- [ ] Artist Connect account check before sending an offer

### Phase 4: Cancellation, refunds and invoices
*Done when every row in section 10.2 has a passing test.*

- [ ] Custom-booking branches in the customer and artist cancel functions, including advance reversal
- [ ] Settings for tiers and windows in `PlatformSettings`
- [ ] Customer invoice, advance receipt, RCTI showing the advance, credit notes
- [ ] Reschedule, no-show and chargeback handling for custom bookings

### Phase 5: Client apps, QA and release

- [ ] Customer screens: request form, quotation list and detail, offer card, advance payment
- [ ] Artist screens: request inbox, offer builder, advance status
- [ ] Email templates for every row in section 9
- [ ] End-to-end test in Stripe test mode, including declined cards, an unpaid advance and a restricted account
- [ ] Staged release behind a feature flag

---

## 12. Open questions for the client

The plan is buildable as written, but these decisions change money flow or rules and should be settled before Phase 3.

- [ ] **Cancellation policy for custom bookings.** Keep the normal-booking rules (more than 24 hours before: everything paid returns as credit) or use the stricter tiers in section 10.2, so the artist keeps part of the advance? This changes rows 2 to 6.
- [ ] **Who keeps the 20% confirmation payment?** The plan assumes the platform keeps it as its commission, as in normal bookings. If it should be passed to the artist, commission must come from another stage.
- [ ] **Advance range.** Is 30% to 80% right, and is a due date at least 72 hours before the booking date acceptable?
- [ ] **Stripe fees on the advance.** A destination charge debits the processing fee from the platform. Should the platform absorb it, or should the artist bear it as with the balance?
- [ ] **Refund form.** Platform credit only, as for normal bookings, or can customers choose a card refund?
- [ ] **Minimum lead time.** The balance is charged 24 hours before the date, so quotations need a booking date more than 24 hours after acceptance. Is a longer minimum wanted?
- [ ] **Minimum order value.** What counts as a big booking or event that may use quotations, so the normal flow is not bypassed?
- [ ] **Several artists.** Can a customer request quotations from several artists for the same event?
- [ ] **Variations.** Should extra work after stage 1 be a new three-stage offer or a single payment?
- [ ] **Accounting.** Does the accountant confirm the GST and RCTI treatment of an advance paid directly to the artist?
- [ ] **Off-platform contact.** Should the chat block phone numbers and emails in quotation threads?
