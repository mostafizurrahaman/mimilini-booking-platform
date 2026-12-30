/** Module check of 29 Dec: promo funding and limits, permissions, timeline and payout texts. */
// Must stay the first import: no real database or Stripe key may be reachable.
import './money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import {
  ArtistProfile,
  Booking,
  BookingHistory,
  DISCOUNT_STATUS,
  DISCOUNT_TYPES,
  PaymentMethod,
  PaymentTransaction,
  PlatformSettings,
  PromoCode,
  PromoCodeUsage,
} from '@repo/db'
import { stripe } from '@app/libs/stripe'
import { walletServices } from '../../Wallet/wallet.services'
import { notificationServices } from '../../Notification/notification.services'
import { bookingServices } from '../booking.services'
import { findBookingPromo } from '../../PromoCode/promo-code.booking'
import {
  artistFundedDiscount,
  calculateBookingBreakdown,
  hideAdminNotes,
  lateCancellationCredit,
} from '../booking.utils'
import { generateAndSaveCreditNotePdf } from '../booking.pdf.generator'
import { verifyArtistNoShow } from '../../Quote/quote.cancellation'
import {
  processExpiredRectificationCancellations,
  processExpiredRescheduleRequests,
  processPendingArtistPayouts,
} from '../../../jobs/booking.jobs'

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

const ARTIST = '6650000000000000000000a1'
const OTHER_ARTIST = '6650000000000000000000a2'
const customer: any = { _id: 'cust1', name: 'Rahim', stripeCustomerId: 'cus_fake', role: 'customer' }

const promo = (data: any = {}): any => ({
  _id: 'promo1',
  promoCode: 'FREE',
  author: ARTIST,
  isAdminOffer: false,
  status: DISCOUNT_STATUS.ACTIVE,
  startDate: new Date(Date.now() - 86_400_000),
  endDate: new Date(Date.now() + 86_400_000),
  minBookingValue: 0,
  usageLimit: 1,
  usageCount: 0,
  discountType: DISCOUNT_TYPES.PERCENTAGE,
  discountValue: 20,
  ...data,
})

afterEach(() => mock.restoreAll())

describe('who pays for a promo code', () => {
  const price = (promoCode: any) => calculateBookingBreakdown({ servicePrice: 1000, promoCode })

  it('takes a professional own code out of their payout', () => {
    const own = price(promo())
    const admin = price(promo({ isAdminOffer: true }))
    assert.strictEqual(own.totalBookingPrice, 800)
    assert.strictEqual(admin.totalBookingPrice, 800)
    assert.strictEqual(own.totalPlatformEarnings, 220)
    assert.strictEqual(own.artistNetPayout, Math.round((admin.artistNetPayout - 200) * 100) / 100)
  })

  it('pays nothing and charges no commission on a free booking from an own code', () => {
    const free = price(promo({ discountValue: 100 }))
    assert.strictEqual(free.totalBookingPrice, 0)
    assert.strictEqual(free.artistNetPayout, 0)
    assert.strictEqual(free.totalPlatformEarnings, 0)
  })

  it('reads the funded part back from a saved booking, and nothing for old or admin ones', () => {
    const saved = (b: any) => ({ ...b, gstAmount: b.serviceGst })
    assert.strictEqual(artistFundedDiscount(saved(price(promo()))), 200)
    assert.strictEqual(artistFundedDiscount(saved(price(promo({ isAdminOffer: true })))), 0)
  })

  it("does not find another professional's code", async () => {
    const stored = promo({ author: OTHER_ARTIST })
    fake(PromoCode, 'findOne', (filter: any) =>
      query(
        filter.isAdminOffer === stored.isAdminOffer &&
          (!filter.author || filter.author === stored.author)
          ? stored
          : null
      )
    )
    assert.strictEqual(await findBookingPromo('free', ARTIST), null)
    assert.strictEqual(await findBookingPromo('free', OTHER_ARTIST), stored)
  })
})

