import express, { Router } from 'express'
import { auth } from '@app/middlewares/auth'
import { validateRequest } from '@app/middlewares'
import { AuthRoles } from '@repo/db'
import { multerFactory } from 'packages/media-hub/src'
import { bookingControllers } from './booking.controllers'
import { bookingValidations } from './booking.validations'

const router: Router = express.Router()

router.post(
  '/preview/public',
  validateRequest(bookingValidations.publicCheckoutPreviewSchema),
  bookingControllers.publicCheckoutPreview
)

router.post(
  '/preview',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.checkoutPreviewSchema),
  bookingControllers.checkoutPreview
)

// 1000$
// artist -> Min: 50%
// we booking 50% -> 10%
// we notify second -> 10%:
// Group ->
// booking pending payment -> pay  - 50%
// booking option
router.post(
  '/',
  auth(AuthRoles.CUSTOMER),
  validateRequest(bookingValidations.createBookingSchema),
  bookingControllers.createBooking
)

router.get(
  '/artist-inbox-summary',
  auth(AuthRoles.ARTIST),
  bookingControllers.getArtistInboxSummary
)

router.get(
  '/my-bookings',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.getMyBookingsQuerySchema),
  bookingControllers.getMyBookings
)

// ==================== ADMIN BOOKING ROUTES ====================
router.get(
  '/admin/all',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.getAllBookingsAdminQuerySchema),
  bookingControllers.getAllBookingsAdmin
)

router.get(
  '/admin/recent',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.getRecentBookingsAdminQuerySchema),
  bookingControllers.getRecentBookingsAdmin
)

router.get(
  '/admin/:id',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingDetailsAdmin
)

router.get(
  '/admin/:id/timeline',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingTimelineAdmin
)

router.patch(
  '/admin/:id/notes',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.updateAdminBookingNotesSchema),
  bookingControllers.updateAdminBookingNotes
)

router.get(
  '/:id/timeline',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingTimeline
)

router.patch(
  '/:id/accept',
  auth(AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.acceptBooking
)

router.patch(
  '/:id/decline',
  auth(AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.declineBookingSchema),
  bookingControllers.declineBooking
)

router.post(
  '/:id/complete',
  auth(AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  multerFactory({ category: 'image', maxSizeInMB: 10 }).array('proofPhotos', 6),
  validateRequest(bookingValidations.completeBookingSchema),
  bookingControllers.completeBooking
)

router.post(
  '/:id/sign',
  auth(AuthRoles.CUSTOMER, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.customerSignSchema),
  bookingControllers.customerSign
)

router.post(
  '/:id/reschedule-request',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.rescheduleRequestSchema),
  bookingControllers.requestReschedule
)

router.post(
  '/:id/reschedule-respond',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.rescheduleResponseSchema),
  bookingControllers.respondReschedule
)

router.post(
  '/:id/cancel',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.cancelBookingSchema),
  bookingControllers.cancelBooking
)

router.post(
  '/:id/customer-cancel',
  auth(AuthRoles.CUSTOMER, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.cancelBookingSchema),
  bookingControllers.customerCancelBooking
)

router.post(
  '/:id/artist-cancel',
  auth(AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.cancelBookingSchema),
  bookingControllers.artistCancelBooking
)

router.post(
  '/:id/pay-balance',
  auth(AuthRoles.CUSTOMER),
  validateRequest(bookingValidations.payBalanceSchema),
  bookingControllers.payBalance
)

router.post(
  '/:id/confirm-payment',
  auth(AuthRoles.CUSTOMER),
  validateRequest(bookingValidations.confirmBookingPaymentSchema),
  bookingControllers.confirmBookingPayment
)

router.get(
  '/:id',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingById
)

router.get(
  '/:id/invoice',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingInvoice
)

router.get(
  '/:id/receipt',
  auth(AuthRoles.CUSTOMER, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getBookingReceipt
)

router.post(
  '/:id/report-no-show',
  auth(AuthRoles.ARTIST),
  validateRequest(bookingValidations.reportCustomerNoShowSchema),
  bookingControllers.reportCustomerNoShow
)

router.post(
  '/:id/verify-no-show',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.verifyCustomerNoShowSchema),
  bookingControllers.verifyCustomerNoShow
)

// Quote bookings: the professional did not turn up
router.post(
  '/:id/report-artist-no-show',
  auth(AuthRoles.CUSTOMER),
  validateRequest(bookingValidations.reportCustomerNoShowSchema),
  bookingControllers.reportArtistNoShow
)

router.post(
  '/:id/verify-artist-no-show',
  auth(AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(bookingValidations.verifyCustomerNoShowSchema),
  bookingControllers.verifyArtistNoShow
)

router.get(
  '/:id/artist-invoice',
  auth(AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  bookingControllers.getArtistInvoice
)

export const bookingRoutes = router
