/** A deposit or balance that succeeds after its booking closed. Everything is faked. */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking } from '@repo/db'
import { stripe } from '@app/libs/stripe'
import { stripeServices } from '../stripe.services'

afterEach(() => mock.restoreAll())

const deliver = async (type: string, extra: any) => {
  const booking: any = {
    _id: 'booking1',
    status: 'cancelled',
    source: 'direct',
    initialPayment: { status: 'pending' },
    balancePayment: { status: 'pending' },
    save: mock.fn(async () => null),
    ...extra,
  }
  mock.method(Booking, 'findOne', async () => booking)
  const refund = mock.method(stripe.refunds, 'create', async () => ({}) as any)
  await stripeServices.listenStripeEventsForPlatformAccount({
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_1', metadata: { bookingNumber: 'BK-TEST-0001', type } } },
  } as any)
  return [refund.mock.callCount(), booking.save.mock.callCount()]
}

describe('late success on a closed booking', () => {
  for (const source of ['direct', 'quote']) {
    for (const type of ['INITIAL_20', 'BALANCE_80']) {
      it(`refunds an uncounted ${type} (${source})`, async () => {
        assert.deepStrictEqual(await deliver(type, { source }), [1, 0])
      })
    }
  }

  it('leaves a deposit the cancellation already counted', async () => {
    for (const status of ['captured', 'refunded']) {
      assert.deepStrictEqual(await deliver('INITIAL_20', { initialPayment: { status } }), [0, 0])
      mock.restoreAll()
    }
  })
})
