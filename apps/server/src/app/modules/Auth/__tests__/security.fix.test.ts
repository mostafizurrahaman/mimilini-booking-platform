/**
 * Security fixes, run against the real service functions. Database, Stripe, S3 and email are
 * in-memory fakes.
 *
 * Run from apps/server:
 *   pnpm exec tsx --test --test-force-exit src/app/modules/Auth/__tests__/security.fix.test.ts
 */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import {
  ArtistBlockedDate,
  ArtistProfile,
  ArtistServices,
  Availability,
  Booking,
  BugReport,
  Category,
  Chat,
  Otp,
  RefreshToken,
  User,
} from '@repo/db'
import { generateOtp } from '@repo/shared'
import { transporter } from '@repo/email-sender'
import { s3Client } from '../../../../../../../packages/media-hub/src/configs/aws.config'
import { stripe, createStripeRefreshToken, regenerateConnectedAccountLink } from '@app/libs/stripe'
import { getNewOtp } from '@app/libs/get-new-otp'
import { assertBookingParticipant } from '@app/libs/booking-access'
import { AuthServices } from '../user.services'
import { accountServices } from '../../Account/account.services'
import { artistProfileServices } from '../../ArtistProfile/artist-profile.services'
import { artistServicesServices } from '../../ArtistServices/artist-services.services'
import { availabilityServices } from '../../Availability/availability.services'
import { artistProfileRoutes } from '../../ArtistProfile/artist-profile.routes'
import { availabilityRoutes } from '../../Availability/availability.routes'
import { artistBlockedDateServices } from '../../ArtistBlockedDate/artist-blocked-date.services'
import { bugReportServices } from '../../BugReport/bug-report.services'
import { chatServices } from '../../Chat/chat.services'

/** A mongoose query stand-in: chainable, and resolves to `value`. */
const query = (value: any) => {
  const q: any = {
    populate: () => q,
    select: () => q,
    lean: () => q,
    sort: () => q,
    distinct: () => q,
    then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail),
    catch: (fail: any) => Promise.resolve(value).catch(fail),
  }
  return q
}
const fake = (target: any, method: string, impl: (...args: any[]) => any) =>
  mock.method(target, method, impl)

const ME = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const ID = 'cccccccccccccccccccccccc'
const me: any = { _id: ME, role: 'artist', password: '' }
const customer: any = { _id: ME, role: 'customer' }

/** A date `days` from now, as the booking stores it and as a YYYY-MM-DD string. */
const inDays = (days: number) => {
  const date = new Date(Date.now() + days * 86_400_000)
  const str = date.toISOString().slice(0, 10)
  return { str, stored: new Date(`${str}T00:00:00`) }
}

afterEach(() => mock.restoreAll())

describe('S2 public artist list', () => {
  it('projects only safe fields', async () => {
    let pipeline: any[] = []
    fake(ArtistProfile, 'aggregate', async (p: any[]) => {
      pipeline = p
      return [{ data: [], meta: [] }]
    })
    await artistProfileServices.getAllArtistProfile({})
    const project = pipeline.filter((s) => s.$project).at(-1).$project
    assert.ok(Object.values(project).every((v) => v === 1), 'must be an inclusion list')
    assert.strictEqual(project['userDetails.name'], 1)
    for (const key of [
      'userDetails',
      'userDetails.passwordHash',
      'userDetails.email',
      'userDetails.phone',
      'drivingLicenseFrontSide',
      'drivingLicenseBackSide',
      'selfie',
      'abn',
      'location',
    ]) {
      assert.strictEqual(project[key], undefined, key)
    }
  })
})

