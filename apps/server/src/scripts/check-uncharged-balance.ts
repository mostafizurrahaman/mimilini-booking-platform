/**
 * Finds bookings whose balance says "captured" although Stripe holds no successful charge for it.
 * List all:      pnpm exec tsx src/scripts/check-uncharged-balance.ts
 * Inspect one:   pnpm exec tsx src/scripts/check-uncharged-balance.ts BK-2612-S20J
 * Repair one:    pnpm exec tsx src/scripts/check-uncharged-balance.ts BK-2612-S20J --apply
 * --apply puts the balance back to "pending", so it is charged on its due date.
 */
import '@app/libs/timezone'
import {
  Booking,
  BOOKING_STATUS,
  BookingHistory,
  WalletLedger,
  connectDB,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  PaymentTransaction,
} from '@repo/db'
import mongoose from 'mongoose'
import { findPaidBalance } from '@app/libs/balance-charge'
import { stripe } from '@app/libs/stripe'
import configs from '../app/configs'

/** The Stripe charge that settled the balance, or null when there is none. */
const findCharge = async (booking: any): Promise<string | null> => {
  const savedId: string | null = booking.balancePayment.stripePaymentIntentId
  if (savedId?.startsWith('pi_')) {
    const intent = await stripe.paymentIntents.retrieve(savedId)
    if (intent.status === 'succeeded') return intent.id
  }
  if (!booking.stripeCustomerId) return null
  return (await findPaidBalance(booking.stripeCustomerId, booking.bookingNumber))?.id || null
}

/** What Stripe itself holds for a booking, oldest first. */
const printStripeRecord = async (booking: any) => {
  if (!booking.stripeCustomerId) return
  const customer = booking.stripeCustomerId
  const time = (unix: number) => new Date(unix * 1000).toISOString()
  const mine = (item: any) => item.metadata?.bookingNumber === booking.bookingNumber

  const intents = await stripe.paymentIntents.list({
    customer,
    limit: 100,
    expand: ['data.latest_charge'],
  })
  for (const intent of intents.data.filter(mine).reverse()) {
    const charge = intent.latest_charge as any
    console.log(
      `   charge   ${time(intent.created)}  ${intent.metadata.type}  $${intent.amount / 100}  ${intent.status}  refunded $${(charge?.amount_refunded || 0) / 100}  ${intent.id}`
    )
  }

  // Stripe's own credit on the customer: it silently pays later invoices
  const moves = await stripe.customers.listBalanceTransactions(customer, { limit: 100 })
  const big = moves.data.filter((move) => mine(move) || Math.abs(move.amount) >= 100000)
  for (const move of big.reverse()) {
    console.log(
      `   credit   ${time(move.created)}  ${move.type}  ${move.amount / 100}  left ${move.ending_balance / 100}  ${move.description || move.invoice || ''}`
    )
  }

  const invoices = await stripe.invoices.list({ customer, limit: 100 })
  for (const invoice of invoices.data.filter(mine).reverse()) {
    const payments = await stripe.invoicePayments.list({ invoice: invoice.id as string })
    console.log(
      `   invoice  ${time(invoice.created)}  ${invoice.status}  total $${invoice.total / 100}  amount_paid $${invoice.amount_paid / 100}  ${invoice.id}`
    )
    console.log(
      `            due $${invoice.amount_due / 100}  credit before $${invoice.starting_balance / 100}  after $${(invoice.ending_balance || 0) / 100}  lines ${invoice.lines.data.length}  paid at ${invoice.status_transitions.paid_at ? time(invoice.status_transitions.paid_at) : '-'}`
    )
    for (const p of payments.data) {
      console.log(`            payment ${p.status}  ${JSON.stringify(p.payment)}`)
    }
  }
}

const main = async () => {
  const apply = process.argv.includes('--apply')
  const bookingNumber = process.argv.slice(2).find((arg) => !arg.startsWith('--'))
  if (apply && !bookingNumber) throw new Error('--apply needs one booking number')

  // A check must not create indexes or collections
  mongoose.set('autoIndex', false)
  mongoose.set('autoCreate', false)
  await connectDB(configs.databaseUrl)

  const bookings = await Booking.find({
    'balancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
    'balancePayment.amount': { $gt: 0 },
    status: { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED] },
    ...(bookingNumber ? { bookingNumber } : {}),
  })

  if (!bookings.length) console.log('No confirmed booking with a captured balance matched.')
  if (!bookings.length && bookingNumber) {
    const found = await Booking.findOne({ bookingNumber }).lean()
    console.log(
      found
        ? `${bookingNumber}: status ${found.status}, deposit ${found.initialPayment?.status}, balance ${found.balancePayment?.status} $${found.balancePayment?.amount}`
        : `${bookingNumber}: not in this database`
    )
    if (found) {
      await printStripeRecord(found)
      const rows = await PaymentTransaction.find({ booking: found._id }).lean()
      for (const row of rows) {
        console.log(`   txn      ${row.transactionId}  ${row.type}  ${row.status}  $${row.amount}`)
      }
      const ledger = await WalletLedger.find({ booking: found._id }).sort({ createdAt: 1 }).lean()
      for (const row of ledger) {
        console.log(`   wallet   ${row.type}  ${row.source}  $${row.amount}  ${row.description}`)
      }
      const history = await BookingHistory.find({ booking: found._id }).sort({ createdAt: 1 }).lean()
      for (const row of history) {
        console.log(`   timeline ${(row as any).createdAt?.toISOString()}  ${row.title}`)
      }
      console.log(
        `   cancelled by ${found.cancelledByRole} at ${found.cancelledAt?.toISOString()}; balance charge id ${found.balancePayment?.stripePaymentIntentId}`
      )
    }
  }

  for (const booking of bookings) {
    const charge = await findCharge(booking)
    if (charge) {
      if (bookingNumber) console.log(`${booking.bookingNumber}: charged (${charge}). Nothing to repair.`)
      continue
    }

    console.log(
      `${booking.bookingNumber}: balance $${booking.balancePayment.amount} says captured, Stripe has NO successful charge`
    )
    const rows = await PaymentTransaction.find({ booking: booking._id }).lean()
    for (const row of rows) console.log(`   ${row.transactionId}  ${row.type}  ${row.status}  $${row.amount}`)

    if (!apply) continue

    await Booking.updateOne(
      { _id: booking._id, 'balancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED },
      {
        $set: {
          'balancePayment.status': PAYMENT_STAGE_STATUS.PENDING,
          'balancePayment.paidAt': null,
          'balancePayment.stripePaymentIntentId': null,
          'balancePayment.stripeReceiptUrl': null,
        },
        $unset: { customReceiptPdf: 1 },
      }
    )
    await PaymentTransaction.updateMany(
      { booking: booking._id, type: PAYMENT_TRANSACTION_TYPE.BALANCE_80 },
      { $set: { status: PAYMENT_STATUS.PENDING } }
    )
    console.log('   repaired: balance is pending again')
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error?.message || error)
    process.exit(1)
  })
