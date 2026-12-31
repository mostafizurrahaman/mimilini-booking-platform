/**
 * Reproduces three money bugs with the real service functions. Database, Stripe, wallet and
 * notifications are all in-memory fakes. Each test asserts the CORRECT behaviour, so it
 * fails while the bug exists.
 *
 * Run from apps/server:  pnpm exec tsx --test src/app/modules/Booking/__tests__/money-bugs.repro.test.ts
 */
// Must stay the first import: no real database or Stripe key may be reachable.
import './money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import {
  Account,
  ArtistProfile,
  Booking,
  PAYMENT_STATUS,
  PaymentMethod,
  PaymentTransaction,
  Penalty,
  PlatformSettings,
  PromoCode,
  PromoCodeUsage,
} from '@repo/db'
import { stripe } from '@app/libs/stripe'
import { accountServices } from '../../Account/account.services'
import { walletServices } from '../../Wallet/wallet.services'
import { notificationServices } from '../../Notification/notification.services'
import { bookingServices } from '../booking.services'
import { stripeServices } from '../../stripe/stripe.services'
import { processPendingArtistPayouts } from '../../../jobs/booking.jobs'
import { transferArtistPayout } from '../../../libs/artist-payout'
import { isBookingPaidInFull } from '../booking.utils'
import { penaltyServices } from '../../Penalty/penalty.services'
import { chargeBalanceOnce } from '../../../libs/balance-charge'
import { withArtistLock } from '../../../libs/artist-lock'

/** A mongoose query stand-in: chainable, and resolves to `value`. */
const query = (value: any) => {
  const q: any = {
    populate: () => q,
    select: () => q,
    lean: () => q,
    sort: () => q,
    then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail),
    catch: (fail: any) => Promise.resolve(value).catch(fail),
  }
  return q
}
const fake = (target: any, method: string, impl: (...args: any[]) => any) =>
  mock.method(target, method, impl)

const customer: any = { _id: 'cust1', name: 'Rahim', stripeCustomerId: 'cus_fake' }
const artist: any = { _id: 'artist1', name: 'Artist' }
const doc = (data: any) => ({
  _id: 'booking1',
  bookingNumber: 'BK-TEST-0001',
  bookingGroupId: 'GRP-TEST',
  customer: 'cust1',
  artist: 'artist1',
  populated: () => true,
  populate: async () => null,
  save: async () => null,
  ...data,
})

afterEach(() => mock.restoreAll())

describe('1. balance can be charged twice', () => {
  const run = async (balanceStatus: string, source: string) => {
    fake(Booking, 'findOne', () =>
      query(
        doc({
          source,
          status: 'confirmed',
          bookingDate: new Date(Date.now() + 86_400_000),
          startTime: '10:00',
          stripePaymentMethodId: 'pm_fake',
          initialPayment: { status: 'captured', amount: 22 },
          balancePayment: { status: balanceStatus, amount: 88, dueDate: new Date() },
        })
      )
    )
    fake(PaymentMethod, 'findOne', () => query({ stripePaymentMethodId: 'pm_fake' }))
    // Atomic claim as MongoDB would do it: only the statuses named in the filter match
    let stored = balanceStatus
    fake(Booking, 'findOneAndUpdate', async (filter: any, update: any) => {
      if (!filter.$or[0]['balancePayment.status'].$in.includes(stored)) return null
      stored = update.$set['balancePayment.status']
      return {}
    })
    fake(Booking, 'updateOne', async () => null)
    const charges: any[] = []
    // Stripe never answers: we only care how many charges are started
    fake(stripe.paymentIntents, 'create', (...args: any[]) => {
      charges.push(args)
      return new Promise(() => {})
    })
    return charges
  }
  const settle = () => new Promise((r) => setTimeout(r, 100))

  it('control: a quote booking already processing is rejected', async () => {
    const charges = await run('processing', 'quote')
    await assert.rejects(bookingServices.payBalance(customer, 'booking1'), /already being processed/)
    assert.strictEqual(charges.length, 0)
  })

  it('two taps on "Pay balance" must start only one charge', async () => {
    const charges = await run('pending', 'direct')
    bookingServices.payBalance(customer, 'booking1').catch(() => null)
    bookingServices.payBalance(customer, 'booking1').catch(() => null)
    await settle()
    console.log(
      `   charges started: ${charges.length} x $88, idempotency key: ${charges[0]?.[1]?.idempotencyKey ?? 'none'}`
    )
    assert.strictEqual(charges.length, 1)
  })

  it('paying while the auto-charge is running must not charge again', async () => {
    const charges = await run('processing', 'direct')
    bookingServices.payBalance(customer, 'booking1').catch(() => null)
    await settle()
    console.log(`   booking is 'processing', new charges started: ${charges.length}`)
    assert.strictEqual(charges.length, 0)
  })
})

