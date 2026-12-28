import { Booking } from '@repo/db'
import { AppError } from '@repo/shared'
import httpStatus from 'http-status'
import { isValidObjectId } from 'mongoose'

/** Throws unless the user is the client or the professional of this booking. */
export const assertBookingParticipant = async (bookingId: unknown, userId: unknown) => {
  if (!isValidObjectId(bookingId)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid bookingId')
  }

  const booking = await Booking.findById(String(bookingId)).select('customer artist').lean()
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const id = String(userId)
  if (String(booking.customer) !== id && String(booking.artist) !== id) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not a participant of this booking')
  }
}
