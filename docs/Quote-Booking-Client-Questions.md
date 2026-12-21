
## Purpose of this document

This document sets out how quote bookings will work on the platform, including payments, refunds, cancellations, GST, card processing fees and invoicing. It then lists the decisions we need from you before development begins.

- **Part A** describes the proposed solution.
- **Part B** lists the decisions required. Each question includes our recommendation and the reason for it, so you can approve it or provide an alternative.
- **Part C** is a one-page summary for sign-off.

Where a question relates to tax or legal wording, we have flagged it for review by your accountant or lawyer.

---

# Part A: Proposed Solution

## A1. Summary

The platform will support two types of booking:

| | Standard booking (current) | Quote booking (new) |
|:---|:---|:---|
| **Pricing** | Fixed price from the artist's service list | Custom price proposed by the artist after the customer describes their requirements |
| **Payment schedule** | **20%** at confirmation, **80%** charged 24 hours before the booking | **20%** deposit and **30%** advance, paid together as **50%** on acceptance, then **50%** charged 24 hours before the booking |
| **All other features** | Calendar, reminders, rescheduling, completion, reviews, payout | **Identical.** A quote booking is a standard booking with a "quote" label |

Because a quote booking is built on the existing booking system, all current features continue to work without being rebuilt. This keeps the delivery scope and risk low.

## A2. Customer journey

| Step | Who | Action |
|:---|:---|:---|
| 1 | Customer | Selects **Request a Quote** on the artist's profile and provides the date, time, location, guest count, requirements and an optional budget. **No payment is taken.** |
| 2 | Artist | Reviews the request in their normal requests list (marked "Quote"). Submits a price (excluding GST), an optional note and an expiry date, or declines the request. |
| 3 | Customer | Reviews the total (including GST) and the payment schedule. |
| 4 | Customer | Confirms the advance conditions by ticking the acknowledgement box (see A4), then pays **50%** in a single card payment. The booking is confirmed. |
| 5 | Platform | **7 days after payment**, releases the 30% advance to the artist. |
| 6 | Platform | **24 hours before the booking**, automatically charges the remaining 50% to the customer's saved card. If the charge fails, the customer has the existing 2-hour window to resolve it. |
| 7 | Customer and artist | The service is completed and signed off. The artist receives the remainder of their payout, **less the advance already paid**. |

If the customer does not accept the quote, it expires and **no payment is ever taken**.

## A3. Payment structure

All examples in this document use the same job, so that the figures can be checked consistently:

> The artist is registered for GST and quotes **$1,000 excluding GST**. GST is $100. The customer's total is **$1,100**.

| Component | Share | Amount | Due | Treatment | Refundable to the customer? |
|:---|---:|---:|:---|:---|:---|
| **Deposit** | 20% | $220 | On acceptance | Held by the platform | **Yes**, under the existing deposit rules |
| **Advance** | 30% | $330 | On acceptance (same payment as the deposit) | Held by the platform, then **released to the artist after 7 days** | **No**, if the customer cancels. **Yes**, if the artist is at fault |
| **Balance** | 50% | $550 | Automatically, 24 hours before the booking | Held until the service is completed, then paid out | Under the existing balance rules |

The customer therefore pays **$550** on acceptance and **$550** 24 hours before the booking. The artist receives the same total as under a standard booking. A portion (the advance) is simply paid earlier.

## A4. Customer acknowledgement of the advance

Before accepting a quote, the customer must read and confirm the following. The **Accept & Pay** button remains disabled until the box is ticked:

> **You will pay 50% now ($550).**
> 20% ($220) is your deposit.
> **30% ($330) is non-refundable and will be released to the artist in advance, 7 days after payment.**
> ☐ I understand and agree that the 30% advance is non-refundable and will be released to the artist in advance.

- The requirement is enforced on our servers as well as in the app, so it cannot be bypassed.
- We record the date, time and exact wording the customer agreed to. This is our evidence if a payment is later disputed.

## A5. Cancellation by the customer

**Agreed principle:** the 30% advance is never refunded if the customer cancels. Only the 20% deposit is refundable, under the existing rules (more than 24 hours before the booking: credit; less than 24 hours: the late-cancellation rule).

