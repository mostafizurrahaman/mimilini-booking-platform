/**
 * Fills `timezone` on bookings created before it existed. Without it they are read as Sydney time.
 * Dry run:  pnpm exec tsx src/scripts/backfill-booking-timezone.ts
 * Write:    pnpm exec tsx src/scripts/backfill-booking-timezone.ts --apply
 */
import { getArtistTimezone, timezoneFromCoordinates } from '@app/libs/timezone'
import { Booking, connectDB, VISIT_TYPE } from '@repo/db'
import configs from '../app/configs'

const main = async () => {
  const apply = process.argv.includes('--apply')
  await connectDB(configs.databaseUrl)

  const counts: Record<string, number> = {}
  const cursor = Booking.find({ timezone: { $in: [null, ''] } })
    .select('artist visitType serviceLocationSnapshot')
    .lean()
    .cursor()

  for await (const booking of cursor) {
    const fromAddress =
      booking.visitType === VISIT_TYPE.HOME_VISIT
        ? timezoneFromCoordinates(booking.serviceLocationSnapshot?.coordinates)
        : null
    const timezone = fromAddress || (await getArtistTimezone(booking.artist))
    counts[timezone] = (counts[timezone] || 0) + 1
    if (apply) await Booking.updateOne({ _id: booking._id }, { $set: { timezone } })
  }

  console.log(apply ? 'Updated:' : 'Dry run, would update:', counts)
  await Booking.db.close()
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
