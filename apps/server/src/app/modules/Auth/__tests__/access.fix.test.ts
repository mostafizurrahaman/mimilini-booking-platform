/**
 * Route access, signup errors, mail failures and /auth/me. Database, S3 and email are fakes.
 *
 * Run from apps/server:
 *   pnpm exec tsx --test --test-force-exit src/app/modules/Auth/__tests__/access.fix.test.ts
 */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import mongoose from 'mongoose'
import { AuthRoles, AuthStatus, Otp, User } from '@repo/db'
import { createToken } from '@repo/shared'
import { transporter } from '@repo/email-sender'
import configs from '@app/configs'
import { auth } from '@app/middlewares/auth'
import { AuthServices } from '../user.services'

const fake = (target: any, method: string, impl: (...args: any[]) => any) =>
  mock.method(target, method, impl)
afterEach(() => mock.restoreAll())

const token = createToken(
  { _id: 'a', email: 'a@b.co', role: 'artist' } as any,
  configs.jwt.accessToken.secret,
  '5m'
)

/** Runs auth() for one request and returns the error it raised, if any. */
const access = async (method: string, originalUrl: string, user: Record<string, unknown>) => {
  fake(User, 'isUserExistByEmail', async () => ({ isOtpVerified: true, ...user }))
  const req: any = { method, originalUrl, baseUrl: '', headers: { authorization: `Bearer ${token}` } }
  return new Promise<any>((resolve) => auth()(req, {} as any, (error?: unknown) => resolve(error)))
}

const suspended = { status: AuthStatus.SUSPENDED, role: AuthRoles.CUSTOMER }
const unverified = {
  status: AuthStatus.ACTIVE,
  role: AuthRoles.ARTIST,
  isProfileCompleted: true,
  verificationStatus: 'in_review',
}

describe('suspended accounts', () => {
  it('cannot unlock a route through the query string or a look-alike path', async () => {
    for (const url of [
      '/api/v1/bookings?x=/chats',
      '/api/v1/bookings?x=/penalties',
      '/api/v1/wallets?next=/auth/me',
      '/api/v1/chats-export',
      '/api/v1/auth/profile-x',
    ]) {
      assert.equal((await access('GET', url, suspended))?.statusCode, 403, url)
    }
  })

  it('can reach penalties, support chat, their profile and logout', async () => {
    for (const url of [
      '/api/v1/penalties/my-penalties?page=1',
      '/api/v1/chats',
      '/api/v1/chats/1/messages',
      '/api/v1/auth/me',
      '/api/v1/auth/profile/',
      '/api/v1/auth/logout',
    ]) {
      assert.equal(await access('GET', url, suspended), undefined, url)
    }
  })
})

describe('unverified artists', () => {
  it('can change password, delete the account and register a push token', async () => {
    for (const [method, url] of [
      ['POST', '/api/v1/auth/changed-password'],
      ['DELETE', '/api/v1/auth/delete-account'],
      ['POST', '/api/v1/notifications/fcm-token'],
      ['DELETE', '/api/v1/notifications/fcm-token'],
    ] as const) {
      assert.equal(await access(method, url, unverified), undefined, url)
    }
    assert.equal((await access('GET', '/api/v1/bookings', unverified))?.statusCode, 403)
  })
})

describe('email failures', () => {
  it('do not fail or crash forgot-password', async () => {
    fake(User, 'findOne', async () => ({
      _id: 'a'.repeat(24),
      email: 'a@b.co',
      name: 'A',
      status: AuthStatus.ACTIVE,
      isOtpVerified: true,
    }))
    fake(Otp, 'findOne', async () => null)
    fake(Otp, 'findOneAndUpdate', async () => ({ otp: '123456' }))
    const send = fake(transporter, 'sendMail', async () => {
      throw new Error('SMTP down')
    })

    let unhandled = 0
    const count = () => unhandled++
    process.on('unhandledRejection', count)
    await AuthServices.forgotPassword({ email: 'a@b.co' })
    await new Promise((resolve) => setImmediate(resolve))
    process.off('unhandledRejection', count)

    assert.equal(send.mock.callCount(), 1)
    assert.equal(unhandled, 0)
  })
})

describe('signup', () => {
  it('passes the original error on', async () => {
    fake(User, 'isUserExistByEmail', async () => null)
    fake(mongoose, 'startSession', async () => ({
      startTransaction: () => {},
      inTransaction: () => true,
      abortTransaction: async () => {},
      endSession: () => {},
    }))
    fake(User, 'create', async () => {
      throw new Error('duplicate key')
    })
    await assert.rejects(
      AuthServices.signUp(
        { name: 'A', email: 'a@b.co', password: 'x', role: 'customer' } as any,
        undefined as any
      ),
      /duplicate key/
    )
  })
})

describe('GET /auth/me for an admin', () => {
  it('strips the password hash and 2FA secrets', async () => {
    const aggregate = fake(User, 'aggregate', async () => [{ name: 'Admin' }])
    await AuthServices.getMe({ _id: 'a', role: AuthRoles.ADMIN } as any)
    const stages = aggregate.mock.calls[0]!.arguments[0] as any[]
    assert.deepEqual(stages.at(-1), {
      $project: { passwordHash: 0, twoFactorSecret: 0, twoFactorBackupCodes: 0 },
    })
  })
})
