# Quotation Booking: App Developer er API Guide

## 0. Shuru te ja janben

- Shob API er age `/api/v1` hobe.
- Login lagbe: header `Authorization: Bearer <accessToken>`
- Response: `{ success, message, data }`. List hole `meta` o ashe. Error hole `message` user ke dekhan.
- Date `YYYY-MM-DD`, time `HH:mm`. **Service jekhane hobe shei jaygar time**. UTC te convert korben na. Dekhate `bookingDateLocal`, `startTime`, `timezone` use korun ([change list](App-and-Dashboard-Changes.md)).
- Quote er `id` ar booking er `id` **eki**. Tai accept er por `/bookings/:id` API gulo oi id diye cholbe.

## 1. Puro flow ek nojore

1. Customer card ar address add kore.
2. Customer quote chay (taka kate na).
3. Artist dam pathay.
4. Customer accept kore → 20% kate (7 diner moddhe hole 100%).
5. Booking er 7 din age baki 80% nije nijei kate.
6. Artist kaj shesh kore **Complete** dey.
7. Customer **Sign** kore → artist baki taka pay.

---

## 2. Age ja lagbe (card, address, Stripe connect)

| API | Ke | Kothay | Ki jonno |
| --- | --- | --- | --- |
| `POST /payment-methods/setup-intent` | Customer | Add card screen | `data.clientSecret` diye Stripe SDK te card save |
| `POST /payment-methods/add` | Customer | Card save howar por | `{ paymentMethodId, isDefault }` |
| `GET /payment-methods/all` | Customer | Accept screen, wallet/card list | Saved card dekhano |
| `GET /payment-methods/:id` | Customer | Card details | Ekta card |
| `PATCH /payment-methods/:id/mark-as-default` | Customer | Card list | Default card bodlano |
| `DELETE /payment-methods/:id` | Customer | Card list | Card muche fela |
| `GET /addresses` | Customer | Request form | Address select |
| `POST /addresses` | Customer | Notun address | `{ type, address, latitude, longitude, city, state, postalCode, country, apartmentOrUnit?, isDefault? }` |
| `GET /addresses/:id` | Customer | Edit screen | Ekta address |
| `PATCH /addresses/:id` | Customer | Edit screen | Address update |
| `PATCH /addresses/:id/default` | Customer | Address list | Default kora |
| `DELETE /addresses/:id` | Customer | Address list | Muche fela |
| `POST /accounts/connect` | Artist | Payout setup | Stripe account connect. Na korle dam pathate parbe na |
| `GET /accounts` | Artist | Payout screen | Connect status |
| `GET /accounts/refresh` | System | Stripe er link expire hole | Stripe nije call kore, app e lagbe na |

---

## 3. Quote API

### 3.1 `GET /quotes/slot-check` (Customer, Artist)
**Kothay:** request form e date/time select korar por.
**Query:** `artist`, `bookingDate`, `startTime`, `endTime`, `quoteId?`; home visit hole `visitType`, `address`
**Ferot:** `{ available, reason }`. `available=false` hole `reason` dekhan, submit button off.

### 3.2 `POST /quotes/preview` (Customer)
**Kothay:** request form e address dewar por.
**Ki jonno:** address artist er travel radius er moddhe kina. Travel fee shobsomoy 0.
**Body:** `{ artist, visitType, address?, quotedAmount? }`
`visitType = home_visit` hole `address` lagbei.

### 3.3 `POST /quotes` (Customer)
**Kothay:** "Request Quote" button.
**Body:**
```json
{
  "artist": "artistUserId",
  "bookingDate": "2027-02-10",
  "startTime": "10:00",
  "endTime": "13:00",
  "visitType": "home_visit",
  "address": "addressId",
  "guestCount": 3,
  "eventType": "Wedding",
  "requirements": "Bridal makeup",
  "budgetMin": 1500,
  "budgetMax": 2000
}
```
Lagbei: `artist, bookingDate, startTime, endTime, visitType, guestCount, requirements`. Event onto 2 din pore hote hobe.

**App er niyom: budget $1000 er beshi hote hobe.**
- `budgetMin` ar `budgetMax` form e lagbei (required) rakhun.
- Duitai 1000 er **beshi** hote hobe (1000 dile hobe na).
- `budgetMax`, `budgetMin` er cheye kom hobe na.
- Na mile submit button off rakhun, ar lekha dekhan: "Budget must be more than $1000".
**Ferot:** `{ booking, schedule, preview }`

### 3.4 `GET /quotes` (Customer, Artist, Admin)
**Kothay:** "My Quotes" list (customer), "Quote Requests" list (artist).
**Query:** `status?` (`requested | quoted | accepted | expired | closed`), `page?`, `limit?`

### 3.5 `GET /quotes/:id` (Customer, Artist, Admin)
**Kothay:** quote details screen, notification theke khulle.
**Ferot:** `{ booking, breakdown, preview, schedule, consent }`
- `preview.paymentSchedule`: kokhon koto katbe
- `consent.text`: checkbox er pashe dekhan
- `schedule.artistMustReplyBy`, `customerMustAcceptBy`, `balanceChargeAt`, `eventStartsAt`

