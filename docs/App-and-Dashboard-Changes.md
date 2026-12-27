# App ar Dashboard er Kaj (26 ar 27 December er change)

Puro API list: [App-Developer-Quote-Booking-List.md](App-Developer-Quote-Booking-List.md). Ei file e shudhu **ki korte hobe**.

---

# Part 1: App (Customer ar Artist)

## A. Quotation booking (notun feature)

### Customer
- [ ] Request Quote form. Budget duitai required, **1000 er beshi**
- [ ] My Quotes list ar Quote details
- [ ] Accept & Pay (consent checkbox + card)
- [ ] Withdraw (accept er age), Cancel (accept er por)
- [ ] $800 kata fail hole "Pay Now" + 2 ghontar countdown
- [ ] "Artist ashe nai" button (start er 15 minute por)

### Artist
- [ ] Quote request list
- [ ] Send Price / Edit Price / Decline
- [ ] Quote e "Accept Booking" button lukano
- [ ] Price pathate giye "already booked" error ashle dekhano

### Dui app
- [ ] Payment schedule, cancel warning, invoice ar credit note button
- [ ] Notification click e `/quotes/:id` ar `/bookings/:id` khola
- [ ] Travel fee dekhaben na

## B. Timezone (normal ar quote **duitar** jonno)

Niyom: **service jekhane hobe, shei jaygar time.** Phone er time na.

- [ ] Appointment dekhate `bookingDateLocal`, `startTime`, `endTime`, `timezone` use korun
- [ ] `bookingDate` er raw value use korben **na**
- [ ] Timezone phone er theke alada hole sheshe shohorer nam: `10 Feb, 10:00 AM (Brisbane time)`
- [ ] Time picker er pashe lekha kon shohorer time (`POST /quotes/preview` er `timezone`)
- [ ] Pathanor somoy `YYYY-MM-DD` ar `HH:mm`, UTC te convert na
- [ ] `validUntil`, `respondBy`, `balanceChargeAt` phone er local time e dekhan

## C. API te notun parameter

| API | Ki pathate hobe |
| --- | --- |
| `GET /quotes/slot-check` | home visit hole `visitType=home_visit&address=<addressId>` |
| `GET /schedules/slots/:artistId` | home visit hole `addressId=<addressId>` |

## D. Slot er niyom bodleche

- Customer er **request** ekhon slot atkay **na**. Eki time e onekei request korte parbe.
- Artist **dam pathale** slot atke.
- Tai app e request er porei "Booked" lekha jabe na. "Waiting for price" lekhun.

## E. App e bhorsha korben na

- `booking.balancePayment.percentage` 50 ashe (ashole 80%). `preview.paymentSchedule` use korun.
- 100% pay er poreo `paymentSchedule` e 2 ta row ashe. Obostha dekhte `initialPayment.status` ar `balancePayment.status` dekhun.

---

# Part 2: Dashboard (Admin)

## A. Notun kaj
- [ ] "Artist ashe nai" report approve/reject: `POST /bookings/:id/verify-artist-no-show` body `{ isApproved, adminNotes? }`
- [ ] Quote booking e **Cancel button lukano** (admin cancel korle 403)
- [ ] `no_show_pending` booking "Disputed" filter e dekhano

## B. Booking list ar details
- [ ] Date/time e `bookingDateLocal`, `startTime`, `timezone` dekhano (list, recent, details tinta API tei ache)
- [ ] Quote request e service thake na, dam 0 thake. Khali service e jeno screen na bhange, "Custom Quote" lekhun
- [ ] Accept na howa quote o "Pending" count e dhora hoy

## C. Payment, penalty, report
- [ ] Transaction e notun type `ADVANCE_30`; advance ferot ar late cancel er row o ashbe
- [ ] Penalty te notun field `advanceRecoveryAmount` (artist theke ferot na pawa advance)
- [ ] Report er mash/din ekhon Sydney time e hisab hoy. Dashboard e kaj nei, shudhu number check korben

## D. Backend e ekta jinis baki ⚠️

Admin er booking API (`/bookings/admin/all`, `/admin/recent`, `/admin/:id`) ekhon `source`, `quote`, `advancePayment` pathay. `source = "quote"` hole quote booking.

---

## Notun fix (2026-12-27): app ar dashboard e ja dekhte hobe

### App
- **Sign** button dekhaben sudhu booking `completed` hole (age `confirmed` e o hoto, ekhon error).
- `in_progress` / `no_show_pending` booking e cancel button dekhaben na.
- Due date er age `pay-balance` fail hole booking er kichu hoy na. Error message ta dekhiye onno card chaiben.
- Unaccepted quote e reschedule button dekhaben na.
- Price deyar / accept er somoy artist er jorimana thakle 403 ashbe, message ta dekhaben.
- Quote early cancel e artist er advance ferot neya hoy, artist ke notification / adjustment note jay.

### Dashboard
- Booking list, recent, detail e notun field: `source`, `quote`, `advancePayment`. (Upore lekha "API pathay na" somossa ta ar nai.)
- Payment label e notun value: **"No Payment"**.
- Refund **Approve / Reject** sudhu cancelled / declined booking e, ar sudhu review hishebe lekha hoy. Button er lekha "Mark reviewed" dhoroner hole bhalo.
- Refund detail e `refundStatus` / `refundType` e **"No Refund"**, `paymentStatus` e **"Not Paid"** ashte pare.
- Finance e `minWithdrawal`, `maxWithdrawal` ekhon `null`. Screen e khali / "No limit" dekhan.
- Finance transaction er `type` ekhon alada alada naam (Booking Deposit, Balance Payment, Professional Payout...).

