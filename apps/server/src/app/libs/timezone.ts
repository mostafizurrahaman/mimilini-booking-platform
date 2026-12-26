/**
 * The business runs on Australian time. The server may not (usually UTC), so every
 * moment() in the app is made to read and write Sydney time.
 *
 * Imported first by server.ts / app.ts.
 */
import moment from 'moment-timezone'

export const BUSINESS_TIMEZONE = 'Australia/Sydney'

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
