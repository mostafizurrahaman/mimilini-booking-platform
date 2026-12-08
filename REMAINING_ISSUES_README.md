# Remaining Issues & Action Plan (ELI5 Guide)

This document breaks down the remaining items, what is already done, what is optional, and what requires backend/dashboard/app changes—explained in simple, everyday terms (**ELI5**) alongside the technical **Solution**.

---

## Quick Status Overview

| Item | Topic | Status | Scope |
| :--- | :--- | :--- | :--- |
| **Item 3** | `< 24h` Client Cancellation Penalty & Policy | ✅ **Already Implemented** | Backend & Customer App |
| **Item 9** | "Remember Me" Toggle on Login | 🟡 **Optional / Decision Needed** | App-only (`LoginScreen.tsx`) |
| **Item 4** | Booking, Reminder & Summary Emails | 🔴 **Pending (Backend Needed)** | Backend (`notifications@stunneralert.com.au`) |
| **Item 5** | Mandatory Insurance (Certificate of Currency) | 🔴 **Pending (Full Stack)** | Backend + App + Admin Dashboard |
| **Item 6** | Editable Professional Title / Bio Label | 🔴 **Pending (Backend + Dashboard)** | Backend (`artist-profile.services.ts`) + Dashboard |
| **Item 10** | Same Email for Customer & Professional | 🔴 **Pending (Backend Auth)** | Backend User Schema & Auth |
| **Item 11** | `rating` & `reviewsCount` in `getMe` | 🟡 **Workaround in App / Backend Polish** | Backend `getMe` endpoint |

---

## 1. Already Implemented (No Action Needed)

### Item 3: `< 24h` Client Cancellation Penalty & Policy Display
* **Issue:** Clients cancelling a booking less than 24 hours before the appointment need to be charged a penalty, and the cancellation policy must be clearly shown to them.
* **Simplified Version (ELI5):** Imagine booking a haircut and cancelling 1 hour before—the stylist loses that time slot. The app already warns the customer about the late-cancellation rule beforehand and automatically handles the penalty fee if they cancel within 24 hours.
* **Solution:** **None required.** This is already built and working in both the **Backend** and the **Customer App**.

---

## 2. Optional / Decision Needed (App-Only)

### Item 9: "Remember Me" Toggle on Login (`LoginScreen.tsx`)
* **Issue:** In `LoginScreen.tsx`, the **Remember Me** checkbox/toggle is currently just visual UI—the app always saves the user's login session/token regardless of whether it is checked or unchecked.
* **Simplified Version (ELI5):** Think of it like a "Keep me signed in" button on a door lock that looks clickable, but the door actually stays unlocked for you every time you come back anyway.
* **Solution:**
  1. **Confirm with Client** whether they want:
     * **Option A (Email Remember):** Save/pre-fill the user's email when checked, clear saved email when unchecked.
     * **Option B (Session Control):** Keep the user logged in across app restarts only when checked; if unchecked, clear the token on app restart (or store it only in memory) so they must log in again.
  2. Update `LoginScreen.tsx` and the auth storage logic to match the chosen behavior.

---

## 3. Pending Items (Backend / Full-Stack Changes Required)

### Item 4: Automated Booking, Reminder & Summary Emails
* **Issue:** Users and professionals are not yet receiving automated emails for booking confirmations, upcoming booking reminders, and professional summaries/invoices from `notifications@stunneralert.com.au`.
* **Simplified Version (ELI5):** Right now, when you book an appointment, it's like writing it on a notepad without sending a receipt or a calendar reminder. We need the system to automatically mail out:
  1. A **Confirmation receipt** when a booking is made.
  2. A **"Hey, don't forget!" reminder** before the appointment.
  3. A **Summary / Invoice** to the professional.
* **Solution:**
  1. Configure the backend email service (SMTP/provider) to send from `notifications@stunneralert.com.au`.
  2. Hook **Booking Confirmation** email into the booking creation/confirmation flow.
  3. Add a scheduled job / cron task on the backend to send **Upcoming Booking Reminders** (e.g., 24h or X hours before start time).
  4. Generate and send **Professional Summary / Invoice** emails (on booking completion or scheduled payout/summary cycle).

---

### Item 5: Mandatory Certificate of Currency (Public Liability Insurance)
* **Issue:** Professionals can currently create an account without uploading a mandatory **Certificate of Currency** (public liability insurance), and there is no validation or admin verification flow for it.
* **Simplified Version (ELI5):** Before a driver can drive for Uber, they must upload their car insurance paper and wait for someone to check it. Right now, beauty professionals can sign up without showing their insurance paper. We need to require that paper at sign-up and let admins check it.
* **Solution:**
  1. **Backend:** Update the Professional/Artist schema to store the Certificate of Currency file URL, expiry/metadata, and verification status, and enforce it as **required** in the registration API.
  2. **App (Registration):** Add a mandatory document/file upload field for the Certificate of Currency during Professional sign-up, blocking submission until uploaded.
  3. **Admin Dashboard:** Display the uploaded Certificate of Currency in the professional verification view so admins can review, approve, or reject it.

---

### Item 6: Hardcoded `'Professional Beauty Specialist'` Title (`artist-profile.services.ts`)
* **Issue:** In `artist-profile.services.ts`, the title/label `'Professional Beauty Specialist'` is hardcoded in the backend, meaning it cannot be customized or managed dynamically.
* **Simplified Version (ELI5):** Imagine every name tag in a shop is permanently printed with *"Professional Beauty Specialist"*, even if someone wants it to say *"Senior Hair Stylist"* or *"Makeup Artist"*. We need to replace that permanent ink with an erasable board that an admin can edit.
* **Solution:**
  1. **Backend:** Replace the hardcoded `'Professional Beauty Specialist'` string in `artist-profile.services.ts` with a configurable field (e.g., stored in database/settings or on the artist profile).
  2. **Backend API:** Add/update an Admin endpoint to read and update this title/value.
  3. **Admin Dashboard:** Add a UI input/form field in the Admin Dashboard so admins can edit and save it without touching code.

---

### Item 10: Same Email for Both Customer & Professional Accounts
* **Issue:** Currently, the backend enforces a global unique index on `email` in the `User` model. This prevents someone from using the same email address to have both a **Customer** account and a **Professional** account.
* **Simplified Version (ELI5):** Imagine a gym where if you register as a *Trainer* using `alex@gmail.com`, the system won't let you also sign up as a *Member* with `alex@gmail.com`—forcing you to invent a second email address. We want one email to work for both hats!
* **Solution:**
  1. **Backend Schema:** Change the `User` email unique index from `{ email: 1 }` to a **compound unique index** like `{ email: 1, role: 1 }` (or support a `roles: []` multi-role array on a single `User` document).
  2. **Backend Auth:** Update login, registration, forgot-password, and token generation flows so the backend knows *which role* the user is signing into (e.g., passing `role` or `appType` during login/signup) and keeps Customer vs. Professional sessions cleanly separated.

---

### Item 11 (Follow-Up Note): `rating` & `reviewsCount` in `getMe`
* **Issue:** The `getMe` endpoint does not currently return `rating` and `reviewsCount`. A temporary workaround has been added in the App.
* **Simplified Version (ELI5):** When the app asks the server *"Who am I?"* (`getMe`), the server sends back name and photo, but forgets to include the user's star rating and review count—so the app has to take a detour to fetch them separately.
* **Solution:** Update the backend `getMe` endpoint to include `rating` and `reviewsCount` directly in the response payload so the app can remove the workaround and get everything in one trip.
