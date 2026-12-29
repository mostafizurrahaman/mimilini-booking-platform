import { catchAsync, sendResponse } from '@repo/shared'
import httpStatus from 'http-status'
import { getUserFromRequest } from '@app/libs'
import { BOOKING_STATUS } from '@repo/db'
import { bookingServices } from './booking.services'
import { hideAdminNotes } from './booking.utils'
import { reportArtistNoShow, verifyArtistNoShow } from '../Quote/quote.cancellation'

const checkoutPreview = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.checkoutPreview(user, req.body)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Checkout financial breakdown preview calculated successfully!',
    data: result,
  })
})

const publicCheckoutPreview = catchAsync(async (req, res) => {
  const result = await bookingServices.publicCheckoutPreview(req.body)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Public checkout financial breakdown preview calculated successfully!',
    data: result,
  })
})

const createBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.createBooking(user, req.body)

  const isConfirmed = result.booking.status === BOOKING_STATUS.CONFIRMED

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: isConfirmed
      ? 'Booking created and initial 20% payment processed successfully!'
      : 'Booking request submitted successfully! Awaiting professional approval.',
    data: hideAdminNotes(result, user.role),
  })
})

const cancelBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.cancelBooking(
    user,
    req.params.id as string,
    req.body.reason
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const customerCancelBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.customerCancelBooking(
    user,
    req.params.id as string,
    req.body.reason
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const artistCancelBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.artistCancelBooking(
    user,
    req.params.id as string,
    req.body.reason
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const getMyBookings = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getMyBookings(user, req.query)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Bookings retrieved successfully!',
    data: hideAdminNotes(result.bookings, user.role),
    meta: result.meta,
  })
})

const getBookingById = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getBookingById(
    user,
    req.params.id as string
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking details retrieved successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const getBookingInvoice = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getBookingInvoice(
    user,
    req.params.id as string
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking tax invoice retrieved successfully!',
    data: result,
  })
})

const getBookingReceipt = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getBookingReceipt(
    user,
    req.params.id as string
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking 80% balance payment receipt retrieved successfully!',
    data: result,
  })
})

const getArtistInvoice = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getArtistInvoice(
    user,
    req.params.id as string
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Recipient Created Tax Invoice (RCTI) retrieved successfully!',
    data: result,
  })
})

const payBalance = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.payBalance(
    user,
    req.params.id as string,
    req.body.paymentMethodId
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const acceptBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.acceptBooking(user, req.params.id as string)

  const isConfirmed = result?.status === BOOKING_STATUS.CONFIRMED

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: isConfirmed
      ? 'Booking accepted and deposit charged successfully!'
      : 'Booking accepted, awaiting client payment.',
    data: hideAdminNotes(result, user.role),
  })
})

const confirmBookingPayment = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.confirmBookingPayment(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking confirmed and deposit paid successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const declineBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.declineBooking(
    user,
    req.params.id as string,
    req.body?.reason
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking declined successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const completeBooking = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const files = (req.files as Express.Multer.File[]) || []
  const result = await bookingServices.completeBooking(
    user,
    req.params.id as string,
    req.body,
    files
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking completed successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const customerSign = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.customerSign(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Client signature submitted successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const requestReschedule = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.requestReschedule(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Reschedule request submitted successfully!',
    data: hideAdminNotes(result, user.role),
  })
})

const respondReschedule = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.respondReschedule(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message:
      req.body.action === 'accept'
        ? 'Reschedule request accepted and booking updated!'
        : 'Reschedule request declined.',
    data: hideAdminNotes(result, user.role),
  })
})

const getArtistInboxSummary = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getArtistInboxSummary(user)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Inbox summary retrieved successfully!',
    data: result,
  })
})

const reportArtistNoShowHandler = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await reportArtistNoShow(user, req.params.id as string, req.body)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const verifyArtistNoShowHandler = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await verifyArtistNoShow(user, req.params.id as string, req.body)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const reportCustomerNoShow = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.reportCustomerNoShow(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const verifyCustomerNoShow = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.verifyCustomerNoShow(
    user,
    req.params.id as string,
    req.body
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: hideAdminNotes(result.booking, user.role),
  })
})

const getAllBookingsAdmin = catchAsync(async (req, res) => {
  const result = await bookingServices.getAllBookingsAdmin(req.query)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'All bookings retrieved successfully for admin!',
    data: {
      bookings: result.bookings,
      stats: result.stats,
    },
    meta: result.meta,
  })
})

const getRecentBookingsAdmin = catchAsync(async (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : 6
  const result = await bookingServices.getRecentBookingsAdmin(limit)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Recent bookings retrieved successfully for admin dashboard!',
    data: result,
  })
})

const getBookingDetailsAdmin = catchAsync(async (req, res) => {
  const result = await bookingServices.getBookingDetailsAdmin(req.params.id as string)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking details retrieved successfully for admin!',
    data: result,
  })
})

const getBookingTimeline = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getBookingTimeline(req.params.id as string, user)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking timeline retrieved successfully!',
    data: result,
  })
})

const getBookingTimelineAdmin = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await bookingServices.getBookingTimelineAdmin(req.params.id as string, user)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Booking timeline retrieved successfully!',
    data: result,
  })
})

const updateAdminBookingNotes = catchAsync(async (req, res) => {
  const result = await bookingServices.updateAdminBookingNotes(
    req.params.id as string,
    req.body.adminNotes
  )

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.message,
    data: result,
  })
})

export const bookingControllers = {
  checkoutPreview,
  publicCheckoutPreview,
  createBooking,
  cancelBooking,
  customerCancelBooking,
  artistCancelBooking,
  getMyBookings,
  getBookingById,
  getBookingInvoice,
  getBookingReceipt,
  getArtistInvoice,
  payBalance,
  acceptBooking,
  confirmBookingPayment,
  declineBooking,
  completeBooking,
  customerSign,
  requestReschedule,
  respondReschedule,
  getArtistInboxSummary,
  reportCustomerNoShow,
  reportArtistNoShow: reportArtistNoShowHandler,
  verifyArtistNoShow: verifyArtistNoShowHandler,
  verifyCustomerNoShow,
  getAllBookingsAdmin,
  getRecentBookingsAdmin,
  getBookingDetailsAdmin,
  getBookingTimeline,
  getBookingTimelineAdmin,
  updateAdminBookingNotes,
}