describe('admin artist list', () => {
  const layer = (path: string): any => {
    const found: any = (artistProfileRoutes as any).stack.find((l: any) => l.route?.path === path)
    return found.route.stack
  }

  it('the route rejects a request without a token', async () => {
    const error: any = await new Promise((done) =>
      layer('/admin/all')[0].handle({ headers: {} }, {}, done)
    )
    assert.strictEqual(error?.statusCode, 401)
  })

  it('returns ID documents but never the password or 2FA secrets', async () => {
    let pipeline: any[] = []
    fake(ArtistProfile, 'aggregate', async (stages: any[]) => {
      pipeline = stages
      return []
    })
    await artistProfileServices.getAdminArtistList({ page: '2', limit: '5' } as any)

    const fields = pipeline.find((s) => s.$lookup).$lookup.pipeline[0].$project
    assert.strictEqual(fields.email, 1)
    for (const key of ['passwordHash', 'twoFactorSecret', 'twoFactorBackupCodes']) {
      assert.strictEqual(fields[key], undefined, key)
    }
    assert.ok(!pipeline.some((s) => s.$project), 'profile fields are all returned')
    const page = pipeline.find((s) => s.$facet).$facet.data
    assert.deepStrictEqual(page, [{ $skip: 5 }, { $limit: 5 }])
  })
})

describe('S3 schedule delete', () => {
  it('the route rejects a request without a token', async () => {
    const layer: any = (availabilityRoutes as any).stack.find(
      (l: any) => l.route?.path === '/:id' && l.route.methods.delete
    )
    const error: any = await new Promise((done) =>
      layer.route.stack[0].handle({ headers: {} }, {}, done)
    )
    assert.strictEqual(error?.statusCode, 401)
  })

  it('only the owner can delete', async () => {
    let deleted = 0
    fake(Availability, 'findById', async () => ({ user: OTHER, deleteOne: async () => deleted++ }))
    await assert.rejects(availabilityServices.deleteAvailabilityById(me, ID), /another/)
    assert.strictEqual(deleted, 0)
    await availabilityServices.deleteAvailabilityById({ ...me, _id: OTHER }, ID)
    assert.strictEqual(deleted, 1)
  })
})

describe('S4 artist services', () => {
  it("cannot update or delete another artist's service", async () => {
    let writes = 0
    fake(ArtistServices, 'findById', async () => ({ artist: OTHER }))
    fake(ArtistServices, 'findOneAndUpdate', async () => writes++)
    let filter: any
    fake(ArtistServices, 'findOneAndDelete', async (f: any) => {
      filter = f
      return null
    })
    await assert.rejects(artistServicesServices.updateArtistServices(me, ID, {}), /belong/)
    await assert.rejects(artistServicesServices.deleteArtistServicesById(me, ID), /not found/)
    assert.strictEqual(writes, 0)
    assert.deepStrictEqual(filter, { _id: ID, artist: ME })
  })

  it('a duplicate name does not delete the existing service', async () => {
    fake(Category, 'findOne', async () => ({ _id: 'cat', isActive: true }))
    fake(ArtistServices, 'findOne', async () => ({ _id: ID }))
    const remove = fake(ArtistServices, 'findOneAndDelete', async () => null)
    await assert.rejects(
      artistServicesServices.createArtistServices(me, { category: 'cat', name: 'Bridal' } as any),
      /same name/
    )
    assert.strictEqual(remove.mock.callCount(), 0)
  })
})

describe('S5 Stripe onboarding refresh', () => {
  it('takes a signed token, not an account id', async () => {
    const links: any[] = []
    fake(stripe.accountLinks, 'create', async (args: any) => {
      links.push(args)
      return { url: 'https://stripe.test/onboard' }
    })
    await regenerateConnectedAccountLink('acct_mine')
    const token = new URL(links[0].refresh_url).searchParams.get('token')!
    assert.ok(!links[0].refresh_url.includes('account=acct_mine'))

    await accountServices.refreshStripeConnect(token)
    assert.strictEqual(links[1].account, 'acct_mine')
    await assert.rejects(accountServices.refreshStripeConnect('acct_victim'))
    await assert.rejects(accountServices.refreshStripeConnect(undefined as any))
    await assert.rejects(accountServices.refreshStripeConnect(`${createStripeRefreshToken('a')}x`))
    assert.strictEqual(links.length, 2)
  })
})