Consistent with the current platform, refunds are issued as **Platform Credit** (credit on the customer's account for future bookings), equal to the amount paid less card processing fees.

| When the customer cancels | Customer receives | Artist receives | Platform retains |
|:---|:---|:---|:---|
| **Before accepting the quote** | Nothing was paid | Nothing | Nothing |
| **More than 24 hours before the booking** (50% paid) | **$216.25 credit**: the $220 deposit less its $3.75 card fee | **$324.37**: the $330 advance less its $5.63 card fee, released on day 7 | $0 |
| **Less than 24 hours before the booking** (100% paid, $1,100) | **$432.50 credit**: half of the artist's net payout, per the existing late-cancellation rule | **$432.49**: the other half. The advance already received counts toward this amount | $216.25: the deposit less its card fee |
| **Customer does not attend** | Per the existing no-show rule | The advance plus the existing no-show share | Per the existing rule |
| **Balance charge fails** and is not resolved within 2 hours | Per the existing auto-cancellation rule | Retains the advance | Per the existing rule |

Additional points:

- If the customer cancels before day 7, the advance is **still released to the artist on day 7**, as the customer agreed to in A4.
- The artist's share will never be lower than the advance they have already received.

## A6. Cancellation by the artist

Where the artist declines, cancels or fails to attend, the customer is not at fault. The 30% advance is therefore **not retained**: the customer receives **everything they paid**, as Platform Credit, less card processing fees.

| Situation | Customer receives | Consequence for the artist |
|:---|:---|:---|
| Artist **declines** the request, or the quote **expires** | Nothing was paid | None |
| Artist **cancels before the balance is charged** ($550 paid) | **$540.62 credit** ($550 less $9.38 card fees), **including the 30% advance** | Receives nothing. An unpaid advance is cancelled. A paid advance is recovered. The existing artist penalty applies |
| Artist **cancels after the balance is charged** ($1,100 paid) | **$1,081.24 credit** ($1,100 less $18.76 card fees) | As above |
| Artist **does not attend** | As above | As above |

Where a paid advance must be recovered, the transfer is reversed. If the artist's account balance is insufficient, the amount is recorded as a debit and deducted from future payouts. The existing penalty amounts and 48-hour account restriction are unchanged.

## A7. Other scenarios

| Scenario | Treatment |
|:---|:---|
| **Administrator override** (for example, a serious emergency) | An administrator may issue a full credit or a card refund. Every override requires a written reason and is logged with the administrator's name. |
| **Chargeback** (customer disputes the payment with their bank) | The recorded acknowledgement (A4) is our evidence. If the dispute is lost, the advance is recovered from the artist's future payouts. |
| **Rescheduling** | The existing reschedule process applies. The 50% balance charge moves to 24 hours before the new date. The day-7 advance release does **not** move. |
| **Booking within 7 days of payment** | The advance is released on day 7, or together with the final payout if that occurs first. The artist is never paid twice. |
| **Change of scope or price after acceptance** | The price cannot change. The artist issues a **new quote**. |

## A8. GST

Quote bookings use the **same GST rules as standard bookings**. No new rules are introduced.

| Item | Rule | Example |
|:---|:---|---:|
| **GST on the service** | 10%, applied **only if the artist is registered for GST** | $1,000 × 10% = **$100** |
| **Customer total** | Price plus GST, less any promotion or platform credit applied | **$1,100** |
| **Platform commission** | 20% of the **service price only**. Travel and parking are passed through to the artist at cost | **$200** |
| **GST on commission** | 10% of the commission. Always charged by the platform | **$20** |
| **Platform earnings** | Commission plus GST on commission | **$220** |

Specific to quote bookings:

- GST is calculated **once**, on the accepted quote price. The 20% / 30% / 50% split is a payment schedule only, so each instalment includes its proportionate share of GST (the $330 advance includes $30 GST).
- Artists enter their quote price **excluding GST**. The platform adds GST and presents the customer with the total. This avoids errors, particularly for artists who are not registered for GST.
- The 20% and 30% are calculated on the amount the customer actually pays by card, after any promotion or platform credit.

## A9. Card processing fees

The payment processor (Stripe) charges **1.65% + $0.30** on each card payment. A quote booking involves two card payments (the initial 50% and the final 50%), so two fees apply.

Currently, the platform bears the fee on the 20% deposit and the artist bears the fee on the 80% balance. We propose the same principle: **the fee follows the money.**

| Component | Belongs to | Card fee paid by | Example |
|:---|:---|:---|---:|
| 20% deposit | Platform | **Platform** | $3.75 |
| 30% advance | Artist | **Artist** (deducted when the advance is released) | $5.63 |
| 50% balance | Artist | **Artist** (as currently) | $9.38 |

The initial $550 payment incurs a single fee of $9.38, apportioned between the deposit (20/50) and the advance (30/50).

**Full financial summary for the example booking:**

| Party | Amount | Calculation |
|:---|---:|:---|
| Customer pays | **$1,100.00** | $220 + $330 + $550 |
| Artist receives (total) | **$864.99** | $1,100 − $220 platform earnings − $5.63 − $9.38 card fees |
| of which released on day 7 | $324.37 | $330 advance − $5.63 card fee |
| of which paid after completion | $540.62 | $864.99 − $324.37 |
| Platform retains | **$216.25** | $220 earnings − $3.75 card fee |
| Total card fees | $18.76 | $3.75 + $5.63 + $9.38 |

Reconciliation: $864.99 + $216.25 + $18.76 = **$1,100.00**.

**How funds are handled:** customer payments are first received by the platform and artists are paid afterwards. This is the same mechanism already used for artist payouts. It allows us to hold the advance for 7 days and still refund the customer if the artist cancels during that period.

## A10. Invoicing and receipts

Each booking has **one customer invoice**, updated at each stage. It is not split into three separate invoices.

| Trigger | Document | Recipient | Content |
|:---|:---|:---|:---|
| Artist sends the quote | *(Optional)* Quote PDF. **Not** a tax invoice | Customer | Price, GST, payment schedule, expiry date |
| Customer accepts and pays 50% | **Tax invoice** and payment receipt | Customer | Full price, GST, total $1,100, **paid $550**, **balance $550 due on [date]**, and a note that the 30% advance is non-refundable |
| Day 7: advance released | Notification and email (no tax document) | Artist | "$324.37 advance released" |
| 24 hours before: balance charged | Updated **receipt** (fully paid) | Customer | Running total and balance payment |
| Service completed and signed off | **Artist tax invoice (RCTI)** | Artist | Service, GST, commission, card fees, **net payout $864.99**, less **advance already received $324.37**, **final payout $540.62** |
| Cancellation or refund | **Credit note** | Customer (and artist where affected) | Only the amount **credited back**, with its GST. The advance retained by the artist is shown as "retained (non-refundable)" |

Further points:

- The advance is **not a separate sale**. It is a part payment of the same invoice and appears as "amount paid".
- On a customer cancellation, the credit note covers only the amount credited back. The advance remains on the invoice as paid.
- On an artist cancellation, the invoice is cancelled in full and the recovery of the advance is recorded.
- All document amounts are taken from our payment records, so they always match what was actually charged.
- Documents are emailed automatically and available for download in the app.

---

# Part B: Decisions Required

Please mark **Agree** to accept our recommendation, or provide an alternative.

## Already agreed

- ✅ **Customer cancellation:** the 30% advance is non-refundable. Only the 20% deposit is refundable, under the existing rules.

---

## 1. Refunds and cancellations

### Q1. Late cancellation (less than 24 hours): how should the advance be treated?
Under the existing late-cancellation rule, the artist receives half of their net payout and the customer receives the other half as credit. Our recommendation counts the advance the artist has already received toward the artist's half (see A5: customer credit $432.50, artist $432.49).

- **Recommendation:** count the advance toward the artist's half. This keeps the rule consistent with the current platform and is simple to explain.
- **Alternative:** charge the advance in addition, so the artist receives more and the customer receives less credit.

☐ Agree   ☐ Alternative: ____________________

### Q2. Artist cancellation: should the customer receive the full 30% back?
The advance is non-refundable only when the customer cancels.

- **Recommendation:** yes. Return all amounts paid, including the 30%, and recover the advance from the artist.

☐ Agree   ☐ Alternative: ____________________

### Q3. Artist cancellation: who bears the card processing fee?
Currently, when an artist cancels, the customer's credit is reduced by the card fee, even though the artist is at fault. On a $1,100 booking this is $18.76.

- **Recommendation:** the **platform absorbs the fee** on artist-fault cancellations, so the customer receives 100% of what they paid. This is fairer to customers and protects the platform's reputation.

☐ Platform bears the fee (recommended)   ☐ Customer bears the fee (current rule)   ☐ Artist bears the fee

### Q4. Platform Credit validity period
The system currently issues credit valid for **12 months**. The legal terms require a minimum of **36 months**. This discrepancy affects all bookings, not only quote bookings.

- **Recommendation:** 36 months, to align with the legal terms. Please confirm with your lawyer.

☐ 36 months   ☐ 12 months   ☐ Other: ________

### Q5. Refund method
Refunds are currently issued as Platform Credit only. A card refund would be available only with administrator approval (for example, following a chargeback or as a goodwill gesture).

- **Recommendation:** retain Platform Credit as the standard, with card refunds as an administrator-approved exception.

☐ Agree   ☐ Alternative: ____________________

---

## 2. Payments

### Q6. When should the advance be released to the artist?
You have indicated 7 days. We need to confirm the starting point.

- **Option 1 (recommended):** 7 days **after the customer pays**. Simple and predictable.
- **Option 2:** 7 days **before the booking date**. The artist waits longer, but the customer has more time to reconsider.

☐ 7 days after payment   ☐ 7 days before the booking   ☐ Other: ________

### Q7. Card fee allocation
We propose that "the fee follows the money": the platform bears the fee on the 20% deposit, and the artist bears the fees on the 30% advance and the 50% balance (see A9).

☐ Agree   ☐ Alternative: ____________________

### Q8. Use of Platform Credit toward the 50% payment
A customer with existing credit could apply it to the quote payment. The 20% / 30% / 50% split would then be calculated on the remaining amount payable by card.

- **Recommendation:** permit this, consistent with standard bookings.

☐ Agree   ☐ Card payment only

### Q9. Artists without an active payout account
The advance is released to the artist's connected payout account. If the account is not set up or becomes restricted, the advance cannot be released.

- **Recommendation:** an artist **cannot send a quote** until their payout account is active. If a release fails later, the system retries daily, notifies the artist and alerts an administrator. The funds remain safely held by the platform.

☐ Agree   ☐ Alternative: ____________________

---

## 3. GST and accounting

### Q10. Quote price: including or excluding GST?
- **Recommendation:** artists enter the price **excluding GST**. The platform adds GST automatically. This works for both GST-registered and non-registered artists.

☐ Excluding GST (recommended)   ☐ Including GST

### Q11. Items requiring confirmation from your accountant
The following are accounting matters that must be confirmed **before launch**:

1. **Timing of GST on the advance**, which is paid before the service is delivered.
2. **GST on amounts retained** (the non-refundable advance and late-cancellation amounts): whether they remain taxable, so that GST is not reversed.
3. **Artist tax invoice (RCTI) wording** where part of the artist's payout is paid early and the remainder later.

☐ Accountant to confirm by: ________

---

## 4. Quote rules

### Q12. Quote validity
- **Recommendation:** artists have **72 hours** to respond to a request, and customers have **7 days** to accept a price. Quotes then expire automatically, with no charge.

☐ Agree   ☐ Alternative: artist ______ customer ______

### Q13. Minimum value and minimum notice
- **Minimum value:** quotes are intended for larger or custom jobs. Without a minimum, customers may use quotes for small jobs and bypass standard booking. Suggested minimum: **$________**.
- **Minimum notice:** the final 50% is charged 24 hours before the booking, so the booking must be more than 24 hours after acceptance. We recommend a minimum of **7 days**, so the advance release and balance charge do not conflict.

☐ Minimum value: $________   ☐ No minimum
☐ Minimum notice: ________ days

### Q14. Multiple artists for the same job
- **Recommendation:** allow a customer to request quotes from several artists. Each artist sees only their own request. Each accepted quote is a separate booking.

☐ Agree   ☐ One artist at a time

### Q15. Customer acknowledgement wording
This is the exact statement the customer confirms. It is important in the event of a dispute and, under Australian Consumer Law, must be clear and prominent. We recommend legal review.

> I understand and agree that the 30% advance is non-refundable and will be released to the artist in advance.

☐ Approved as written   ☐ Amendments: ____________________

---

# Part C: Summary for Sign-off

| # | Topic | Our recommendation | Your decision |
|:---|:---|:---|:---|
| Agreed | Customer cancellation | 30% never refunded. 20% under existing rules | ✅ |
| Q1 | Late cancellation: advance counts toward the artist's half | Yes | |
| Q2 | Artist cancels: customer receives the 30% back | Yes | |
| Q3 | Card fee on artist cancellation | Platform bears it | |
| Q4 | Platform Credit validity | 36 months | |
| Q5 | Refund method | Credit; card by administrator approval | |
| Q6 | Advance release | 7 days after payment | |
| Q7 | Card fee allocation | Fee follows the money | |
| Q8 | Platform Credit toward the 50% | Permitted | |
| Q9 | Active payout account required to quote | Yes | |
| Q10 | Quote price | Excluding GST | |
| Q11 | Accountant confirmation (GST on advance, retained amounts, RCTI) | Required before launch | |
| Q12 | Quote validity | 72 hours / 7 days | |
| Q13 | Minimum value and notice | $____ / 7 days | |
| Q14 | Multiple artists per job | Permitted | |
| Q15 | Customer acknowledgement wording | Approve, subject to legal review | |

## Next steps

1. You review this document and provide your decisions in Part B or Part C.
2. We update the specification to reflect your decisions.
3. Development begins, followed by full testing in Stripe test mode. This will cover declined cards, cancellation before and after day 7, a failed advance release, and an artist cancellation after the advance has been released.

Please let me know if you would like to discuss any of these points.

Kind regards,
Mostafizur Rahaman
