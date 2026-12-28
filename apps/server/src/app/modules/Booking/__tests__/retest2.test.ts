/** Second retest of 28 Dec. Everything is faked: no real database or Stripe. */
// Must stay the first import: no real database or Stripe key may be reachable.
import './money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking, BookingHistory, PaymentTransaction } from '@repo/db'
import { stripe } from '@app/libs/stripe'
import { bookingServices } from '../booking.services'
import { stripeServices } from '../../stripe/stripe.services'
import { quoteValidations } from '../../Quote/quote.validations'

afterEach(() => mock.restoreAll())

const deliver = async (invoice: any, paidPayments: any[]) => {
  const booking: any = {
    _id: 'booking1',
    bookingNumber: 'BK-TEST-0001',
    status: 'confirmed',
    source: 'direct',
    balancePayment: { status: 'pending', amount: 800 },
    save: async () => null,
  }
  mock.method(Booking, 'findOne', async () => booking)
  mock.method(PaymentTransaction, 'findOneAndUpdate', async () => null)
  mock.method(bookingServices, 'issueArtistRctiStripeInvoice', async () => null)
  mock.method(stripe.invoicePayments, 'list', async () => ({ data: paidPayments }) as any)
  await stripeServices.listenStripeEventsForPlatformAccount({
    type: 'invoice.payment_succeeded',
    data: { object: { id: 'in_1', metadata: { bookingNumber: 'BK-TEST-0001' }, ...invoice } },
  } as any)
  return booking.balancePayment.status
}

describe('invoice webhook only captures a balance that was really paid', () => {
  it('ignores an invoice that reached "paid" with no money', async () => {
    assert.strictEqual(await deliver({ amount_paid: 0 }, []), 'pending')
  })
  it('ignores an invoice marked paid outside Stripe', async () => {
    assert.strictEqual(await deliver({ amount_paid: 80000 }, []), 'pending')
  })
  it("ignores the professional's RCTI invoice", async () => {
    const status = await deliver(
      { amount_paid: 20000, metadata: { bookingNumber: 'BK-TEST-0001', type: 'RCTI' } },
      [{ payment: { payment_intent: 'pi_1' } }]
    )
    assert.strictEqual(status, 'pending')
  })
  it('captures a balance paid on the invoice page', async () => {
    const status = await deliver({ amount_paid: 80000 }, [{ payment: { payment_intent: 'pi_1' } }])
    assert.strictEqual(status, 'captured')
  })
})

describe('minimum quote budget', () => {
  const budget = quoteValidations.createQuoteSchema.shape.body.pick({
    budgetMin: true,
    budgetMax: true,
  })
  it('refuses $100-500', () => {
    assert.strictEqual(budget.safeParse({ budgetMin: 100, budgetMax: 500 }).success, false)
  })
  it('accepts $1000 and above, or no budget', () => {
    assert.ok(budget.safeParse({ budgetMin: 1000, budgetMax: 2000 }).success)
    assert.ok(budget.safeParse({}).success)
  })
})

describe('quote timeline text for the customer', () => {
  it('does not call a full payment or an advance a 20% deposit', async () => {
    // Saved exactly as the old code saved them
    const rows = [
      {
        milestone: 'payment_completed',
        title: 'Quote accepted - paid in full',
        description: 'Customer accepted the quote and paid in full ($1000).',
        customerTitle: 'Quote accepted',
        customerDescription: 'You paid in full ($1000).',
      },
      {
        milestone: 'payment_completed',
        title: 'Advance released to professional',
        description: '$240 AUD advance released to the professional.',
        customerTitle: 'Deposit Paid',
        customerDescription: 'You paid 20% deposit',
      },
    ]
    const chain: any = { sort: () => chain, populate: () => chain, lean: async () => rows }
    mock.method(BookingHistory, 'find', () => chain)

    const timeline = await bookingServices.getBookingTimelineFromHistory(
      { _id: 'booking1', customer: 'cust1', artist: 'artist1' },
      { _id: 'cust1', role: 'customer' }
    )
    assert.deepStrictEqual(
      timeline.map((item: any) => item.description),
      [
        'You paid in full ($1000).',
        'Part of your payment was sent to your professional as an advance',
      ]
    )
  })
})
