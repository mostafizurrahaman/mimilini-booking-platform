import moment from 'moment-timezone'
import { BOOKING_SOURCE, QUOTE_STATUS } from './booking.constants'

/** Calendar dates (`bookingDate`) are keyed in this zone, and it is the fallback for old records. */
export const BUSINESS_TIMEZONE = 'Australia/Sydney'

const TIME_FORMATS = ['HH:mm', 'hh:mm A', 'h:mm A', 'hh:mma', 'h:mma'].map((f) => `YYYY-MM-DD ${f}`)

/** A wall-clock date and time in a zone, as an exact moment. */
export const parseInZone = (dateStr: string, time: string, timezone: string) =>
  moment.tz(`${dateStr} ${String(time).trim()}`, TIME_FORMATS, timezone)

export interface IBookingTimes {
  timezone: string
  /** Calendar date at the service location, YYYY-MM-DD. */
  bookingDateLocal: string
  startAt: Date
  endAt: Date
}

/**
 * Exact start and end of a booking. `startTime`/`endTime` are wall-clock times at the
 * place of service, so they only mean something together with `timezone`.
 * Computed on read, so it can never go stale after a reschedule.
 */
export const getBookingTimes = (booking: any): IBookingTimes | null => {
  if (!booking?.bookingDate || !booking?.startTime) return null
  const timezone: string = booking.timezone || BUSINESS_TIMEZONE
  const bookingDateLocal = moment(booking.bookingDate).tz(BUSINESS_TIMEZONE).format('YYYY-MM-DD')
  const start = parseInZone(bookingDateLocal, booking.startTime, timezone)
  if (!start.isValid()) return null
  const end = parseInZone(bookingDateLocal, booking.endTime || booking.startTime, timezone)
  if (end.isValid() && end.isBefore(start)) end.add(1, 'day')
  return {
    timezone,
    bookingDateLocal,
    startAt: start.toDate(),
    endAt: (end.isValid() ? end : start).toDate(),
  }
}

/**
 * A quote that is only requested (no price sent yet) does not hold the artist's time,
 * so several customers can ask for the same slot. Add this to every "is it taken?" query.
 */
export const HOLDS_SLOT_FILTER = {
  $nor: [{ source: BOOKING_SOURCE.QUOTE, 'quote.status': QUOTE_STATUS.REQUESTED }],
}
