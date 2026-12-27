/**
 * Times in this app belong to the PLACE OF SERVICE: the customer's address for a home
 * visit, the artist's location for a salon visit. Australia has several zones.
 *
 * The default zone below only fixes how calendar dates (`bookingDate`) are keyed; the
 * server itself usually runs on UTC. Never build an appointment moment from
 * `startTime` with a bare moment() - use bookingStart() / parseInZone().
 *
 * Imported first by server.ts / app.ts.
 */
import moment from 'moment-timezone'
import { find } from 'geo-tz'
import mongoose from 'mongoose'
import {
  Address,
  ArtistProfile,
  Availability,
  BUSINESS_TIMEZONE,
  getBookingTimes,
  VISIT_TYPE,
} from '@repo/db'

export { BUSINESS_TIMEZONE }

moment.tz.setDefault(BUSINESS_TIMEZONE)

/**
 * The value kept in `bookingDate` (and reschedule `newDate`): midnight of that calendar day in
 * the SERVER's zone, the same as existing records, so equality queries keep matching them.
 * Read it back with moment(value).format('YYYY-MM-DD') - never moment.utc().
 */
export const toStoredDate = (dateStr: string): Date => {
  const [year, month, day] = dateStr.split('-').map(Number)
  return new Date(year!, month! - 1, day!)
}

/** [longitude, latitude] as stored in MongoDB. Null when there is no usable point. */
export const timezoneFromCoordinates = (coordinates?: number[] | null): string | null => {
  const [lng, lat] = coordinates || []
  if (typeof lng !== 'number' || typeof lat !== 'number' || (lng === 0 && lat === 0)) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  const zone = find(lat, lng)[0]
  return zone && !zone.startsWith('Etc/') ? zone : null
}

/** The zone the artist's working hours, breaks and blocked dates are written in. */
export const getArtistTimezone = async (artistId: any): Promise<string> => {
  const profile = await ArtistProfile.findOne({ user: artistId }).select('location').lean()
  const fromLocation = timezoneFromCoordinates((profile as any)?.location?.coordinates)
  if (fromLocation) return fromLocation
  const availability = await Availability.findOne({ user: artistId }).select('timezone').lean()
  return availability?.timezone || BUSINESS_TIMEZONE
}

/** The zone of the place where the service happens. */
export const getServiceTimezone = async (input: {
  artistId: any
  visitType?: string | undefined
  addressId?: any
}): Promise<string> => {
  if (input.visitType === VISIT_TYPE.HOME_VISIT && mongoose.isValidObjectId(input.addressId)) {
    const address = await Address.findById(input.addressId).select('location').lean()
    const zone = timezoneFromCoordinates((address as any)?.location?.coordinates)
    if (zone) return zone
  }
  return getArtistTimezone(input.artistId)
}

export const bookingStart = (booking: any): moment.Moment => {
  const times = getBookingTimes(booking)
  return times ? moment(times.startAt).tz(times.timezone) : moment.invalid()
}

export const bookingEnd = (booking: any): moment.Moment => {
  const times = getBookingTimes(booking)
  return times ? moment(times.endAt).tz(times.timezone) : moment.invalid()
}