describe('2. no-show payout is sent although the balance was never paid', () => {
  it('a blocked payout must stay blocked when the retry job runs', async () => {
    const booking = doc({
      source: 'direct',
      status: 'no_show_pending',
      customer,
      artist,
      noShowDetails: { reportedBy: 'artist1' },
      initialPayment: { status: 'captured', amount: 22 },
      balancePayment: { status: 'failed', amount: 88 },
      artistNetPayout: 87.54,
      totalBookingPrice: 110,
    })
    const rows: any[] = []
    fake(Booking, 'findById', () => query(booking))
    fake(Booking, 'find', () => query([]))
    fake(Account, 'findOne', () => query({ account: 'acct_fake' }))
    fake(PaymentTransaction, 'findOneAndUpdate', async (filter: any, update: any) => {
      let row = rows.find((r) => r.transactionId === filter.transactionId)
      if (!row) {
        row = { _id: 'txn1', stripeTransferId: null, ...update.$setOnInsert, save: async () => null }
        rows.push(row)
      }
      Object.assign(row, update.$set)
      return row
    })
    fake(PaymentTransaction, 'find', () =>
      query(rows.filter((r) => r.status === PAYMENT_STATUS.PENDING && !r.stripeTransferId && r.artistNetShare > 0))
    )
    fake(PaymentTransaction, 'findOne', () => query(rows.find((r) => r.status === PAYMENT_STATUS.PENDING)))
    fake(notificationServices, 'sendNotification', async () => null)
    fake(stripe.balance, 'retrieve', async () => ({
      available: [{ currency: 'aud', amount: 1_000_000 }],
    }))
    const transfers: number[] = []
    fake(stripe.transfers, 'list', async () => ({ data: [] }))
    fake(stripe.transfers, 'create', async (params: any) => {
      transfers.push(params.amount / 100)
      return { id: 'tr_fake' }
    })

    await bookingServices.verifyCustomerNoShow({ _id: 'admin1' } as any, 'booking1', {
      isApproved: true,
    })
    console.log(`   after admin approval: ${rows[0].status}, "${rows[0].failureReason}"`)
    assert.strictEqual(transfers.length, 0)

    await processPendingArtistPayouts()
    console.log(
      `   after retry job: ${rows[0].status}, sent $${transfers[0] ?? 0}; customer paid only $22`
    )
    assert.strictEqual(transfers.length, 0)

    // Once the balance is collected, the same row is paid
    booking.balancePayment.status = 'captured'
    await processPendingArtistPayouts()
    assert.deepStrictEqual(transfers, [87.54])
  })
})

describe('3. a declined deposit loses the 1-hour retry window', () => {
  it('the Stripe webhook must leave the booking open for another card', async () => {
    const booking = doc({
      source: 'direct',
      status: 'accepted',
      servicePrice: 100,
      travelFee: 10,
      platformCreditApplied: 0,
      stripePaymentMethodId: 'pm_fake',
      initialPayment: { status: 'failed', amount: 22, dueDate: new Date(Date.now() + 3_600_000) },
      balancePayment: { status: 'pending', amount: 88 },
    })
    fake(Booking, 'findById', () => query(booking))
    fake(Booking, 'findOne', () => query(booking))
    fake(ArtistProfile, 'findOne', () => query({ isGstRegistered: false }))
    fake(PlatformSettings, 'getSettings', async () => ({ platformPercentage: 20, gstPercentage: 10 }))
    fake(PaymentMethod, 'findOne', () => query({ stripePaymentMethodId: 'pm_fake' }))
    fake(PaymentTransaction, 'findOneAndUpdate', async () => null)
    fake(PromoCode, 'findByIdAndUpdate', async () => null)
    fake(PromoCodeUsage, 'deleteOne', async () => null)
    fake(walletServices, 'getMyWallet', async () => ({ balance: 0 }))

    let sent: any
    fake(stripe.paymentIntents, 'create', async (params: any) => {
      sent = params
      throw new Error('Your card was declined.')
    })

    await assert.rejects(
      bookingServices.confirmBookingPayment(customer, 'booking1', {}),
      /declined/
    )
    console.log(`   after decline: ${booking.status} (retry window open)`)

    // What Stripe then delivers for that same charge
    await stripeServices.listenStripeEventsForPlatformAccount({
      type: 'payment_intent.payment_failed',
      data: { object: { id: 'pi_fake', metadata: sent.metadata } },
    } as any)
    console.log(`   after webhook: ${booking.status}`)

    await bookingServices
      .confirmBookingPayment(customer, 'booking1', {})
      .catch((e) => console.log(`   retry with another card: ${e.message}`))
    assert.strictEqual(booking.status, 'accepted')
  })

  it('control: a quick booking that fails authentication is still cancelled', async () => {
    const booking = doc({
      status: 'requested',
      isQuickBooking: true,
      platformCreditApplied: 0,
      initialPayment: { status: 'pending', amount: 22 },
    })
    fake(Booking, 'findOne', () => query(booking))
    fake(PaymentTransaction, 'findOneAndUpdate', async () => null)
    await stripeServices.listenStripeEventsForPlatformAccount({
      type: 'payment_intent.payment_failed',
      data: {
        object: { id: 'pi_fake', metadata: { bookingNumber: 'BK-TEST-0001', type: 'INITIAL_20' } },
      },
    } as any)
    assert.strictEqual(booking.status, 'cancelled')
  })
})