describe('promo use is held before the deposit is charged', () => {
  const run = async (options: { slotFree: boolean; cardOk: boolean; author?: string }) => {
    const calls: string[] = []
    const booking: any = {
      _id: 'booking1',
      bookingNumber: 'BK-TEST-0001',
      customer: 'cust1',
      artist: ARTIST,
      status: 'accepted',
      servicePrice: 100,
      travelFee: 0,
      platformCreditApplied: 0,
      discountAmount: 20,
      promoCode: 'promo1',
      stripePaymentMethodId: 'pm_fake',
      initialPayment: { status: 'failed', amount: 16, dueDate: new Date(Date.now() + 3_600_000) },
      balancePayment: { status: 'pending', amount: 64 },
      populated: () => true,
      save: async () => null,
    }
    fake(Booking, 'findById', () => query(booking))
    fake(ArtistProfile, 'findOne', () => query({ isGstRegistered: false }))
    fake(PlatformSettings, 'getSettings', async () => ({ platformPercentage: 20, gstPercentage: 10 }))
    fake(PaymentMethod, 'findOne', () => query({ stripePaymentMethodId: 'pm_fake' }))
    fake(PromoCode, 'findById', () => query(promo({ author: options.author || ARTIST })))
    fake(PromoCode, 'findOneAndUpdate', async () => {
      calls.push('take')
      return options.slotFree ? {} : null
    })
    fake(PromoCode, 'updateOne', async () => calls.push('return'))
    fake(PromoCodeUsage, 'findOne', () => query(null))
    fake(walletServices, 'getMyWallet', async () => ({ balance: 0 }))
    fake(stripe.paymentIntents, 'create', async (params: any) => {
      calls.push(`charge ${params.amount}`)
      throw new Error(options.cardOk ? 'stop after the charge' : 'Your card was declined.')
    })
    await assert.rejects(bookingServices.confirmBookingPayment(customer, 'booking1', {}))
    return calls
  }

  it('gives the use back when the card is declined', async () => {
    assert.deepStrictEqual(await run({ slotFree: true, cardOk: false }), [
      'take',
      'charge 1600',
      'return',
    ])
  })

  it('charges the full price once the limit is used up', async () => {
    assert.deepStrictEqual(await run({ slotFree: false, cardOk: true }), ['take', 'charge 2000'])
  })

  it("ignores another professional's code saved on an old request", async () => {
    assert.deepStrictEqual(
      await run({ slotFree: true, cardOk: true, author: OTHER_ARTIST }),
      ['charge 2000']
    )
  })
})

describe('non-payment cancellation', () => {
  it('gives the promo code back', async () => {
    const booking: any = {
      _id: 'booking1',
      bookingNumber: 'BK-TEST-0001',
      customer: 'cust1',
      artist: ARTIST,
      promoCode: 'promo1',
      discountAmount: 20,
      platformCreditApplied: 0,
      initialPayment: { status: 'captured', amount: 16 },
      stripeInitialFee: 0.56,
    }
    const calls: any[] = []
    // retryFailedQuoteBalances looks up quote bookings first
    let first = true
    fake(Booking, 'find', () => {
      const value = first ? [] : [booking]
      first = false
      return query(value)
    })
    fake(Booking, 'findOneAndUpdate', async () => booking)
    fake(Booking, 'updateOne', async () => null)
    fake(walletServices, 'creditUserWallet', async () => null)
    fake(PromoCode, 'updateOne', async () => calls.push('count down'))
    fake(PromoCodeUsage, 'deleteOne', async (filter: any) => calls.push(filter))
    fake(BookingHistory, 'create', async () => null)
    fake(notificationServices, 'sendNotification', async () => null)

    await processExpiredRectificationCancellations()
    assert.deepStrictEqual(calls, ['count down', { promoCode: 'promo1', user: 'cust1' }])
  })
})

