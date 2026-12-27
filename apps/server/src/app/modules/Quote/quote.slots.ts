import { getArtistTimezone, toStoredDate } from '@app/libs/timezone'
import { countArtistBookingsOn, findArtistOverlap } from '@app/libs/booking-overlap'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { ArtistBlockedDate, Availability, parseInZone } from '@repo/db'
import { AppError } from '@repo/shared'

export interface IQuoteSlotInput {
  artistId: string | { toString(): string }
  bookingDate: string // YYYY-MM-DD
  startTime: string // HH:mm
  endTime: string // HH:mm
  /** Zone of the place of service; the times above are in it. Defaults to the artist's. */
  timezone?: string | undefined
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
 *  7. overlap with any other live booking (quotes hold time only once priced)
 */
export const checkQuoteSlot = async (input: IQuoteSlotInput): Promise<IQuoteSlotResult> => {
  const { artistId, bookingDate } = input

  const artistTz = await getArtistTimezone(artistId)
  const timezone = input.timezone || artistTz
  const start = parseInZone(bookingDate, input.startTime, timezone)
  const end = parseInZone(bookingDate, input.endTime, timezone)
  if (!start.isValid() || !end.isValid()) {
    return fail('Date or time is not valid.')
  }
  if (!end.isAfter(start)) {
    return fail('End time must be after start time (same day).')
  }
  if (!start.isAfter(moment())) {
    return fail('The requested time must be in the future.')
  }

  // Blocked dates and working hours are written in the artist's own zone.
  const artistStart = start.clone().tz(artistTz)
  const artistDate = artistStart.format('YYYY-MM-DD')
  const startTime = artistStart.format('HH:mm')
  const endTime = end.clone().tz(artistTz).format('HH:mm')

  const blocked = await ArtistBlockedDate.findOne({ user: artistId, date: artistDate })
  if (blocked) {
    return fail(`The professional is unavailable on this date (${blocked.reason || 'blocked'}).`)
  }

  const availability = await Availability.findOne({ user: artistId })
  if (availability) {
    const tz = availability.timezone || 'Australia/Sydney'

    if (availability.isVacationEnabled && availability.vacationStartDate && availability.vacationEndDate) {
      const day = moment.tz(artistDate, 'YYYY-MM-DD', tz).startOf('day')
      const vStart = moment.tz(availability.vacationStartDate, tz).startOf('day')
      const vEnd = moment.tz(availability.vacationEndDate, tz).endOf('day')
      if (day.isBetween(vStart, vEnd, undefined, '[]')) {
        return fail('The professional is on vacation on this date.')
      }
    }

    const dayKey = DAY_KEYS[artistStart.day()] as string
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
      const dailyCount = await countArtistBookingsOn({
        artistId,
        dateStr: artistDate,
        artistTimezone: artistTz,
        excludeId: input.excludeBookingId,
      })
      if (dailyCount >= availability.maxBookingPerDay) {
        return fail(
          `The professional reached the daily booking limit (${availability.maxBookingPerDay}).`
        )
      }
    }
  }

  // Same blocking rule as createBooking: anything not cancelled/declined holds the slot.
  const conflict = await findArtistOverlap({
    artistId,
    start,
    end,
    excludeId: input.excludeBookingId,
  })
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
