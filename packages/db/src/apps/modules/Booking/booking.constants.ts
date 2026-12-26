export const VISIT_TYPE = {
  HOME_VISIT: 'home_visit',
  SALON_VISIT: 'salon_visit',
} as const

export type TVisitType = (typeof VISIT_TYPE)[keyof typeof VISIT_TYPE]
export const VISIT_TYPE_VALUES = Object.values(VISIT_TYPE)

export const BOOKING_STATUS = {
  REQUESTED: 'requested',
  ACCEPTED: 'accepted',
  CONFIRMED: 'confirmed',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  DECLINED: 'declined',
  RESCHEDULED: 'rescheduled',
  NO_SHOW: 'no_show',
  NO_SHOW_PENDING: 'no_show_pending',
} as const

export type TBookingStatus = (typeof BOOKING_STATUS)[keyof typeof BOOKING_STATUS]
export const BOOKING_STATUS_VALUES = Object.values(BOOKING_STATUS)

export const PAYMENT_STAGE_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  CAPTURED: 'captured',
  FAILED: 'failed',
  REFUNDED: 'refunded',
} as const

export type TPaymentStageStatus =
  (typeof PAYMENT_STAGE_STATUS)[keyof typeof PAYMENT_STAGE_STATUS]
export const PAYMENT_STAGE_STATUS_VALUES = Object.values(PAYMENT_STAGE_STATUS)

// ==================== QUOTE BOOKINGS ====================
// A quote is a normal Booking with source = 'quote' (see docs/Quote-Booking-ELI5.md).
export const BOOKING_SOURCE = {
  QUOTE: 'quote',
} as const

export type TBookingSource = (typeof BOOKING_SOURCE)[keyof typeof BOOKING_SOURCE]

export const QUOTE_STATUS = {
  REQUESTED: 'requested', // customer asked, artist has not priced yet
  QUOTED: 'quoted', // artist sent a price, customer has not accepted yet
  ACCEPTED: 'accepted', // customer accepted + paid 50%
  EXPIRED: 'expired', // nobody acted in time
  CLOSED: 'closed', // declined by artist or withdrawn by customer
} as const

export type TQuoteStatus = (typeof QUOTE_STATUS)[keyof typeof QUOTE_STATUS]
export const QUOTE_STATUS_VALUES = Object.values(QUOTE_STATUS)
