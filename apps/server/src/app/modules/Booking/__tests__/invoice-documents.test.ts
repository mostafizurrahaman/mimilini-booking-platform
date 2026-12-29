/** Money shown on invoices, receipts and the professional's RCTI. */
// Must stay the first import: no real database or Stripe key may be reachable.
import './money-bugs.env'
import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import PDFDocument from 'pdfkit'
import {
  Account,
  ArtistProfile,
  ArtistServices,
  Booking,
  BookingHistory,
  PaymentTransaction,
  PlatformSettings,
  PromoCodeUsage,
  User,
  WalletLedger,
} from '@repo/db'
import { s3Client } from 'packages/media-hub/src/configs/aws.config'
import { stripe } from '@app/libs/stripe'
import { walletServices } from '../../Wallet/wallet.services'
import { notificationServices } from '../../Notification/notification.services'
import { bookingServices } from '../booking.services'
import { generateArtistRctiInvoice, generateBookingTaxInvoice } from '../booking.invoice.utils'
import { forViewer, resolveFinalDisplayedPdfUrl } from '../booking.utils'
import {
  generateAndSaveBalanceReceiptPdf,
  generateAndSaveBookingCustomPdf,
} from '../booking.pdf.generator'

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

/** Every string written into a PDF, in order. */
let written: string[] = []

beforeEach(() => {
  written = []
  const original = (PDFDocument.prototype as any).text
  fake(PDFDocument.prototype, 'text', function (this: any, ...args: any[]) {
    written.push(String(args[0]))
    return original.apply(this, args)
  })
  fake(s3Client, 'send', async () => ({}))
  fake(Booking, 'findByIdAndUpdate', async () => null)
  fake(ArtistProfile, 'findOne', () => query({ isGstRegistered: true, businessName: 'Studio' }))
})
afterEach(() => mock.restoreAll())

const after = (label: string) => written[written.indexOf(label) + 1]

const customer: any = { _id: 'cust1', name: 'Rahim', stripeCustomerId: 'cus_fake' }
const artist: any = { _id: 'artist1', name: 'Mina' }

/** $1000 + $100 GST, paid with $100 wallet credit and $1000 by card (20 / 80). */
const booking = (data: any = {}): any => ({
  _id: 'booking1',
  bookingNumber: 'BK-TEST-0001',
  customer,
  artist,
  status: 'confirmed',
  bookingDate: new Date('2027-01-10'),
  startTime: '10:00',
  servicePrice: 1000,
  grossAmount: 1000,
  gstAmount: 100,
  discountAmount: 0,
  platformCreditApplied: 100,
  totalBookingPrice: 1000,
  platformCommissionAmount: 200,
  platformCommissionGst: 20,
  stripeBalanceFee: 13.5,
  artistNetPayout: 866.5,
  initialPayment: { status: 'captured', amount: 200 },
  balancePayment: { status: 'captured', amount: 800 },
  save: async () => null,
  ...data,
})

const invoicePdf = async (data: any) => {
  fake(Booking, 'findById', () => query(booking(data)))
  assert.ok(await generateAndSaveBookingCustomPdf('booking1'))
  return {
    total: after('Total Booking Price:'),
    outstanding: after('BALANCE DUE / OUTSTANDING:'),
  }
}

describe('tax invoice data', () => {
  it('gives the customer only the GST they were charged and no platform figures', () => {
    const invoice = generateBookingTaxInvoice(booking())
    assert.strictEqual(invoice.taxSummary.totalGstAmount, 100)
    assert.doesNotMatch(JSON.stringify(invoice), /commission|artistNetPayout|PlatformFee/i)
  })

  it('keeps the commission figures for the professional and admin', () => {
    const invoice = generateBookingTaxInvoice(booking(), 10, true)
    assert.strictEqual(invoice.taxSummary.totalGstAmount, 100)
    assert.strictEqual(invoice.platform.totalPlatformFee, 220)
    assert.strictEqual(invoice.financials.artistNetPayout, 866.5)
  })
})