describe('after the appointment has started', () => {
  for (const source of ['direct', 'quote']) {
    it(`the professional cannot cancel a ${source} booking`, async () => {
      fake(Booking, 'findById', () =>
        query({
          source,
          status: 'confirmed',
          artist: { _id: ARTIST },
          customer: { _id: 'cust1' },
          bookingDate: new Date(Date.now() - 2 * 86_400_000),
          startTime: '10:00',
          initialPayment: { status: 'captured', amount: 22 },
          balancePayment: { status: 'captured', amount: 88 },
        })
      )
      await assert.rejects(
        bookingServices.artistCancelBooking(
          { _id: ARTIST, role: 'artist' } as any,
          'booking1',
          'too late'
        ),
        /already started/
      )
    })
  }
})

describe('admin notes', () => {
  const data = [{ adminNotes: 'fraud?', noShowDetails: { adminNotes: 'x', reason: 'r' } }]
  it('are removed for a client or professional', () => {
    for (const role of ['customer', 'artist']) {
      assert.deepStrictEqual(hideAdminNotes(data, role), [{ noShowDetails: { reason: 'r' } }])
    }
  })
  it('stay for an admin', () => {
    assert.strictEqual(hideAdminNotes(data, 'admin'), data)
  })
})

describe('credit note only when something goes back', () => {
  const generate = async (booking: any) => {
    fake(Booking, 'findById', () => query(booking))
    return generateAndSaveCreditNotePdf('booking1')
  }
  const unpaid = { initialPayment: { status: 'pending', amount: 22 }, balancePayment: {} }

  it('none for an unpaid decline or a verified no-show', async () => {
    assert.strictEqual(await generate({ status: 'declined', ...unpaid }), null)
    assert.strictEqual(
      await generate({
        status: 'no_show',
        initialPayment: { status: 'captured', amount: 22 },
        balancePayment: { status: 'captured', amount: 88 },
      }),
      null
    )
  })
})

describe('timeline text for steps that happened on their own', () => {
  const view = async (row: any, role: 'customer' | 'artist', booking: any = {}) => {
    const chain: any = { sort: () => chain, populate: () => chain, lean: async () => [row] }
    mock.method(BookingHistory, 'find', () => chain)
    const [item] = (await bookingServices.getBookingTimelineFromHistory(
      { _id: 'booking1', customer: 'cust1', artist: 'artist1', ...booking },
      { _id: role === 'customer' ? 'cust1' : 'artist1', role }
    )) as any[]
    return `${item.title} | ${item.description}`
  }

  it('does not say the professional declined an expired request', async () => {
    const row = {
      milestone: 'declined',
      title: 'Booking Request Expired',
      description: 'Auto-declined: Professional did not accept the request within the 24-hour window',
      performedByRole: 'system',
      artistDescription: "You declined Customer's booking request",
    }
    const text = await view(row, 'artist')
    assert.match(text, /expired/i)
    assert.doesNotMatch(text, /declined/i)
  })

  it('does not say anyone requested an expired reschedule', async () => {
    const row = {
      milestone: 'rescheduled',
      title: 'Reschedule Request Expired',
      description: 'Reschedule request expired. Original appointment remains in place.',
      performedByRole: 'system',
      customerTitle: 'Reschedule Requested by Professional',
      artistTitle: 'You Requested Reschedule',
    }
    for (const role of ['customer', 'artist'] as const) {
      assert.match(await view(row, role), /^Reschedule Request Expired/)
    }
  })

  it('claims a payout only once it has been transferred', async () => {
    const row = {
      milestone: 'booking_closed',
      title: 'Booking Closed',
      artistDescription: 'Customer verified and signed off on the service; payout released',
    }
    const signed = { artistNetPayout: 500, completionDetails: { signedAt: new Date() } }
    assert.match(await view(row, 'artist', signed), /payout pending/)
    const sent = { completionDetails: { signedAt: new Date(), payoutTransferredAt: new Date() } }
    assert.match(await view(row, 'artist', sent), /payout released/)
  })
})

