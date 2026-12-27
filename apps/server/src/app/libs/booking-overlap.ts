import moment from 'moment-timezone'
import { Booking, BOOKING_STATUS, HOLDS_SLOT_FILTER } from '@repo/db'
import { bookingEnd, bookingStart, toStoredDate } from './timezone'

const FREE_STATUSES = [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED]

/** Bookings whose calendar date is near the window; zones can differ by a few hours. */
const nearbyBookings = (
  artistId: any,
  from: moment.Moment,
  to: moment.Moment,
  excludeId?: any,
  statuses?: string[]
) => {
  const day = (m: moment.Moment, shift: number) =>
    toStoredDate(m.clone().add(shift, 'days').format('YYYY-MM-DD'))
  return Booking.find({
    artist: artistId,
    bookingDate: { $gte: day(from, -2), $lte: day(to, 2) },
    status: statuses ? { $in: statuses } : { $nin: FREE_STATUSES },
    ...HOLDS_SLOT_FILTER,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  })
}

/** The booking holding any part of [start, end), compared as exact moments. */
export const findArtistOverlap = async (input: {
  artistId: any
  start: moment.Moment
  end: moment.Moment
  excludeId?: any
  statuses?: string[]
}) => {
  const candidates = await nearbyBookings(
    input.artistId,
    input.start,
    input.end,
    input.excludeId,
    input.statuses
  )
  return (
    candidates.find(
      (b) => bookingStart(b).isBefore(input.end) && bookingEnd(b).isAfter(input.start)
    ) || null
  )
}

/** How many bookings start on this calendar day, as the artist sees it. */
export const countArtistBookingsOn = async (input: {
  artistId: any
  dateStr: string
  artistTimezone: string
  excludeId?: any
  statuses?: string[]
}): Promise<number> => {
  const day = moment.tz(input.dateStr, 'YYYY-MM-DD', input.artistTimezone)
  const candidates = await nearbyBookings(
    input.artistId,
    day,
    day,
    input.excludeId,
    input.statuses
  )
  return candidates.filter(
    (b) => bookingStart(b).tz(input.artistTimezone).format('YYYY-MM-DD') === input.dateStr
  ).length
}

/** Rewrites bookings into the artist's wall clock, for slot lists and calendars. */
export const toArtistClock = <T extends Record<string, any>>(
  bookings: T[],
  artistTimezone: string
) =>
  bookings.map((booking) => {
    const start = bookingStart(booking).tz(artistTimezone)
    if (!start.isValid()) return booking
    const end = bookingEnd(booking).tz(artistTimezone)
    return {
      ...booking,
      bookingDate: toStoredDate(start.format('YYYY-MM-DD')),
      timezone: artistTimezone,
      startTime: start.format('HH:mm'),
      endTime: end.format('HH:mm'),
    }
  })