describe('customer invoice PDF', () => {
  it('counts wallet credit once: total = payments, nothing outstanding', async () => {
    const pdf = await invoicePdf({})
    assert.strictEqual(pdf.total, '$1100.00 AUD')
    assert.strictEqual(pdf.outstanding, '$0.00 AUD [ PAID IN FULL ]')
    const paid = written.filter((text) => /^-\$/.test(text))
    assert.deepStrictEqual(paid, ['-$100.00', '-$200.00', '-$800.00'])
  })

  it('shows the 80% as outstanding once the deposit is in', async () => {
    const pdf = await invoicePdf({ balancePayment: { status: 'pending', amount: 800 } })
    assert.strictEqual(pdf.outstanding, '$800.00 AUD')
  })

  it('shows the whole card total as outstanding before the deposit', async () => {
    const pdf = await invoicePdf({
      initialPayment: { status: 'pending', amount: 200 },
      balancePayment: { status: 'pending', amount: 800 },
    })
    assert.strictEqual(pdf.total, '$1100.00 AUD')
    assert.strictEqual(pdf.outstanding, '$1000.00 AUD')
  })

  it('adds up for a quote booking, which has no credit', async () => {
    const pdf = await invoicePdf({
      source: 'quote',
      platformCreditApplied: 0,
      totalBookingPrice: 1100,
      initialPayment: { status: 'captured', amount: 220 },
      balancePayment: { status: 'pending', amount: 880 },
    })
    assert.strictEqual(pdf.total, '$1100.00 AUD')
    assert.strictEqual(pdf.outstanding, '$880.00 AUD')
  })
})

describe('balance receipt PDF', () => {
  it('lists the credit apart from the deposit', async () => {
    fake(Booking, 'findById', () => query(booking()))
    assert.ok(await generateAndSaveBalanceReceiptPdf('booking1'))
    assert.strictEqual(after('Total Booking Value:'), '$1100.00 AUD')
    assert.strictEqual(after('Less: Prior Deposit Paid (20%):'), '-$200.00 AUD')
    assert.strictEqual(after('Less: Stunner Alert Platform Credit (Wallet Applied):'), '-$100.00 AUD')
    assert.strictEqual(after('Amount Charged Today (80% Balance):'), '$800.00 AUD')
  })
})

describe('professional documents after a cancellation', () => {
  const cancelled = (data: any) =>
    generateArtistRctiInvoice(booking({ status: 'cancelled', ...data }))

  it('shows the real payout on the RCTI data', () => {
    const late = cancelled({ depositForfeited: true, cancellationFeeCharged: 633.25 })
    assert.strictEqual(late.breakdown.netArtistPayout, 433.25)
    assert.strictEqual(late.adjustment?.reduction, 433.25)
    assert.strictEqual(cancelled({ depositForfeited: false }).breakdown.netArtistPayout, 0)
    assert.strictEqual(generateArtistRctiInvoice(booking()).breakdown.netArtistPayout, 866.5)
    assert.strictEqual(generateArtistRctiInvoice(booking()).adjustment, undefined)
  })

  const cancelMocks = (doc: any) => {
    fake(Booking, 'findById', () => query(doc))
    fake(Booking, 'updateOne', async () => null)
    fake(BookingHistory, 'create', async () => null)
    fake(notificationServices, 'sendNotification', async () => null)
    fake(walletServices, 'creditUserWallet', async () => null)
    fake(WalletLedger, 'findOne', async () => null)
    fake(Account, 'findOne', async () => null)
    fake(PaymentTransaction, 'findOne', () => query(null))
    fake(PaymentTransaction, 'findOneAndUpdate', async () => null)
    fake(stripe.paymentIntents, 'list', async () => ({ data: [] }))
    fake(stripe.paymentIntents, 'search', async () => ({ data: [] }))
  }

  it('replaces the RCTI PDF with an adjustment note on a late cancellation', async () => {
    const doc = booking({
      bookingDate: new Date(Date.now() + 6 * 3_600_000),
      startTime: undefined,
      platformCreditApplied: 0,
      artistCustomPdf: 'https://example.test/rcti.pdf',
    })
    doc.startTime = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Australia/Sydney',
      hour: '2-digit',
      minute: '2-digit',
    }).format(doc.bookingDate)
    cancelMocks(doc)
    await bookingServices.customerCancelBooking(customer, 'booking1', 'changed plans')
    assert.match(doc.artistCustomPdf, /artist-adjustment-BK-TEST-0001/)
    assert.ok(written.includes('Net payout on RCTI $866.50, now payable to you $433.25'))
  })

  it('frees the promo code when an admin cancels an unpaid request', async () => {
    const doc = booking({
      status: 'requested',
      promoCode: 'promo1',
      discountAmount: 50,
      platformCreditApplied: 0,
      initialPayment: { status: 'pending', amount: 200 },
      balancePayment: { status: 'pending', amount: 800 },
    })
    cancelMocks(doc)
    const released = fake(PromoCodeUsage, 'deleteOne', async () => null)
    await bookingServices.cancelBooking(
      { _id: 'admin1', role: 'admin' } as any,
      'booking1',
      'duplicate'
    )
    assert.strictEqual(released.mock.callCount(), 1)
    assert.deepStrictEqual(released.mock.calls[0]?.arguments[0], {
      promoCode: 'promo1',
      user: 'cust1',
    })
  })
})