describe('a reschedule left on a closed booking', () => {
  it('is closed without telling anyone the appointment remains', async () => {
    const booking = {
      _id: 'booking1',
      status: 'cancelled',
      rescheduleRequest: { status: 'pending', createdAt: new Date() },
    }
    let saved: any
    fake(Booking, 'find', () => query([booking]))
    fake(Booking, 'updateOne', async (_filter: any, update: any) => (saved = update.$set))
    const notify = fake(notificationServices, 'sendNotification', async () => null)
    await processExpiredRescheduleRequests()
    assert.strictEqual(saved['rescheduleRequest.status'], 'declined')
    assert.strictEqual(notify.mock.callCount(), 0)
  })
})

describe('no-show', () => {
  it('records the balance charged with the report', async () => {
    const booking: any = {
      _id: 'booking1',
      bookingNumber: 'BK-TEST-0001',
      customer: { _id: 'cust1' },
      artist: { _id: ARTIST },
      status: 'confirmed',
      bookingDate: new Date(Date.now() - 2 * 86_400_000),
      startTime: '10:00',
      stripePaymentMethodId: 'pm_fake',
      artistNetPayout: 70,
      initialPayment: { status: 'captured', amount: 22 },
      balancePayment: { status: 'pending', amount: 88 },
      save: async () => null,
    }
    let txn: any
    const milestones: string[] = []
    fake(Booking, 'findById', () => query(booking))
    fake(Booking, 'findOneAndUpdate', async () => booking)
    fake(stripe.paymentIntents, 'list', async () => ({ data: [] }))
    fake(stripe.paymentIntents, 'search', async () => ({ data: [] }))
    fake(stripe.paymentIntents, 'create', async () => ({ id: 'pi_1', status: 'succeeded' }))
    fake(PaymentTransaction, 'findOneAndUpdate', async (_f: any, update: any) => (txn = update.$set))
    fake(BookingHistory, 'create', async (row: any) => milestones.push(row.milestone))
    fake(notificationServices, 'sendNotification', async () => null)
    // The documents are best effort: let them find nothing
    booking.artistStripeInvoiceId = 'in_1'
    booking.artistStripeInvoiceUrl = 'https://example.test/i'
    booking.artistStripeInvoicePdf = 'https://example.test/i.pdf'
    let loaded = false
    mock.method(Booking, 'findById', () => {
      const value = loaded ? null : booking
      loaded = true
      return query(value)
    })

    await bookingServices.reportCustomerNoShow({ _id: ARTIST } as any, 'booking1')
    assert.strictEqual(txn.transactionId, 'TXN-BK-TEST-0001-02')
    assert.strictEqual(txn.amount, 88)
    assert.strictEqual(txn.status, 'SUCCEEDED')
    assert.deepStrictEqual(milestones, ['payment_completed', 'no_show_reported'])
  })

  it('tells both sides when a professional no-show report is rejected', async () => {
    const booking = {
      _id: 'booking1',
      bookingNumber: 'BK-TEST-0001',
      customer: 'cust1',
      artist: ARTIST,
      status: 'no_show_pending',
      noShowDetails: { reportedBy: 'cust1' },
      save: async () => null,
    }
    const told: string[] = []
    fake(Booking, 'findById', () => query(booking))
    fake(BookingHistory, 'create', async () => null)
    fake(notificationServices, 'sendNotification', async (n: any) => told.push(n.recipient))
    await verifyArtistNoShow({ _id: 'admin1' } as any, 'booking1', { isApproved: false })
    assert.deepStrictEqual(told, ['cust1', ARTIST])
  })
})

