import '../../Booking/__tests__/money-bugs.env'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  ArtistBlockedDate,
  ArtistProfile,
  ArtistServices,
  Availability,
  Booking,
  Review,
  User,
} from '@repo/db'
import { createToken } from '@repo/shared'
import configs from '@app/configs'
import { artistProfileServices } from '../artist-profile.services'
import { optionalAuth } from '../artist-profile.optional-auth'
import { availabilityServices } from '../../Availability/availability.services'
import { artistServicesServices } from '../../ArtistServices/artist-services.services'
import { artistBlockedDateServices } from '../../ArtistBlockedDate/artist-blocked-date.services'

const chain = (value: unknown) => {
  const query: any = { then: (resolve: any) => resolve(value) }
  for (const name of ['sort', 'skip', 'limit', 'populate', 'select', 'lean']) query[name] = () => query
  return query
}

let pipeline: any[] = []
let aggregated: unknown[] = []
for (const model of [ArtistProfile, ArtistServices, ArtistBlockedDate, Availability]) {
  mock.method(model as any, 'aggregate', async (p: any[]) => ((pipeline = p), aggregated))
}
const facet = () => pipeline.find((stage) => stage.$facet).$facet.data

test('string page and limit reach MongoDB as numbers', async () => {
  const query = { page: '2', limit: '5' } as any
  for (const list of [
    artistProfileServices.getAllArtistProfile,
    artistBlockedDateServices.getAllArtistBlockedDate,
    availabilityServices.getAllAvailability,
  ]) {
    await list(query)
    assert.deepEqual(facet(), [{ $skip: 5 }, { $limit: 5 }])
  }
})

test('artist search looks at the name and accepts any characters', async () => {
  await artistProfileServices.getAllArtistProfile({ searchTerm: 'a (+' } as any)
  const match = pipeline.find((stage) => stage.$match?.$or).$match.$or
  assert.ok(match.some((m: any) => m['userDetails.name']?.$regex === 'a \\(\\+'))
})

test('"true" / "false" service filters match booleans', async () => {
  await artistServicesServices.getAllArtistServices({ isFeatured: 'true', isActive: 'false' } as any)
  assert.deepEqual(pipeline[0].$match, { isFeatured: true, isActive: false })
})

test('find: blocked dates compare as strings; availableToday filters before paging', async () => {
  aggregated = ['a', 'b', 'c', 'd'].map((artistId) => ({ artistId, badges: [] }))
  const slots = mock.method(
    availabilityServices,
    'getArtistAvailableSlotsForDate',
    async (id: string) => ({ availableSlotsCount: id === 'a' ? 0 : 1 })
  )
  const result = await artistProfileServices.findAvailableArtists({
    availableToday: 'true',
    page: '2',
    limit: '2',
  })
  assert.deepEqual(result.data.map((a: any) => a.artistId), ['d'])
  assert.equal(result.meta.total, 3)
  slots.mock.restore()

  aggregated = []
  await artistProfileServices.findAvailableArtists({ date: '2027-01-04' })
  assert.match(JSON.stringify(pipeline), /\["\$date","2027-01-04"\]/)
})

test('a picked date that is full stays selected', async () => {
  const userId = '64b000000000000000000001'
  const day = { isWorkingDay: true, startTime: '09:00', endTime: '17:00', breakTimes: [] }
  const week = Object.fromEntries(
    ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((d) => [d, day])
  )
  mock.method(ArtistProfile, 'findOne', () => chain({ user: userId }))
  mock.method(User, 'findById', () =>
    chain({ status: 'active', isProfileCompleted: true, isStripeConnected: true })
  )
  mock.method(Review, 'aggregate', async () => [])
  mock.method(Review, 'find', () => chain([]))
  mock.method(ArtistServices, 'find', () => chain([]))
  mock.method(Availability, 'findOne', () => chain({ timezone: 'Australia/Sydney', weeklySchedule: week }))
  mock.method(ArtistBlockedDate, 'find', () => chain([{ date: '2099-01-05' }]))
  mock.method(Booking, 'find', () => chain([]))

  const picked = await artistProfileServices.getArtistDetails(userId, { date: '2099-01-05' })
  assert.equal(picked.availability.selectedDate, '2099-01-05')
  assert.deepEqual(picked.availability.availableSlots, [])
  assert.deepEqual(
    picked.availability.weekDays.filter((d) => d.isSelected).map((d) => d.date),
    ['2099-01-05']
  )
})

test('optional auth reads a good token and ignores a bad or missing one', () => {
  const { secret } = configs.jwt.accessToken
  const run = (authorization?: string) => {
    const req: any = { headers: { authorization } }
    let passed = false
    optionalAuth(req, {} as any, () => (passed = true))
    assert.equal(passed, true)
    return req.user
  }
  assert.equal(run(), undefined)
  assert.equal(run('Bearer nonsense'), undefined)
  assert.equal(run(`Bearer ${createToken({ _id: 'u1' } as any, secret, '1m')}`)._id, 'u1')
})