describe('4. a declined early balance payment', () => {
  const fail = async (balance: any) => {
    const booking = doc({ status: 'confirmed', balancePayment: balance, initialPayment: {} })
    fake(Booking, 'findOne', () => query(booking))
    fake(PaymentTransaction, 'findOneAndUpdate', async () => null)
    await stripeServices.listenStripeEventsForPlatformAccount({
      type: 'payment_intent.payment_failed',
      data: {
        object: { id: 'pi_fake', metadata: { bookingNumber: 'BK-TEST-0001', type: 'BALANCE_80' } },
      },
    } as any)
    return booking.balancePayment
  }

  it('must not be turned into "failed" by the webhook', async () => {
    const balance = await fail({ status: 'pending', amount: 88 })
    assert.strictEqual(balance.status, 'pending')
    assert.strictEqual(balance.rectificationDeadline, undefined)
  })

  it('control: a balance the app marked failed gets its deadline', async () => {
    const balance = await fail({ status: 'failed', amount: 88 })
    assert.ok(balance.rectificationDeadline)
  })
})

describe('5. an artist payout is sent once', () => {
  const payout = {
    txnId: 'TXN-BK-TEST-0001-SIGN-PAYOUT',
    bookingId: 'booking1',
    amount: 87.54,
    destination: 'acct_fake',
  }
  const stripeFake = () => {
    const held: any[] = []
    fake(stripe.transfers, 'list', async () => ({ data: held }))
    fake(stripe.transfers, 'create', async (params: any) => {
      held.push({ id: `tr_${held.length + 1}`, reversed: false, ...params })
      return held[held.length - 1]
    })
    return held
  }

  it('two requests at once make one transfer', async () => {
    const held = stripeFake()
    const [a, b] = await Promise.all([transferArtistPayout(payout), transferArtistPayout(payout)])
    assert.strictEqual(held.length, 1)
    assert.strictEqual(a.id, b.id)
  })

  it('a retry after the record was lost finds the transfer at Stripe', async () => {
    const held = stripeFake()
    await transferArtistPayout(payout)
    const again = await transferArtistPayout(payout)
    assert.strictEqual(held.length, 1)
    assert.strictEqual(again.id, 'tr_1')
  })
})

describe('6. invoice says PAID IN FULL only when money was taken', () => {
  const booking = (status: string, amount: number) => ({
    initialPayment: { status, amount },
    balancePayment: { status: 'captured', amount: 0 },
  })

  it('unpaid request with a tiny card part is not paid', () => {
    assert.strictEqual(isBookingPaidInFull(booking('pending', 0.8)), false)
  })

  it('charged up front, or fully covered by credit, is paid', () => {
    assert.strictEqual(isBookingPaidInFull(booking('captured', 0.8)), true)
    assert.strictEqual(isBookingPaidInFull(booking('pending', 0)), true)
  })
})

describe('7. "Confirm payment" tapped twice', () => {
  it('only one request reaches the booking', async () => {
    let reads = 0
    fake(Booking, 'findById', () => {
      reads++
      return query(new Promise(() => {}))
    })
    bookingServices.confirmBookingPayment(customer, 'booking7', {}).catch(() => null)
    await assert.rejects(
      bookingServices.confirmBookingPayment(customer, 'booking7', {}),
      /already being processed/
    )
    assert.strictEqual(reads, 1)
  })
})