/** One OTP document, behaving as MongoDB would for the calls the code makes. */
const fakeOtpStore = () => {
  const store: { doc: any } = { doc: null }
  fake(Otp, 'findOne', async () => (store.doc ? { ...store.doc } : null))
  fake(Otp, 'findOneAndUpdate', async (filter: any, update: any) => {
    if (update.$inc) {
      const max = filter.attempts.$not.$gte
      if (!store.doc || store.doc.attempts >= max) return null
      store.doc.attempts += update.$inc.attempts
    } else {
      store.doc = { _id: 'otp1', attempts: 0, ...store.doc, ...update.$set }
    }
    return { ...store.doc }
  })
  fake(Otp, 'findOneAndDelete', async (filter: any) => {
    if (store.doc?.otp !== filter.otp) return null
    const found = store.doc
    store.doc = null
    return found
  })
  return store
}

describe('S6 OTP', () => {
  const verify = (otp: string) => Otp.verifyAndConsumeOtp(ME, 'RESET', otp)
  const send = () => getNewOtp({ userId: ME, type: 'RESET' })

  it('the right code stops working after 5 wrong guesses, also after a resend', async () => {
    const store = fakeOtpStore()
    await send()
    for (let i = 0; i < 4; i++) assert.strictEqual(await verify('x'), null)
    await send()
    assert.strictEqual(await verify('x'), null)
    assert.strictEqual(await verify(store.doc.otp), null)
    await assert.rejects(send(), /Too many wrong codes/)

    store.doc.updatedAt = new Date(Date.now() - 16 * 60 * 1000)
    await send()
    assert.ok(await verify(store.doc.otp))
  })

  it('does not use Math.random', () => {
    const random = fake(Math, 'random', () => 0)
    assert.match(generateOtp({ length: 6 }), /^\d{6}$/)
    assert.strictEqual(random.mock.callCount(), 0)
  })
})

describe('S7 signup over an unverified account', () => {
  const signUp = () =>
    AuthServices.signUp(
      { name: 'Real Owner', email: 'o@example.com', password: 'new-pass', role: 'customer' } as any,
      undefined as any
    )

  it('replaces the older name, password and role', async () => {
    fakeOtpStore()
    fake(User, 'isUserExistByEmail', async () => ({
      _id: ME,
      email: 'o@example.com',
      status: 'pending',
      role: 'artist',
      isOtpVerified: false,
    }))
    let update: any
    fake(User, 'updateOne', async (_f: any, u: any) => (update = u))
    fake(transporter, 'sendMail', async () => ({}))
    await signUp()
    assert.strictEqual(update.$set.name, 'Real Owner')
    assert.strictEqual(update.$set.role, 'customer')
    assert.ok(update.$set.passwordHash && update.$set.passwordHash !== 'new-pass')
  })

  it('never overwrites a verified account that is pending', async () => {
    fake(User, 'isUserExistByEmail', async () => ({ status: 'pending', isOtpVerified: true }))
    const update = fake(User, 'updateOne', async () => null)
    await assert.rejects(signUp(), /already exists/)
    assert.strictEqual(update.mock.callCount(), 0)
  })
})

describe('S8 and S10 booking participants', () => {
  const someoneElses = () =>
    fake(Booking, 'findById', () => query({ _id: ID, customer: OTHER, artist: OTHER }))

  it('the check used by the socket room', async () => {
    someoneElses()
    await assert.rejects(assertBookingParticipant(ID, ME), /not a participant/)
    await assertBookingParticipant(ID, OTHER)
    await assert.rejects(assertBookingParticipant('nope', ME), /Invalid bookingId/)
  })

  it('support chat rejects a booking of another user', async () => {
    someoneElses()
    const find = fake(Chat, 'findOne', async () => null)
    await assert.rejects(
      chatServices.startOrGetChat(customer, { chatType: 'support', bookingId: ID } as any),
      /not a participant/
    )
    assert.strictEqual(find.mock.callCount(), 0)
  })

  it('bug report rejects a booking of another user', async () => {
    someoneElses()
    const create = fake(BugReport, 'create', async () => null)
    await assert.rejects(
      bugReportServices.createBugReport(customer, { title: 't', description: 'd', booking: ID }),
      /not a participant/
    )
    assert.strictEqual(create.mock.callCount(), 0)
  })
})

