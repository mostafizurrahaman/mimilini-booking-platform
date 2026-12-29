/** Second retest of 28 Dec. Everything is faked: no real database or Stripe. */
// Must stay the first import: no real database or Stripe key may be reachable.
import './money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking, BookingHistory, PaymentTransaction } from '@repo/db'
import { stripe } from '@app/libs/stripe'
import { bookingServices } from '../booking.services'
import { stripeServices } from '../../stripe/stripe.services'
import { withArtistLock } from '../../../libs/artist-lock'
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

describe('quote timeline text for the professional', () => {
  it('does not say "Booking Accepted" when a price is only sent', async () => {
    // Saved exactly as the old code saved them
    const rows = [
      {
        milestone: 'artist_accepted',
        title: 'Quote sent',
        description: 'Professional quoted $900 (ex GST).',
        customerTitle: 'Quote received',
        customerDescription: 'The professional sent a quote of $990 (incl. GST).',
        artistTitle: 'Booking Accepted',
        artistDescription: "You accepted Rahim's booking request",
      },
    ]
    const chain: any = { sort: () => chain, populate: () => chain, lean: async () => rows }
    mock.method(BookingHistory, 'find', () => chain)
    const view = async (viewer: any) =>
      (
        await bookingServices.getBookingTimelineFromHistory(
          { _id: 'booking1', customer: 'cust1', artist: 'artist1' },
          viewer
        )
      )[0] as any

    const artistView = await view({ _id: 'artist1', role: 'artist' })
    assert.strictEqual(artistView.title, 'Quote sent')
    assert.strictEqual(artistView.description, 'You quoted $900 (ex GST).')

    const customerView = await view({ _id: 'cust1', role: 'customer' })
    assert.strictEqual(customerView.title, 'Quote received')
    assert.strictEqual(customerView.description, 'The professional sent a quote of $990 (incl. GST).')
  })
})

describe("another booking's credit cannot shrink a balance", () => {
  it('refunds an invoice payment that is smaller than the balance', async () => {
    const refunds: any[] = []
    mock.method(stripe.refunds, 'create', async (params: any) => {
      refunds.push(params)
      return {} as any
    })
    const status = await deliver({ amount_paid: 30000 }, [{ payment: { payment_intent: 'pi_1' } }])
    assert.strictEqual(status, 'pending')
    assert.deepStrictEqual(refunds, [{ payment_intent: 'pi_1' }])
  })

  it('does not void an invoice while another one is using the customer credit', async () => {
    const calls: string[] = []
    mock.method(stripe.invoices, 'retrieve', async () => ({ customer: 'cus_1' }) as any)
    mock.method(stripe.invoices, 'voidInvoice', async () => {
      calls.push('void')
      return { customer: 'cus_1' } as any
    })
    mock.method(stripe.customers, 'retrieve', async () => ({ balance: 0 }) as any)

    let finish = () => {}
    const issuing = withArtistLock('stripe-credit:cus_1', async () => {
      await new Promise<void>((resolve) => (finish = resolve))
      calls.push('issued')
    })
    const voiding = bookingServices.voidOrCreditNoteInvoice('in_1', 'BK-TEST-0002')
    await new Promise((resolve) => setImmediate(resolve))
    finish()
    await Promise.all([issuing, voiding])
    assert.deepStrictEqual(calls, ['issued', 'void'])
  })
})

describe('timeline text for an automatic cancellation', () => {
  const view = async (title: string, description: string, role: 'customer' | 'artist') => {
    // Saved exactly as the old code saved them
    const rows = [
      {
        milestone: 'cancelled',
        title,
        description,
        performedByRole: 'system',
        customerDescription:
          'Booking was cancelled because deposit was not paid within the 1-hour window',
        artistDescription: 'Customer did not complete deposit payment within 1 hour',
      },
    ]
    const chain: any = { sort: () => chain, populate: () => chain, lean: async () => rows }
    mock.method(BookingHistory, 'find', () => chain)
    const [item] = (await bookingServices.getBookingTimelineFromHistory(
      { _id: 'booking1', customer: 'cust1', artist: 'artist1' },
      { _id: role === 'customer' ? 'cust1' : 'artist1', role }
    )) as any[]
    return item.description
  }

  for (const [title, description] of [
    ['Booking Cancelled', 'Remaining balance could not be charged after a retry'],
    [
      'Booking Cancelled (Balance Payment Timeout)',
      'Booking was automatically cancelled due to non-payment of remaining 80% balance within the 2-hour rectification window.',
    ],
  ] as const) {
    it(`blames the balance, not the deposit: ${title}`, async () => {
      assert.match(await view(title, description, 'customer'), /remaining balance/)
      assert.match(await view(title, description, 'artist'), /remaining balance/)
    })
  }

  it('still blames the deposit when the deposit timed out', async () => {
    const text = await view(
      'Booking Auto-Cancelled (Payment Timeout)',
      'Booking was automatically cancelled because initial deposit payment was not completed within 1 hour.',
      'customer'
    )
    assert.match(text, /deposit was not paid/)
  })
})