### 3.6 `PATCH /quotes/:id/price` (Artist)
**Kothay:** quote details e "Send Price" / "Edit Price". Dam pathale slot atke; request e atke na.
**Body:** `{ "quotedAmount": 1000, "note": "...", "validUntil": "2027-01-20T10:00:00+11:00" }`
- `quotedAmount`: GST chara, travel fee chara.
- `validUntil` na dile 7 din.
- Accept howar age porjonto dam bodlano jay.

### 3.7 `POST /quotes/:id/accept` (Customer)
**Kothay:** quote details e "Accept & Pay".
**Body:** `{ "advanceConsent": true, "paymentMethodId": "..." }`
- `paymentMethodId` na dile default card.
- Checkbox tick na korle button off.
- Button e loading dekhan, double tap bondho rakhun.
- Card fail ba extra verification (3D Secure) lagle error ashe → onno card nite bolun.
- "Price changed" error hole screen refresh.

### 3.8 `POST /quotes/:id/close` (Customer, Artist)
**Kothay:** accept er **age**. Customer: "Withdraw". Artist: "Decline".
**Body:** `{ "reason": "..." }`. Taka kate na.

---

## 4. Booking API (accept er por)

### 4.1 List ar details

| API | Ke | Kothay | Ki jonno |
| --- | --- | --- | --- |
| `GET /bookings/my-bookings` | Sobai | My Bookings | Query: `tab?` (`all, upcoming, pending, new_requests, completed, cancelled, accepted`), `status?`, `page?`, `limit?` |
| `GET /bookings/:id` | Sobai | Booking details | Shob data, cancel warning text, PDF link |
| `GET /bookings/:id/timeline` | Sobai | Details er timeline | Ki kokhon hoyeche |
| `GET /bookings/artist-inbox-summary` | Artist | Artist home | Inbox er count |

### 4.2 Cancel

| API | Ke | Body |
| --- | --- | --- |
| `POST /bookings/:id/cancel` | Customer, Artist | `{ reason }` |
| `POST /bookings/:id/customer-cancel` | Customer | `{ reason }` |
| `POST /bookings/:id/artist-cancel` | Artist | `{ reason }` |

Je kono **ekta** use korlei hobe. Shohoj: `/cancel`.

Cancel er age popup e `GET /bookings/:id` er ei text dekhan:
- Customer: `displayTextForCustomerBeforeCancelling`
- Artist: `displayTextForProfessionalBeforeCancelling`

### 4.3 Balance (80%) fail hole

`POST /bookings/:id/pay-balance` (Customer). Body: `{ paymentMethodId? }`
**Kothay:** `balancePayment.status = "failed"` hole "Pay Now" button. 2 ghonta somoy, `balancePayment.rectificationDeadline` diye countdown dekhan.

### 4.4 Reschedule

| API | Ke | Body |
| --- | --- | --- |
| `POST /bookings/:id/reschedule-request` | Customer, Artist | `{ newDate, newStartTime, reason, message? }` |
| `POST /bookings/:id/reschedule-respond` | Onno pokkho | `{ action: "accept" \| "decline", declineReason? }` |

- Appointment shuru hoye gele reschedule hobe na.
- Customer 2 ghontar kom baki thakle request korte parbe na.
- `rescheduleRequest.status = "pending"` hole onno pokkho ke Accept/Decline button dekhan.

### 4.5 Kaj shesh ar sign

**`POST /bookings/:id/complete`** (Artist)
- **Kothay:** appointment shuru howar por "Complete" button.
- **Type:** `multipart/form-data`
- **Field:** `proofPhotos` (max 6 ta, 10MB kore), `servicesPerformed?`, `productsUsed?`, `totalWorkingTime?`, `specialNotes?`, `customerSignature?`
- Pura taka kata na thakle hobe na.

**`POST /bookings/:id/sign`** (Customer)
- **Kothay:** complete howar por signature screen.
- **Body:** `{ "customerSignature": "..." }`
- Sign korle artist baki taka pay.

### 4.6 No-show

| API | Ke | Kothay | Body |
| --- | --- | --- | --- |
| `POST /bookings/:id/report-artist-no-show` | Customer | Start er 15 minute por "Artist ashe nai" | `{ reason? }` |
| `POST /bookings/:id/report-no-show` | Artist | "Customer ashe nai" | `{ reason?, isSafetyConcern? }` |

Report er por status `no_show_pending`. "Admin review korche" dekhan.

### 4.7 PDF / Invoice

| API | Ke | Ki |
| --- | --- | --- |
| `GET /bookings/:id/invoice` | Sobai | Customer tax invoice |
| `GET /bookings/:id/receipt` | Customer, Admin | 80% balance receipt |
| `GET /bookings/:id/artist-invoice` | Artist, Admin | Artist invoice (RCTI) |

Response er `finalDisplayedPdfUrl` thakle seta khulun. Cancel er por:
- Customer credit note: booking er `creditNotePdfUrl`
- Artist adjustment note: booking er `artistCustomPdf`

---

## 5. Wallet ar transaction