describe('S9 certificates', () => {
  const bucket = () => `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`
  const profile = (certifications: any[]) =>
    fake(ArtistProfile, 'findOne', async () => ({ certifications, save: async () => null }))

  it('a link into our storage cannot be added', async () => {
    profile([])
    await assert.rejects(
      artistProfileServices.addCertification(me, undefined, { url: `${bucket()}/licenses/a.jpg` }),
      /upload the certificate/
    )
  })

  it('removing deletes only an uploaded certificate nobody else uses', async () => {
    const send = fake(s3Client, 'send', async () => ({}))
    let shared = false
    fake(ArtistProfile, 'exists', async () => shared)
    const remove = async (url: string) => {
      profile([{ name: 'c', url }])
      await artistProfileServices.removeCertification(me, { url })
    }
    await remove(`${bucket()}/licenses/victim.jpg`)
    await remove('https://elsewhere.example/certifications/x.jpg')
    shared = true
    await remove(`${bucket()}/certifications/victim.jpg`)
    assert.strictEqual(send.mock.callCount(), 0)
    shared = false
    await remove(`${bucket()}/certifications/mine.jpg`)
    assert.strictEqual(send.mock.callCount(), 1)
  })
})

describe('L9 account deletion', () => {
  it('is blocked while a completed booking is unsigned', async () => {
    fake(User, 'findById', () => query({ _id: ME, role: 'customer', status: 'active', passwordHash: 'h' }))
    const bcrypt = await import('../../../../../../../packages/shared/src/app/utils/password.utils')
    const hash = await bcrypt.hashPassword('pw', 4)
    fake(User, 'findById', () => query({ _id: ME, role: 'customer', status: 'active', passwordHash: hash }))
    fake(Booking, 'exists', async (filter: any) =>
      filter.status === 'completed' && filter['completionDetails.signedAt'] === null ? { _id: ID } : null
    )
    const update = fake(User, 'updateOne', async () => null)
    fake(RefreshToken, 'updateMany', async () => null)
    await assert.rejects(AuthServices.deleteAccount(customer, { password: 'pw' } as any), /signature/)
    assert.strictEqual(update.mock.callCount(), 0)
  })
})

describe('L10 vacation and blocked dates', () => {
  const booked = inDays(10)
  const setup = (existing: any = {}) => {
    fake(ArtistProfile, 'findOne', () => query(null))
    const availability: any = {
      timezone: 'Australia/Sydney',
      isVacationEnabled: false,
      save: async () => null,
      ...existing,
    }
    fake(Availability, 'findOne', () => query(availability))
    fake(Booking, 'find', () =>
      query([
        {
          bookingNumber: 'BK-1',
          bookingDate: booked.stored,
          startTime: '12:00',
          endTime: '13:00',
          timezone: 'Australia/Sydney',
        },
      ])
    )
    return availability
  }
  const vacation = (from: number, to: number) =>
    ({
      isVacationEnabled: true,
      vacationStartDate: inDays(from).str,
      vacationEndDate: inDays(to).str,
    }) as any

  it('vacation over a booking is rejected', async () => {
    setup()
    await assert.rejects(availabilityServices.updateAvailability(me, vacation(8, 12)), /BK-1/)
  })

  it('vacation elsewhere, or unrelated settings during an old vacation, are saved', async () => {
    setup()
    await availabilityServices.updateAvailability(me, vacation(20, 25))
    setup({
      isVacationEnabled: true,
      vacationStartDate: inDays(8).stored,
      vacationEndDate: inDays(12).stored,
    })
    await availabilityServices.updateAvailability(me, { bufferTime: 15 } as any)
  })

  it('blocking a booked date is rejected, a free date is not', async () => {
    setup()
    fake(ArtistBlockedDate, 'find', () => query([]))
    const insert = fake(ArtistBlockedDate, 'insertMany', async (rows: any[]) => rows)
    await assert.rejects(
      artistBlockedDateServices.createArtistBlockedDate(me, { date: booked.str } as any),
      /BK-1/
    )
    assert.strictEqual(insert.mock.callCount(), 0)
    await artistBlockedDateServices.createArtistBlockedDate(me, { date: inDays(20).str } as any)
    assert.strictEqual(insert.mock.callCount(), 1)
  })
})