describe('no-show handled before it was written to the history', () => {
  const timeline = async (rows: any[], noShowDetails: any) => {
    const chain: any = { sort: () => chain, populate: () => chain, lean: async () => rows }
    mock.method(BookingHistory, 'find', () => chain)
    const items = (await bookingServices.getBookingTimelineFromHistory(
      { _id: 'booking1', customer: 'cust1', artist: ARTIST, noShowDetails },
      { _id: 'cust1', role: 'customer' }
    )) as any[]
    return items.map((item) => item.milestone)
  }
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 29, hour))
  const details = { reportedBy: ARTIST, reportedAt: at(2), verifiedAt: at(4), isApproved: true }
  const paid = { milestone: 'payment_completed', title: 'Deposit Paid', createdAt: at(1) }
  const later = { milestone: 'payment_completed', title: 'Advance released', createdAt: at(3) }

  it('shows the report and the decision in date order', async () => {
    assert.deepStrictEqual(await timeline([paid, later], details), [
      'payment_completed',
      'no_show_reported',
      'payment_completed',
      'no_show_verified',
    ])
  })

  it('does not repeat entries that were saved', async () => {
    const saved = [
      { milestone: 'no_show_reported', title: 'Client No-Show Reported', createdAt: at(2) },
      { milestone: 'no_show_verified', title: 'No-Show Claim Approved', createdAt: at(4) },
    ]
    assert.strictEqual((await timeline(saved, details)).length, 2)
  })
})

describe('queued sign-off payout for a quote booking', () => {
  const queue = async (advanceStatus: string) => {
    const booking = {
      _id: 'booking1',
      bookingNumber: 'BK-TEST-0001',
      source: 'quote',
      artistNetPayout: 766.5,
      stripeAdvanceFee: 13.5,
      advancePayment: { amount: 300, status: advanceStatus, releasedAt: new Date() },
    }
    let share: number | undefined
    fake(Booking, 'find', () => query([booking]))
    fake(PaymentTransaction, 'updateOne', async () => null)
    fake(PaymentTransaction, 'findOneAndUpdate', async (_f: any, update: any) => {
      share = update.$setOnInsert.artistNetShare
    })
    fake(PaymentTransaction, 'find', () => query([]))
    await processPendingArtistPayouts()
    return share
  }

  it('leaves out an advance already sent', async () => {
    assert.strictEqual(await queue('captured'), 480)
  })

  it('keeps an advance the sign-off payout itself carries', async () => {
    assert.strictEqual(await queue('pending'), 766.5)
  })
})

describe('what the client is shown for a late cancellation', () => {
  const booking = (data: any = {}) => ({
    status: 'confirmed',
    initialPayment: { status: 'captured', amount: 200 },
    balancePayment: { status: 'captured', amount: 800 },
    artistNetPayout: 780,
    ...data,
  })

  it('is half the payout once paid in full', () => {
    assert.strictEqual(lateCancellationCredit(booking()), 390)
  })

  it('is only the restored credit while the balance is unpaid', () => {
    const unpaid = { balancePayment: { status: 'pending', amount: 800 } }
    assert.strictEqual(lateCancellationCredit(booking(unpaid)), 0)
    assert.strictEqual(
      lateCancellationCredit(booking({ ...unpaid, platformCreditApplied: 50 })),
      50
    )
  })

  it('is left out once the booking is closed', () => {
    assert.strictEqual(lateCancellationCredit(booking({ status: 'cancelled' })), undefined)
  })
})

describe('emails in the timeline', () => {
  const read = async (viewer: any) => {
    fake(BookingHistory, 'find', () =>
      query([
        {
          milestone: 'artist_accepted',
          title: 'Professional Accepted',
          performedByRole: 'artist',
          performedBy: { _id: ARTIST, name: 'Mitu', email: 'mitu@example.com' },
        },
      ])
    )
    const booking = { _id: 'booking1', customer: 'cust1', artist: ARTIST }
    const [entry] = await bookingServices.getBookingTimelineFromHistory(booking, viewer)
    return entry.performedBy
  }

  it('are hidden from the client and kept for admins', async () => {
    assert.strictEqual((await read(customer)).email, undefined)
    assert.strictEqual((await read(customer)).name, 'Mitu')
    assert.strictEqual((await read({ _id: 'a1', role: 'admin' })).email, 'mitu@example.com')
  })
})
