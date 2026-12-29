/** Late Stripe failure and cancel events. Everything is faked: no real database or Stripe. */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking, PaymentTransaction, WalletLedger } from '@repo/db'
import { walletServices } from '../../Wallet/wallet.services'
import { stripeServices } from '../stripe.services'

afterEach(() => mock.restoreAll())

const quickBooking = (extra: any = {}) => ({
  _id: 'booking1',
  bookingNumber: 'BK-TEST-0001',
  customer: 'customer1',
  status: 'requested',
  source: 'direct',
  isQuickBooking: true,
  platformCreditApplied: 50,
  initialPayment: { status: 'pending', stripePaymentIntentId: 'pi_1' },
  balancePayment: { status: 'pending', amount: 800 },
  save: mock.fn(async (): Promise<null> => null),
  ...extra,
})

const deliver = async (
  event: 'canceled' | 'payment_failed',
  booking: any,
  { type = 'INITIAL_20', id = 'pi_1', restored = false } = {}
) => {
  mock.method(Booking, 'findOne', async () => booking)
  mock.method(WalletLedger, 'findOne', async () => (restored ? {} : null))
  const credit = mock.method(walletServices, 'rollbackDebit', async () => null)
  const txn = mock.method(PaymentTransaction, 'findOneAndUpdate', async () => null)
  await stripeServices.listenStripeEventsForPlatformAccount({
    type: `payment_intent.${event}`,
    data: { object: { id, metadata: { bookingNumber: 'BK-TEST-0001', type } } },
  } as any)
  return {
    credits: credit.mock.callCount(),
    saves: booking.save.mock.callCount(),
    txns: txn.mock.calls.map((c) => c.arguments[0] as any),
  }
}

for (const event of ['canceled', 'payment_failed'] as const) {
  describe(`payment_intent.${event}`, () => {
    it('cancels an unpaid quick booking and returns its credit once', async () => {
      const r = await deliver(event, quickBooking())
      assert.deepStrictEqual([r.saves, r.credits], [1, 1])
    })

    const untouched: Array<[string, any, any?]> = [
      ['cancelled', { status: 'cancelled' }],
      ['declined', { status: 'declined' }],
      ['completed', { status: 'completed' }],
      ['confirmed', { status: 'confirmed' }],
      ['accepted', { status: 'accepted' }],
      ['paid', { initialPayment: { status: 'captured' } }],
      ['refunded', { initialPayment: { status: 'refunded' } }],
      ['on a newer attempt', {}, { id: 'pi_old' }],
    ]
    for (const [name, extra, options] of untouched) {
      it(`leaves a booking that is ${name} alone`, async () => {
        const r = await deliver(event, quickBooking(extra), options)
        assert.deepStrictEqual([r.credits, r.saves], [0, 0])
      })
    }

    it('returns no credit when another event got there first', async () => {
      // The save is conditional on the booking still being unpaid in the database
      const booking: any = quickBooking({
        save: mock.fn(async () => {
          throw Object.assign(new Error('changed'), { name: 'DocumentNotFoundError' })
        }),
      })
      assert.strictEqual((await deliver(event, booking)).credits, 0)
      assert.strictEqual(booking.$where.status, 'requested')
    })

    it('returns no credit that was already returned', async () => {
      assert.strictEqual((await deliver(event, quickBooking(), { restored: true })).credits, 0)
    })
  })
}

describe('balance intent events', () => {
  it('a canceled balance attempt does not cancel the booking', async () => {
    const booking = quickBooking({ status: 'confirmed' })
    const r = await deliver('canceled', booking, { type: 'BALANCE_80' })
    assert.deepStrictEqual([r.credits, r.saves], [0, 0])
    assert.ok(r.txns[0].status.$nin.includes('SUCCEEDED'))
  })

  for (const status of ['cancelled', 'completed']) {
    it(`a late failure does not touch a ${status} booking`, async () => {
      const booking = quickBooking({ status, balancePayment: { status: 'failed' } })
      const r = await deliver('payment_failed', booking, { type: 'BALANCE_80' })
      assert.deepStrictEqual([r.saves, r.txns.length], [0, 0])
    })
  }
})