| API | Ke | Kothay | Ki jonno |
| --- | --- | --- | --- |
| `GET /wallets/my-wallet` | Sobai | Wallet screen | Balance (refund ekhane ashe) |
| `GET /wallets/ledger` | Sobai | Wallet history | Kon taka kokhon elo, gelo |
| `GET /transactions/my-transactions` | Sobai | Payment history | Role onujayi list |
| `GET /transactions/customer` | Customer | Customer payment history | Charge, refund |
| `GET /transactions/artist` | Artist | Earnings screen | Payout, advance, ferot |

## 6. Penalty (artist cancel korle)

| API | Ki jonno |
| --- | --- |
| `GET /penalties/my-penalties` | Jorimana r list |
| `POST /penalties/:id/pay` | Jorimana dewar Stripe page er link |
| `POST /penalties/:id/checkout-session` | Eki kaj, je kono ekta use korun |

- Artist suspend holeo penalty ar chat screen kholা rakhte hobe.
- Stripe page theke `/payment/success` ba `/payment/cancel` e gele WebView bondho korun.

## 7. Artist er schedule (quote er time check er jonno)

| API | Ke | Ki jonno |
| --- | --- | --- |
| `GET /schedules/slots/:artistId` | Sobai | Ek diner khali time (home visit hole `?addressId=`) |
| `GET /schedules/calendar/:artistId` | Sobai | Masher khali din |
| `GET /schedules/my-calendar` | Artist | Nijer calendar |
| `GET /schedules`, `POST /schedules`, `PATCH /schedules` | Artist | Working hour dekha, banano, bodlano |
| `GET /schedules/all`, `DELETE /schedules/:id` | Ager moto | Notun kaj nei |
| `GET /blocked-dates`, `POST /blocked-dates`, `PATCH /blocked-dates/:id`, `DELETE /blocked-dates/:id` | Artist | Bondho din |
| `GET /blocked-dates/all`, `GET /blocked-dates/:id` | Sobai | Bondho din dekha |

## 8. Notification

| API | Ki jonno |
| --- | --- |
| `POST /notifications/fcm-token` | Login er por: `{ fcmToken, deviceType?, deviceName? }` |
| `DELETE /notifications/fcm-token` | Logout er age |
| `GET /notifications` | List |
| `GET /notifications/unread-count` | Badge |
| `PATCH /notifications/:id/read` | Ekta read |
| `PATCH /notifications/mark-all-read` | Sob read |
| `DELETE /notifications/:id` | Ekta delete |
| `DELETE /notifications/clear-all` | Sob delete |
| `GET /notifications/settings`, `PATCH /notifications/settings` | On/off setting |

Click korle `actionUrl` dhore khulun: `/quotes/:id` → quote details, `/bookings/:id` → booking details.

## 9. Real-time update (Socket.IO)

- Server URL e connect korun, access token diye.
- Screen e dhukle: emit `booking:join` `{ bookingId }`. Ber hole: `booking:leave`.
- Shunben: `booking:status_update` → `{ bookingId, bookingNumber, status, initialPaymentStatus, balancePaymentStatus, updatedAt }`
- Event ele `GET /quotes/:id` ba `GET /bookings/:id` abar call korun.

## 10. Kon status e kon button

| Obostha | Customer | Artist |
| --- | --- | --- |
| `quote.status = requested` | Withdraw | Send Price, Decline |
| `quote.status = quoted` | Accept & Pay, Withdraw | Edit Price, Decline |
| `confirmed` / `rescheduled` | Cancel, Reschedule | Cancel, Reschedule |
| Start er 15 minute por | Artist ashe nai | Complete, Customer ashe nai |
| `completed`, sign hoy nai | Sign | Opekkha |
| `expired`, `closed`, `cancelled` | Shudhu dekha | Shudhu dekha |

Quote chena: `booking.source === "quote"`. Quote e `PATCH /bookings/:id/accept` **call korben na** (error dibe).

## 11. Admin panel

| API | Ki jonno |
| --- | --- |
| `POST /bookings/:id/verify-artist-no-show` | `{ isApproved, adminNotes? }` |
| `POST /bookings/:id/verify-no-show` | Customer no-show approve/reject, same body |
| `GET /bookings/admin/all` | Sob booking |
| `GET /bookings/admin/recent` | Shesh booking gulo |
| `GET /bookings/admin/:id` | Details |
| `GET /bookings/admin/:id/timeline` | Timeline |
| `PATCH /bookings/admin/:id/notes` | `{ adminNotes }` |
| `GET /penalties`, `POST /penalties/:id/waive` | Jorimana list ar maf |
| `GET /notifications/admin/all`, `POST /notifications/admin/broadcast` | Notification |

Quote booking e admin er **cancel button lukiye rakhun**.

## 12. Ei gulo quote e lagbe na (shudhu normal booking)

`POST /bookings`, `POST /bookings/preview`, `POST /bookings/preview/public`, `POST /bookings/:id/confirm-payment`, `PATCH /bookings/:id/accept`, `PATCH /bookings/:id/decline`

---

*Chat, review, profile, login er API quote er jonno bodlay nai, tai ekhane nei.*