describe('platform figures in booking responses', () => {
  const response = () => ({
    booking: booking({ artistCustomPdf: 'https://example.test/rcti.pdf', adminNotes: 'note' }),
    breakdown: { totalBookingPrice: 1000, platformCommissionAmount: 200, artistNetPayout: 866.5 },
  })
  const seenBy = (_id: string, role: string) => JSON.stringify(forViewer(response(), { _id, role }))
  const internal = /artistNetPayout|platformCommission|stripeBalanceFee|artistCustomPdf/

  it('are hidden from the customer, including a professional who is the customer', () => {
    for (const text of [seenBy('cust1', 'customer'), seenBy('artist2', 'artist')]) {
      assert.doesNotMatch(text, internal)
      assert.doesNotMatch(text, /adminNotes/)
      assert.match(text, /totalBookingPrice/)
    }
    assert.doesNotMatch(JSON.stringify(forViewer([response().booking])), internal)
  })

  it('stay for the professional and admin, and the document is not changed', () => {
    assert.match(seenBy('artist1', 'artist'), internal)
    assert.match(seenBy('admin1', 'admin'), internal)
    const data = response()
    forViewer(data, { _id: 'cust1', role: 'customer' })
    assert.strictEqual(data.booking.artistNetPayout, 866.5)
    assert.strictEqual(data.breakdown.artistNetPayout, 866.5)
  })

  it('gives the professional their own document on a cancelled booking', () => {
    const doc = booking({
      status: 'cancelled',
      customCreditNotePdf: 'customer-credit-note',
      artistCustomPdf: 'artist-adjustment',
    })
    const url = (role: string, id: string) =>
      resolveFinalDisplayedPdfUrl(doc, role, id).finalDisplayedPdfUrl
    assert.strictEqual(url('artist', 'artist1'), 'artist-adjustment')
    assert.strictEqual(url('customer', 'cust1'), 'customer-credit-note')
    assert.strictEqual(url('artist', 'artist2'), 'customer-credit-note')
    doc.artistCustomPdf = undefined
    assert.strictEqual(url('artist', 'artist1'), null)
  })
})

describe('Stripe tax invoice', () => {
  const stripeMocks = (doc: any) => {
    fake(Booking, 'findById', () => query(doc))
    fake(User, 'findById', async () => customer)
    fake(ArtistServices, 'find', async () => [])
    fake(PlatformSettings, 'getSettings', async () => ({ stripeGstTaxRateId: 'txr_1' }))
    fake(stripe.invoices, 'list', async () => ({
      data: [
        { id: 'in_partial', status: 'draft', total: 1, metadata: { bookingNumber: 'BK-TEST-0001' } },
      ],
    }))
    fake(stripe.customers, 'retrieve', async () => ({ balance: 0 }))
    const balances: number[] = []
    fake(stripe.customers, 'createBalanceTransaction', async (_id: any, p: any) =>
      balances.push(p.amount)
    )
    fake(stripe.invoices, 'create', async () => ({ id: 'in_new' }))
    let lines = 0
    fake(stripe.invoiceItems, 'create', async () => {
      if (++lines === 2) throw new Error('stripe down')
      return {}
    })
    const deleted: string[] = []
    fake(stripe.invoices, 'del', async (id: string) => deleted.push(id))
    const finalize = fake(stripe.invoices, 'finalizeInvoice', async () => ({}))
    return { deleted, finalize, lines: () => lines }
  }

  it('is abandoned, not finalized, when a line item fails', async () => {
    const doc = booking({ travelFee: 50, balancePayment: { status: 'pending', amount: 800 } })
    const { deleted, finalize, lines } = stripeMocks(doc)
    assert.strictEqual(await bookingServices.issueCustomerStripeInvoice(doc), null)
    assert.deepStrictEqual(deleted, ['in_partial', 'in_new'])
    assert.strictEqual(lines(), 2)
    assert.strictEqual(finalize.mock.callCount(), 0)
    assert.strictEqual(doc.stripeInvoiceId, undefined)
  })

  it('is abandoned when GST is due and the tax rate cannot be resolved', async () => {
    const doc = booking({ balancePayment: { status: 'pending', amount: 800 } })
    const { deleted, finalize, lines } = stripeMocks(doc)
    fake(PlatformSettings, 'getSettings', async () => {
      throw new Error('settings unavailable')
    })
    assert.strictEqual(await bookingServices.issueCustomerStripeInvoice(doc), null)
    assert.deepStrictEqual(deleted, ['in_partial', 'in_new'])
    assert.strictEqual(lines(), 0)
    assert.strictEqual(finalize.mock.callCount(), 0)
  })
})