describe('8. "client did not show" tapped twice', () => {
  it('charges the balance once', async () => {
    fake(Booking, 'findById', () =>
      query(
        doc({
          status: 'confirmed',
          artist,
          customer,
          bookingDate: new Date(Date.now() - 2 * 86_400_000),
          startTime: '10:00',
          stripePaymentMethodId: 'pm_fake',
          initialPayment: { status: 'captured', amount: 22 },
          balancePayment: { status: 'pending', amount: 88 },
        })
      )
    )
    let stored = 'pending'
    fake(Booking, 'findOneAndUpdate', async (filter: any) => {
      if (filter['balancePayment.status'] !== stored) return null
      stored = 'processing'
      return {}
    })
    let charges = 0
    fake(stripe.paymentIntents, 'create', async () => {
      charges++
      return { status: 'succeeded', id: 'pi_fake' }
    })
    fake(notificationServices, 'sendNotification', async () => null)
    await Promise.all([
      bookingServices.reportCustomerNoShow(artist, 'booking8'),
      bookingServices.reportCustomerNoShow(artist, 'booking8'),
    ])
    assert.strictEqual(charges, 1)
  })
})

describe('9. booking timeline', () => {
  it('is refused to a stranger', async () => {
    fake(Booking, 'findOne', () => query({ customer: 'cust1', artist: 'artist1' }))
    await assert.rejects(
      bookingServices.getBookingTimeline('BK-TEST-0001', { _id: 'stranger', role: 'customer' } as any),
      /Access denied/
    )
  })
})

describe('10. cancel while a payment is running', () => {
  it('is refused', async () => {
    fake(Booking, 'findById', () =>
      query(
        doc({ status: 'confirmed', customer, artist, balancePayment: { status: 'processing', paidAt: new Date() } })
      )
    )
    await assert.rejects(
      bookingServices.customerCancelBooking(customer, 'booking10', 'changed my mind'),
      /payment is being processed/
    )
  })
})

describe('11. a balance Stripe already has is not charged again', () => {
  it('returns the earlier charge', async () => {
    fake(stripe.paymentIntents, 'list', async () => ({
      data: [
        {
          id: 'pi_earlier',
          status: 'succeeded',
          metadata: { bookingNumber: 'BK-TEST-0001', type: 'NO_SHOW_BALANCE_CAPTURE' },
        },
      ],
    }))
    const create = fake(stripe.paymentIntents, 'create', async () => ({ id: 'pi_new' }))
    const intent = await chargeBalanceOnce({
      amount: 8800,
      currency: 'aud',
      customer: 'cus_fake',
      metadata: { bookingNumber: 'BK-TEST-0001' },
    })
    assert.strictEqual(intent.id, 'pi_earlier')
    assert.strictEqual(create.mock.callCount(), 0)
  })
})

describe('12. penalty checkout', () => {
  it('reuses the open session instead of opening a second one', async () => {
    fake(Penalty, 'findById', async () => ({
      artist: 'artist1',
      status: 'PENDING',
      stripeCheckoutSessionId: 'cs_open',
      timeframeTier: 'within48Hours',
      toObject: () => ({}),
    }))
    fake(stripe.checkout.sessions, 'retrieve', async () => ({
      id: 'cs_open',
      status: 'open',
      url: 'https://checkout.test',
    }))
    const create = fake(stripe.checkout.sessions, 'create', async () => ({ id: 'cs_new' }))
    const result = await penaltyServices.createPenaltyCheckoutSession(artist, 'penalty1')
    assert.strictEqual(result.sessionId, 'cs_open')
    assert.strictEqual(create.mock.callCount(), 0)
  })
})

describe('13. client cancel after the appointment started', () => {
  it('is refused', async () => {
    fake(Booking, 'findById', () =>
      query(
        doc({
          status: 'confirmed',
          customer,
          artist,
          bookingDate: new Date(Date.now() - 2 * 86_400_000),
          startTime: '10:00',
          initialPayment: { status: 'captured', amount: 22 },
          balancePayment: { status: 'captured', amount: 88 },
        })
      )
    )
    await assert.rejects(
      bookingServices.customerCancelBooking(customer, 'booking13', 'want my money back'),
      /already started/
    )
  })
})

describe('14. decline tapped twice', () => {
  it('does not restore credit for the second tap', async () => {
    fake(Booking, 'findById', () =>
      query(doc({ status: 'requested', customer: customer._id, artist: artist._id, platformCreditApplied: 50 }))
    )
    fake(Booking, 'findOneAndUpdate', async () => null)
    const credit = fake(walletServices, 'creditUserWallet', async () => null)
    await assert.rejects(
      bookingServices.declineBooking(artist, 'booking1', 'busy'),
      /already been handled/
    )
    assert.strictEqual(credit.mock.callCount(), 0)
  })
})

