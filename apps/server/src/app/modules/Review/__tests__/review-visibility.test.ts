import '../../Booking/__tests__/money-bugs.env'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { ArtistProfile, AuthRoles, Review } from '@repo/db'
import { reviewServices } from '../review.services'

const stored = {
  _id: 'r1',
  comment: 'ok',
  reports: [{ reportedBy: 'u9', reason: 'fake' }],
  reportsCount: 1,
  isFakeFlagged: true,
  adminWarningCount: 2,
}

const chain = (value: unknown) => {
  const query: any = { then: (resolve: any) => resolve(value) }
  for (const name of ['sort', 'skip', 'limit', 'populate', 'select', 'lean']) query[name] = () => query
  return query
}

let filter: any
mock.method(Review, 'find', (f: unknown) => ((filter = f), chain([{ ...stored }])))
mock.method(Review, 'countDocuments', async () => 1)
mock.method(Review, 'aggregate', async () => [])
mock.method(ArtistProfile, 'find', () => chain([]))

test('reports, flags and warnings are hidden from non-admins', async () => {
  const artist = await reviewServices.getMyReviews({ _id: 'a', role: AuthRoles.ARTIST } as any, {})
  assert.deepEqual(artist.reviews, [{ _id: 'r1', comment: 'ok' }])

  const admin = await reviewServices.getMyReviews({ _id: 'b', role: AuthRoles.ADMIN } as any, {})
  assert.equal((admin.reviews[0] as any).reportsCount, 1)
})

test('admin search keeps the reported tab filter and escapes the text', async () => {
  await reviewServices.getAdminReviewModeration({ tab: 'reported', searchTerm: '(+61' })
  assert.equal(filter.$or.length, 2)
  assert.ok('moderationStatus' in filter.$or[0])
  assert.equal(filter.$and[0].$or[1].comment.source, '\\(\\+61')
})
