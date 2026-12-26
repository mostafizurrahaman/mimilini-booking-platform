import { toStoredDate } from '@app/libs/timezone'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { ArtistBlockedDate, Availability, Booking, BOOKING_STATUS } from '@repo/db'
import { AppError } from '@repo/shared'

export interface IQuoteSlotInput {
  artistId: string | { toString(): string }
  bookingDate: string // YYYY-MM-DD
  startTime: string // HH:mm
  endTime: string // HH:mm
  /** The quote's own booking, so it never conflicts with itself on re-checks. */
  excludeBookingId?: string | { toString(): string } | undefined
  /** Skip the min-notice rule (used when the artist is the one acting). */
  skipMinNotice?: boolean
}

export interface IQuoteSlotResult {
  available: boolean
  reason: string | null
  conflictingBookingNumber?: string | undefined
}

const DAY_KEYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const

/**
 * Same "day" value createBooking stores in `bookingDate`, so quote bookings and
 * normal bookings are always compared on the same key.
 */
export const toAppointmentDate = (bookingDate: string): Date => toStoredDate(bookingDate)

const fail = (reason: string, conflictingBookingNumber?: string): IQuoteSlotResult => ({
  available: false,
  reason,
  conflictingBookingNumber,
})

/**
 * The ONE place that decides whether an artist can take a quote window.
 * Called when the request is made, when the price is sent and when the customer
 * accepts, so the schedule can never be double-booked between those steps.
 *
 * Checks, in order:
 *  1. window shape (start < end, same day, in the future)
 *  2. blocked dates
 *  3. vacation
 *  4. weekly working hours and break times
 *  5. minimum notice
 *  6. max bookings per day
 *  7. overlap with any other live booking (requested/accepted/confirmed/...)
 */
export const checkQuoteSlot = async (input: IQuoteSlotInput): Promise<IQuoteSlotResult> => {
  const { artistId, bookingDate, startTime, endTime } = input

  const start = moment(`${bookingDate} ${startTime}`, 'YYYY-MM-DD HH:mm', true)
  const end = moment(`${bookingDate} ${endTime}`, 'YYYY-MM-DD HH:mm', true)
  if (!start.isValid() || !end.isValid()) {
    return fail('Date or time is not valid.')
  }
  if (!end.isAfter(start)) {
    return fail('End time must be after start time (same day).')
  }
  if (!start.isAfter(moment())) {
    return fail('The requested time must be in the future.')
  }

  const blocked = await ArtistBlockedDate.findOne({ user: artistId, date: bookingDate })
  if (blocked) {
    return fail(`The professional is unavailable on this date (${blocked.reason || 'blocked'}).`)
  }

  const availability = await Availability.findOne({ user: artistId })
  if (availability) {
    const tz = availability.timezone || 'Australia/Sydney'

    if (availability.isVacationEnabled && availability.vacationStartDate && availability.vacationEndDate) {
      const day = moment.tz(bookingDate, 'YYYY-MM-DD', tz).startOf('day')
      const vStart = moment.tz(availability.vacationStartDate, tz).startOf('day')
      const vEnd = moment.tz(availability.vacationEndDate, tz).endOf('day')
      if (day.isBetween(vStart, vEnd, undefined, '[]')) {
        return fail('The professional is on vacation on this date.')
      }
    }

    const dayKey = DAY_KEYS[start.day()] as string
    const workingDay = (availability.weeklySchedule as any)?.[dayKey]
    if (workingDay) {
      if (!workingDay.isWorkingDay) {
        return fail('The professional does not work on this day of the week.')
      }
      if (workingDay.startTime && workingDay.endTime) {
        if (startTime < workingDay.startTime || endTime > workingDay.endTime) {
          return fail(
            `Outside working hours (${workingDay.startTime} - ${workingDay.endTime}).`
          )
        }
      }
      for (const br of workingDay.breakTimes || []) {
        if (br?.startTime && br?.endTime && startTime < br.endTime && endTime > br.startTime) {
          return fail(`Overlaps the professional's break (${br.startTime} - ${br.endTime}).`)
        }
      }
    }

    const minNoticeHours = availability.minNotice || 0
    if (!input.skipMinNotice && minNoticeHours > 0 && start.isBefore(moment().add(minNoticeHours, 'hours'))) {
      return fail(`This professional needs at least ${minNoticeHours} hours notice.`)
    }

    if (availability.maxBookingPerDay) {
      const dailyFilter: Record<string, any> = {
        artist: artistId,
        bookingDate: toAppointmentDate(bookingDate),
        status: { $nin: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] },
      }
      if (input.excludeBookingId) dailyFilter._id = { $ne: input.excludeBookingId }
      const dailyCount = await Booking.countDocuments(dailyFilter)
      if (dailyCount >= availability.maxBookingPerDay) {
        return fail(
          `The professional reached the daily booking limit (${availability.maxBookingPerDay}).`
        )
      }
    }
  }

  // Same blocking rule as createBooking: anything not cancelled/declined holds the slot.
  const conflictFilter: Record<string, any> = {
    artist: artistId,
    bookingDate: toAppointmentDate(bookingDate),
    status: { $nin: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] },
    startTime: { $lt: endTime },
    endTime: { $gt: startTime },
  }
  if (input.excludeBookingId) conflictFilter._id = { $ne: input.excludeBookingId }
  const conflict = await Booking.findOne(conflictFilter)
  if (conflict) {
    return fail('The professional is already booked for this time slot.', conflict.bookingNumber)
  }

  return { available: true, reason: null }
}

export const assertQuoteSlotAvailable = async (input: IQuoteSlotInput): Promise<void> => {
  const result = await checkQuoteSlot(input)
  if (!result.available) {
    throw new AppError(httpStatus.CONFLICT, result.reason || 'This time slot is not available.')
  }
}