describe('15. reschedule without a paid deposit', () => {
  it('is refused for the professional too', async () => {
    fake(Booking, 'findById', () =>
      query(
        doc({
          status: 'requested',
          customer: customer._id,
          artist: artist._id,
          bookingDate: new Date(Date.now() + 5 * 86_400_000),
          startTime: '10:00',
          initialPayment: { status: 'pending' },
        })
      )
    )
    await assert.rejects(
      bookingServices.requestReschedule(artist, 'booking1', {
        newDate: '2027-02-01',
        newStartTime: '10:00',
      } as any),
      /deposit payment must be confirmed/
    )
  })
})

describe('16. two requests for one professional', () => {
  it('run one after the other', async () => {
    const order: string[] = []
    const task = (name: string) => async () => {
      order.push(`${name} start`)
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push(`${name} end`)
    }
    await Promise.all([withArtistLock('a1', task('first')), withArtistLock('a1', task('second'))])
    assert.deepStrictEqual(order, ['first start', 'first end', 'second start', 'second end'])
  })
})

// A real mongoose document: only it shows which fields save() would actually write
describe('17. a failed charge leaves no paidAt behind', () => {
  const hydrated = (data: any) => {
    data.balancePayment.paidAt = null // as stored after an earlier failure
    const booking: any = Booking.hydrate({
      _id: '64b000000000000000000001',
      bookingNumber: 'BK-TEST-0001',
      customer: '64b000000000000000000002',
      artist: '64b000000000000000000003',
      source: 'direct',
      startTime: '10:00',
      stripePaymentMethodId: 'pm_fake',
      initialPayment: { status: 'captured', amount: 22 },
      ...data,
    })
    // What MongoDB would hold: the claim writes it, save() writes only what changed
    const stored: any = {
      'balancePayment.status': booking.balancePayment.status,
      'balancePayment.paidAt': null,
    }
    booking.save = async () => Object.assign(stored, booking.getChanges().$set)
    fake(Booking, 'findOneAndUpdate', async (_filter: any, update: any) => {
      Object.assign(stored, update.$set)
      return { balancePayment: { paidAt: stored['balancePayment.paidAt'] } }
    })
    fake(stripe.paymentIntents, 'create', async () => {
      throw new Error('Card declined')
    })
    return { booking, stored }
  }

  it('second failed "Pay balance" attempt', async () => {
    const { booking, stored } = hydrated({
      status: 'confirmed',
      bookingDate: new Date(Date.now() + 86_400_000),
      balancePayment: {
        status: 'failed',
        amount: 88,
        dueDate: new Date(),
        rectificationDeadline: new Date(Date.now() + 3_600_000),
      },
    })
    fake(Booking, 'findOne', () => query(booking))
    fake(PaymentMethod, 'findOne', () => query({ stripePaymentMethodId: 'pm_fake' }))

    await assert.rejects(bookingServices.payBalance(customer, 'booking17'), /Card declined/)
    assert.strictEqual(stored['balancePayment.status'], 'failed')
    assert.strictEqual(stored['balancePayment.paidAt'], null)
  })

  it('declined charge while reporting a no-show', async () => {
    const { booking, stored } = hydrated({
      status: 'confirmed',
      bookingDate: new Date(Date.now() - 2 * 86_400_000),
      balancePayment: { status: 'pending', amount: 88 },
    })
    fake(Booking, 'findById', () => query(booking))
    fake(notificationServices, 'sendNotification', async () => null)

    await bookingServices
      .reportCustomerNoShow({ _id: '64b000000000000000000003' } as any, 'booking17b')
      .catch(() => null)
    assert.strictEqual(stored['balancePayment.status'], 'pending')
    assert.strictEqual(stored['balancePayment.paidAt'], null)
  })
})

describe('18. "Manage Account" for an active Stripe account', () => {
  it('returns the Stripe dashboard link', async () => {
    fake(ArtistProfile, 'findOne', () => query({ _id: 'profile1' }))
    fake(Account, 'findOne', () => query({ account: 'acct_fake', status: 'active' }))
    fake(stripe.accounts, 'createLoginLink', async (id: string) => ({
      url: `https://connect.stripe.com/express/${id}`,
    }))

    const result = await accountServices.connectStripeAccount({
      _id: 'artist1',
      isProfileCompleted: true,
    } as any)
    assert.strictEqual(result.url, 'https://connect.stripe.com/express/acct_fake')
  })
})
