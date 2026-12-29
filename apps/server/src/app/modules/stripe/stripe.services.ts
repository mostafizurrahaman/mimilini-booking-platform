import { releaseBookingPromo } from '@app/modules/PromoCode/promo-code.booking'
import { bookingStart } from '@app/libs/timezone'
import { logger } from '@app/libs/logger'
import {
  Account,
  accountStatus,
  ArtistProfile,
  AuthStatus,
  Booking,
  BOOKING_STATUS,
  PaymentTransaction,
  PAYMENT_GATEWAY,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  Penalty,
  PENALTY_STATUS,
  PlatformSettings,
  type TAccountStatus,
  User,
  WalletLedger,
  WALLET_SOURCE,
} from '@repo/db'
import { AppError } from '@repo/shared'
import Stripe from 'stripe'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { stripe } from '@app/libs/stripe'
import { walletServices } from '../Wallet/wallet.services'
import { bookingServices } from '../Booking/booking.services'
import { releaseQuoteAdvance } from '../../jobs/quote.jobs'
import { calculateArtistCancellationPenalty, round2 } from '../Booking/booking.utils'

// Account Updated Event:
const handleAccountUpdated = async (event: Stripe.Event) => {
  const accountData = event.data.object as Stripe.Account

  let userId = accountData?.metadata?.userId
  let user = userId ? await User.findById(userId) : null

  if (!user && accountData?.id) {
    const existingAccount = await Account.findOne({ account: accountData.id })
    if (existingAccount?.user) {
      user = await User.findById(existingAccount.user)
    }
  }

  if (!user) {
    logger.info(
      `[Stripe Webhook] account.updated: No matching user found for account ${accountData?.id}. Skipping gracefully.`
    )
    return
  }

  // ? Extract account information:
  const detailsSubmitted = accountData?.details_submitted ?? false
  const chargesEnabled = accountData.charges_enabled ?? false
  const payoutsEnabled = accountData.payouts_enabled ?? false
  const isAccountActive = detailsSubmitted && chargesEnabled && payoutsEnabled
  const hasRequirements =
    (accountData.requirements?.currently_due?.length ?? 0) > 0 ||
    (accountData.requirements?.past_due?.length ?? 0) > 0
  const disabledReason = accountData.requirements?.disabled_reason || null

  let status: TAccountStatus = accountStatus.PENDING

  if (disabledReason || hasRequirements) {
    status = accountStatus.RESTRICTED
  } else if (isAccountActive) {
    status = accountStatus.ACTIVE
  } else {
    status = accountStatus.PENDING
  }

  await Account.findOneAndUpdate(
    {
      account: accountData?.id,
      user: user?._id,
    },
    {
      $set: {
        status,
        detailsSubmitted,
        payoutsEnabled,
        chargesEnabled,
        disabledReason,
      },
    },
    {
      runValidators: true,
      new: true,
    }
  )

  user.isStripeConnected = status === accountStatus.ACTIVE
  await user.save()
}

// PaymentIntent Succeeded Event (20% Initial Deposit or 80% Balance)
const handlePaymentIntentSucceeded = async (paymentIntent: Stripe.PaymentIntent) => {
  const metadata = paymentIntent.metadata || {}
  const bookingNumber = metadata.bookingNumber
  const txnType = metadata.type

  if (!bookingNumber) {
    logger.info(
      `[Stripe Webhook] PaymentIntent ${paymentIntent.id} has no bookingNumber in metadata. Skipping booking update.`
    )
    return
  }

  const booking = await Booking.findOne({ bookingNumber })
  if (!booking) {
    logger.warn(`[Stripe Webhook] Booking not found for bookingNumber: ${bookingNumber}`)
    return
  }

  // Quote accept writes the booking itself; a webhook arriving first must not confirm it half-filled
  if (booking.source === 'quote' && metadata.source === 'quote') return
  // Never revive a cancelled quote booking. Its deposit and balance are still looked
  // at below, because money the cancellation never counted has to go back
  if (
    booking.source === 'quote' &&
    booking.status === BOOKING_STATUS.CANCELLED &&
    txnType !== PAYMENT_TRANSACTION_TYPE.INITIAL_20 &&
    txnType !== PAYMENT_TRANSACTION_TYPE.BALANCE_80
  ) {
    return
  }

  if (txnType === PAYMENT_TRANSACTION_TYPE.INITIAL_20) {
    if (
      booking.status === BOOKING_STATUS.CANCELLED ||
      booking.status === BOOKING_STATUS.DECLINED
    ) {
      // CAPTURED or REFUNDED means the cancellation already accounted for this money
      if (
        booking.initialPayment.status !== PAYMENT_STAGE_STATUS.CAPTURED &&
        booking.initialPayment.status !== PAYMENT_STAGE_STATUS.REFUNDED
      ) {
        await stripe.refunds.create(
          { payment_intent: paymentIntent.id },
          { idempotencyKey: `closed-deposit-${paymentIntent.id}` }
        )
        logger.error(
          `[Stripe Webhook] Refunded deposit ${paymentIntent.id} paid for closed booking ${bookingNumber}`
        )
      }
      return
    }

    if (booking.initialPayment.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
      booking.initialPayment.status = PAYMENT_STAGE_STATUS.CAPTURED
      booking.initialPayment.paidAt = new Date()
      booking.initialPayment.stripePaymentIntentId = paymentIntent.id
      if (
        booking.status === BOOKING_STATUS.REQUESTED ||
        booking.status === BOOKING_STATUS.ACCEPTED
      ) {
        booking.status = BOOKING_STATUS.CONFIRMED
      }
      await booking.save()
    }

    // Idempotently issue official Customer Master Tax Invoice in Stripe if not already created
    if (!booking.stripeInvoiceId) {
      await bookingServices.issueCustomerStripeInvoice(booking)
    }

    await PaymentTransaction.findOneAndUpdate(
      {
        $or: [
          { stripePaymentIntentId: paymentIntent.id },
          { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.INITIAL_20 },
        ],
      },
      {
        $set: {
          status: PAYMENT_STATUS.SUCCEEDED,
          stripePaymentIntentId: paymentIntent.id,
        },
      }
    )
    logger.info(`[Stripe Webhook] Initial 20% deposit confirmed for booking ${bookingNumber}`)
  } else if (txnType === PAYMENT_TRANSACTION_TYPE.BALANCE_80) {
    // A late or retried event for a closed booking: give back money the cancel never counted
    if (
      booking.status === BOOKING_STATUS.CANCELLED ||
      booking.status === BOOKING_STATUS.DECLINED
    ) {
      if (
        booking.balancePayment.status !== PAYMENT_STAGE_STATUS.CAPTURED &&
        booking.balancePayment.status !== PAYMENT_STAGE_STATUS.REFUNDED
      ) {
        await stripe.refunds.create(
          { payment_intent: paymentIntent.id },
          { idempotencyKey: `closed-balance-${paymentIntent.id}` }
        )
        logger.error(
          `[Stripe Webhook] Refunded balance ${paymentIntent.id} paid for closed booking ${bookingNumber}`
        )
      }
      return
    }

    let stripeReceiptUrl: string | null = null
    if (paymentIntent.latest_charge) {
      const chargeId =
        typeof paymentIntent.latest_charge === 'string'
          ? paymentIntent.latest_charge
          : (paymentIntent.latest_charge as any).id
      try {
        const charge = await stripe.charges.retrieve(chargeId)
        stripeReceiptUrl = charge.receipt_url || null
      } catch (chargeErr: any) {
        logger.warn(`Failed to retrieve charge receipt url: ${chargeErr?.message}`)
      }
    }

    booking.balancePayment.status = PAYMENT_STAGE_STATUS.CAPTURED
    booking.balancePayment.paidAt = new Date()
    booking.balancePayment.stripePaymentIntentId = paymentIntent.id
    if (stripeReceiptUrl) {
      booking.balancePayment.stripeReceiptUrl = stripeReceiptUrl
    }
    if (booking.status === BOOKING_STATUS.RESCHEDULED) {
      booking.status = BOOKING_STATUS.CONFIRMED
    }
    await booking.save()

    // Mark master customer invoice paid in full in Stripe
    if (booking.stripeInvoiceId) {
      try {
        await stripe.invoices.pay(booking.stripeInvoiceId, { paid_out_of_band: true })
      } catch (e: any) {
        // safe fallback
      }
    }

    // Automatically issue official Recipient Created Tax Invoice (RCTI) for artist
    await bookingServices.issueArtistRctiStripeInvoice(booking)

    // Refresh customer custom tax invoice and generate balance receipt
    try {
      await bookingServices.generateAndSaveBookingCustomPdf(booking._id.toString())
      await bookingServices.generateAndSaveBalanceReceiptPdf(booking._id.toString())
    } catch {
      // safe fallback
    }

    const transferGroup =
      booking.bookingGroupId || metadata.bookingGroupId || `GRP-${booking.bookingNumber}`

    await PaymentTransaction.findOneAndUpdate(
      {
        $or: [
          { stripePaymentIntentId: paymentIntent.id },
          { transactionId: `TXN-${booking.bookingNumber}-02` },
          { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.BALANCE_80 },
        ],
      },
      {
        $set: {
          transactionId: `TXN-${booking.bookingNumber}-02`,
          booking: (booking as any)._id,
          bookingGroupId: transferGroup,
          user: booking.customer,
          artist: booking.artist,
          type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          status: PAYMENT_STATUS.SUCCEEDED,
          currency: 'AUD',
          amount: booking.balancePayment.amount,
          stripePaymentIntentId: paymentIntent.id,
          marketplaceFee: 0,
          marketplaceFeeGst: 0,
          stripeFeeBorne: booking.stripeBalanceFee,
          artistNetShare: booking.artistNetPayout,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
    if (booking.source === 'quote') await releaseQuoteAdvance(booking._id.toString())
    logger.info(`[Stripe Webhook] 80% Balance payment confirmed for booking ${bookingNumber}`)
  }
}

// Invoice Payment Succeeded Event (When customer pays directly via the raised Stripe Invoice URL)
const handleInvoicePaymentSucceeded = async (invoice: Stripe.Invoice) => {
  // The professional's RCTI carries the same booking number but is not the client's money
  if (invoice.metadata?.type === 'RCTI') return

  const bookingNumber = invoice.metadata?.bookingNumber
  const booking = await Booking.findOne({
    $or: [{ stripeInvoiceId: invoice.id }, ...(bookingNumber ? [{ bookingNumber }] : [])],
  })
  if (!booking) {
    logger.info(`[Stripe Webhook] No booking matched for invoice ${invoice.id}`)
    return
  }

  // Idempotent: If balance was already captured via app/card, ignore
  if (
    booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED ||
    booking.balancePayment?.status === PAYMENT_STAGE_STATUS.REFUNDED
  ) {
    return
  }

  // Stripe also reports "paid" when nothing was charged: covered by customer credit, a $0 draft,
  // or marked paid outside Stripe by us. Only a payment Stripe collected settles the balance.
  // A failed read throws, so Stripe delivers the event again.
  const payments = invoice.amount_paid
    ? await stripe.invoicePayments.list({ invoice: invoice.id as string, status: 'paid' })
    : null
  const intent = payments?.data.find((p) => p.payment?.payment_intent)?.payment.payment_intent
  const paymentIntentId: string | null = typeof intent === 'string' ? intent : intent?.id || null
  if (!paymentIntentId) {
    logger.warn(
      `[Stripe Webhook] Invoice ${invoice.id} of booking ${booking.bookingNumber} is paid with no Stripe charge: balance left as it is`
    )
    return
  }

  // Money for a closed booking goes back; it never reopens the booking
  if (
    booking.status === BOOKING_STATUS.CANCELLED ||
    booking.status === BOOKING_STATUS.DECLINED
  ) {
    await stripe.refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: `closed-invoice-${invoice.id}` }
    )
    logger.error(
      `[Stripe Webhook] Invoice ${invoice.id} was paid for closed booking ${booking.bookingNumber}: refunded`
    )
    return
  }

  // Credit belonging to another booking can cover part of an invoice. Taking the smaller amount
  // would settle the balance short, so it goes back and the full balance stays due.
  const shortBy = Math.round((booking.balancePayment?.amount || 0) * 100) - invoice.amount_paid
  if (shortBy > 5) {
    await stripe.refunds.create(
      { payment_intent: paymentIntentId },
      { idempotencyKey: `short-invoice-${invoice.id}` }
    )
    logger.error(
      `[Stripe Webhook] Invoice ${invoice.id} paid $${invoice.amount_paid / 100} of the $${booking.balancePayment.amount} balance of ${booking.bookingNumber}: refunded`
    )
    return
  }

  booking.balancePayment.status = PAYMENT_STAGE_STATUS.CAPTURED
  booking.balancePayment.paidAt = new Date()
  booking.balancePayment.stripePaymentIntentId = paymentIntentId
  if (invoice.hosted_invoice_url) {
    booking.balancePayment.stripeReceiptUrl = invoice.hosted_invoice_url
  }
  if (booking.status === BOOKING_STATUS.RESCHEDULED) {
    booking.status = BOOKING_STATUS.CONFIRMED
  }
  await booking.save()

  // Issue official RCTI for the artist
  await bookingServices.issueArtistRctiStripeInvoice(booking)
  if (booking.source === 'quote') await releaseQuoteAdvance(booking._id.toString())

  const transferGroup =
    booking.bookingGroupId || invoice.metadata?.bookingGroupId || `GRP-${booking.bookingNumber}`

  await PaymentTransaction.findOneAndUpdate(
    {
      $or: [
        ...(paymentIntentId ? [{ stripePaymentIntentId: paymentIntentId }] : []),
        { transactionId: `TXN-${booking.bookingNumber}-02` },
        { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.BALANCE_80 },
      ],
    },
    {
      $set: {
        transactionId: `TXN-${booking.bookingNumber}-02`,
        booking: (booking as any)._id,
        bookingGroupId: transferGroup,
        user: booking.customer,
        artist: booking.artist,
        type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
        gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
        status: PAYMENT_STATUS.SUCCEEDED,
        currency: 'AUD',
        amount: booking.balancePayment.amount,
        stripePaymentIntentId: paymentIntentId || invoice.id,
        marketplaceFee: 0,
        marketplaceFeeGst: 0,
        stripeFeeBorne: booking.stripeBalanceFee,
        artistNetShare: booking.artistNetPayout,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  )

  logger.info(
    `[Stripe Webhook] Balance paid directly via raised Stripe Invoice for booking ${booking.bookingNumber}`
  )
}

const CLOSED_BOOKING: string[] = [
  BOOKING_STATUS.CANCELLED,
  BOOKING_STATUS.DECLINED,
  BOOKING_STATUS.COMPLETED,
  BOOKING_STATUS.NO_SHOW,
]
const SETTLED_STAGE: string[] = [PAYMENT_STAGE_STATUS.CAPTURED, PAYMENT_STAGE_STATUS.REFUNDED]
// A late failure must never overwrite the record of money that did move
const UNSETTLED_TXN = { $nin: [PAYMENT_STATUS.SUCCEEDED, PAYMENT_STATUS.REFUNDED] }

/**
 * Cancels a quick booking whose deposit never went through, giving back wallet credit and the
 * promo use once. Every other state belongs to the app: accept and confirm keep a 1-hour retry
 * window and the expiry job closes them. Returns false when the booking was left alone.
 */
const cancelUnpaidQuickBooking = async (
  booking: any,
  paymentIntentId: string,
  creditReason: string
) => {
  const current = booking.initialPayment.stripePaymentIntentId
  if (
    booking.status !== BOOKING_STATUS.REQUESTED ||
    !booking.isQuickBooking ||
    SETTLED_STAGE.includes(booking.initialPayment.status) ||
    // An older attempt: the booking has moved on to another PaymentIntent
    (current && current !== paymentIntentId)
  ) {
    return false
  }

  // Saved only while still unpaid in the database, so two events arriving together
  // cannot both return the credit
  booking.$where = {
    status: BOOKING_STATUS.REQUESTED,
    'initialPayment.status': booking.initialPayment.status,
  }
  booking.status = BOOKING_STATUS.CANCELLED
  booking.initialPayment.status = PAYMENT_STAGE_STATUS.FAILED
  booking.cancelledByRole = 'system'
  booking.cancelledAt = new Date()
  booking.cancellationReason = 'Deposit payment did not go through'
  try {
    await booking.save()
  } catch (err: any) {
    if (err?.name === 'DocumentNotFoundError') return false
    throw err
  }

  if (booking.platformCreditApplied > 0) {
    const restored = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
    })
    if (!restored) {
      await walletServices.rollbackDebit(
        booking.customer,
        booking.platformCreditApplied,
        booking._id,
        creditReason
      )
    }
  }

  // No deposit was taken, so the code's usage count never included this booking
  await releaseBookingPromo(booking, false)
  return true
}

// PaymentIntent Failed Event
const handlePaymentIntentFailed = async (paymentIntent: Stripe.PaymentIntent) => {
  const metadata = paymentIntent.metadata || {}
  const bookingNumber = metadata.bookingNumber
  const txnType = metadata.type

  if (!bookingNumber) return

  const booking = await Booking.findOne({ bookingNumber })
  if (!booking) return

  // A declined card on quote accept must leave the quote open so the client can try another card
  if (booking.source === 'quote' && metadata.source === 'quote') return

  if (txnType === PAYMENT_TRANSACTION_TYPE.INITIAL_20) {
    // Already paid, closed, or still the app's to retry: nothing to undo
    const cancelled = await cancelUnpaidQuickBooking(
      booking,
      paymentIntent.id,
      'Initial deposit payment failed - credit reversed'
    )
    if (!cancelled) return

    await PaymentTransaction.findOneAndUpdate(
      {
        status: UNSETTLED_TXN,
        $or: [
          { stripePaymentIntentId: paymentIntent.id },
          { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.INITIAL_20 },
        ],
      },
      {
        $set: {
          status: PAYMENT_STATUS.FAILED,
          stripePaymentIntentId: paymentIntent.id,
          failureReason: paymentIntent.last_payment_error?.message || 'Payment failed',
        },
      }
    )
    logger.warn(`[Stripe Webhook] Initial 20% payment failed for booking ${bookingNumber}`)
  } else if (txnType === PAYMENT_TRANSACTION_TYPE.BALANCE_80) {
    if (SETTLED_STAGE.includes(booking.balancePayment.status)) return
    if (CLOSED_BOOKING.includes(booking.status)) return

    // Whoever started the charge sets the status: paying early and failing must change nothing
    if (
      booking.balancePayment.status === PAYMENT_STAGE_STATUS.FAILED &&
      !booking.balancePayment.rectificationDeadline
    ) {
      booking.balancePayment.rectificationDeadline = moment().add(2, 'hours').toDate()
      await booking.save()
    }

    await PaymentTransaction.findOneAndUpdate(
      {
        status: UNSETTLED_TXN,
        $or: [
          { stripePaymentIntentId: paymentIntent.id },
          { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.BALANCE_80 },
        ],
      },
      {
        $set: {
          status: PAYMENT_STATUS.FAILED,
          stripePaymentIntentId: paymentIntent.id,
          failureReason: paymentIntent.last_payment_error?.message || 'Payment failed',
        },
      }
    )

    logger.warn(`[Stripe Webhook] 80% balance charge failed for booking ${bookingNumber}`)
  }
}

// PaymentIntent Canceled Event
const handlePaymentIntentCanceled = async (paymentIntent: Stripe.PaymentIntent) => {
  const invoiceId = (paymentIntent as any).invoice
  // If this PaymentIntent was automatically generated for an invoice that was settled out-of-band, ignore it
  if (invoiceId) {
    logger.info(
      `[Stripe Webhook] Ignoring canceled invoice PaymentIntent ${paymentIntent.id} (invoice: ${invoiceId})`
    )
    return
  }

  const metadata = paymentIntent.metadata || {}
  const bookingNumber = metadata.bookingNumber
  if (!bookingNumber) return

  // Only an abandoned deposit can end a booking; a canceled balance attempt leaves it open
  const booking =
    metadata.type === PAYMENT_TRANSACTION_TYPE.INITIAL_20
      ? await Booking.findOne({ bookingNumber })
      : null
  // Cancelling the attempt on quote accept leaves the quote open for another card
  if (booking && !(booking.source === 'quote' && metadata.source === 'quote')) {
    await cancelUnpaidQuickBooking(
      booking,
      paymentIntent.id,
      'Booking PaymentIntent canceled - platform credit reversed'
    )
  }

  await PaymentTransaction.findOneAndUpdate(
    { stripePaymentIntentId: paymentIntent.id, status: UNSETTLED_TXN },
    { $set: { status: PAYMENT_STATUS.FAILED, failureReason: 'PaymentIntent canceled' } }
  )
}

// Charge Refunded Event (Cancellation / Refund processed via Stripe)
const handleChargeRefunded = async (charge: Stripe.Charge) => {
  const paymentIntentId =
    typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : (charge.payment_intent as any)?.id

  const bookingNumber = charge.metadata?.bookingNumber

  // A goodwill or partial refund changes nothing on the booking
  if (!charge.refunded) {
    logger.info(`[Stripe Webhook] Partial refund on charge ${charge.id}: booking left as it is`)
    return
  }

  // 1. Update PaymentTransaction to REFUNDED
  const txn = paymentIntentId
    ? await PaymentTransaction.findOneAndUpdate(
        { stripePaymentIntentId: paymentIntentId },
        { $set: { status: PAYMENT_STATUS.REFUNDED } },
        { new: true }
      )
    : null

  // 2. Find associated Booking
  const booking = await Booking.findOne({
    $or: [
      ...(bookingNumber ? [{ bookingNumber }] : []),
      ...(txn?.booking ? [{ _id: txn.booking }] : []),
      ...(paymentIntentId
        ? [
            { 'initialPayment.stripePaymentIntentId': paymentIntentId },
            { 'balancePayment.stripePaymentIntentId': paymentIntentId },
          ]
        : []),
    ],
  }).populate('customer artist')

  if (!booking) {
    logger.warn(`[Stripe Webhook] charge.refunded: No booking found for charge ${charge.id}`)
    return
  }

  // Read before the stages are marked refunded: only a taken deposit used up the promo code
  const depositWasTaken = booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED

  // 3. Mark stage payment status as REFUNDED
  if (paymentIntentId && booking.initialPayment.stripePaymentIntentId === paymentIntentId) {
    booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }
  if (paymentIntentId && booking.balancePayment.stripePaymentIntentId === paymentIntentId) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }

  // A refunded duplicate charge, or one of two payments, does not cancel the booking
  const stages = [booking.initialPayment, booking.balancePayment]
  const knownIntents = stages.map((stage) => stage?.stripePaymentIntentId).filter(Boolean)
  const isDuplicate = knownIntents.length > 0 && !knownIntents.includes(paymentIntentId || '')
  const otherStagePaid = stages.some(
    (stage) =>
      stage?.status === PAYMENT_STAGE_STATUS.CAPTURED &&
      (stage.amount || 0) > 0 &&
      stage.stripePaymentIntentId !== paymentIntentId
  )
  const isAlreadyCancelled =
    booking.status === BOOKING_STATUS.CANCELLED || booking.status === BOOKING_STATUS.DECLINED
  if (isDuplicate || (otherStagePaid && !isAlreadyCancelled)) {
    if (!isDuplicate) await booking.save()
    logger.warn(
      `[Stripe Webhook] Refund on booking ${booking.bookingNumber} covers only ${isDuplicate ? 'an extra charge' : 'one payment'}: not cancelled`
    )
    return
  }

  // 4. Release promo code if not already released and booking wasn't already cancelled
  const customerId = (booking.customer as any)?._id || booking.customer

  if (!isAlreadyCancelled) {
    await releaseBookingPromo(booking, depositWasTaken)
  }

  // 5. Handle Wallet Credit properly at cancellation time:

  // A. Restore original platform credit if customer applied wallet credit on booking and not already restored
  if (booking.platformCreditApplied > 0) {
    const alreadyRestored = await WalletLedger.findOne({
      booking: (booking as any)._id,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      description: { $not: /payment failed/i },
    })
    if (!alreadyRestored) {
      await walletServices.creditUserWallet({
        userId: customerId,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: (booking as any)._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Stripe cancellation refund for booking #${booking.bookingNumber} - original platform credit restored`,
      })
      logger.info(
        `[Stripe Webhook] Restored $${booking.platformCreditApplied} AUD platform credit for booking ${booking.bookingNumber}`
      )
    }
  }

  // B. Compensation for artist cancellation (Disabled per business requirement, kept commented for future use)
  /*
  if (booking.cancelledByRole === 'artist' || charge.metadata?.cancelledBy === 'artist') {
    const alreadyCompensated = await WalletLedger.findOne({
      booking: (booking as any)._id,
      source: WALLET_SOURCE.ARTIST_COMPENSATION,
    })
    if (!alreadyCompensated) {
      await walletServices.creditUserWallet({
        userId: customerId,
        amount: 15,
        source: WALLET_SOURCE.ARTIST_COMPENSATION,
        bookingId: (booking as any)._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Compensation for professional cancellation on booking #${booking.bookingNumber}`,
      })
      logger.info(
        `[Stripe Webhook] Credited $15 AUD artist cancellation compensation to customer wallet for booking ${booking.bookingNumber}`
      )
    }
  }
  */

  // C. Artist Penalty Check (if cancelled by artist and not yet recorded):
  if (booking.cancelledByRole === 'artist' || charge.metadata?.cancelledBy === 'artist') {
    const alreadyPenalized = await Penalty.findOne({ booking: (booking as any)._id })
    if (!alreadyPenalized) {
      const artistId = (booking.artist as any)?._id || booking.artist
      const artistProfile = await ArtistProfile.findOne({ user: artistId })
      if (artistProfile) {
        artistProfile.cancelBookingCount = (artistProfile.cancelBookingCount || 0) + 1
        const platformSettings = await PlatformSettings.getSettings()
        const appointmentDateTime = bookingStart(booking)
        const hoursUntilAppointment = appointmentDateTime.isValid()
          ? appointmentDateTime.diff(moment(), 'hours', true)
          : 0

        const penaltyCalc = calculateArtistCancellationPenalty(
          booking.totalBookingPrice || booking.grossAmount || 0,
          hoursUntilAppointment,
          platformSettings
        )

        if (penaltyCalc.penaltyAmount > 0) {
          artistProfile.isPenaltyRequired = true
          await Penalty.create({
            booking: (booking as any)._id,
            bookingNumber: booking.bookingNumber,
            customer: (booking.customer as any)?._id || booking.customer,
            artist: artistId,
            bookingAmount: booking.totalBookingPrice || booking.grossAmount || 0,
            budgetTier: penaltyCalc.budgetTier,
            timeframeTier: penaltyCalc.timeframeTier,
            penaltyAmount: penaltyCalc.penaltyAmount,
            currency: 'AUD',
            reason: 'Professional cancelled appointment (refunded via Stripe)',
            isPenaltyRequired: true,
            status: PENALTY_STATUS.PENDING,
            deductedFromWallet: false,
          })
          logger.warn(
            `[Stripe Webhook] Flagged artist ${artistId} with $${penaltyCalc.penaltyAmount} AUD penalty for refund on booking ${booking.bookingNumber}`
          )
        }
        await artistProfile.save()
      }
    }
  }

  // 6. Void or issue credit note for customer and artist Stripe invoices
  await bookingServices.voidOrCreditNoteInvoice(booking.stripeInvoiceId, booking.bookingNumber)
  await bookingServices.voidOrCreditNoteInvoice(
    booking.artistStripeInvoiceId,
    booking.bookingNumber
  )

  // 7. Update booking status if not already set
  if (!isAlreadyCancelled) {
    booking.status = BOOKING_STATUS.CANCELLED
    booking.cancelledAt = new Date()
    booking.cancellationReason = 'Refund completed via Stripe'
  }
  await booking.save()

  logger.info(
    `[Stripe Webhook] Successfully processed charge.refunded for booking ${booking.bookingNumber}`
  )
}

// Checkout Session Completed Event (e.g. Penalty Settlement paid directly on Stripe Checkout)
const handleCheckoutSessionCompleted = async (session: Stripe.Checkout.Session) => {
  const metadata = session.metadata || {}
  if (metadata.type === 'PENALTY_SETTLEMENT') {
    const penaltyId = metadata.penaltyId
    const artistId = metadata.artistId

    if (!penaltyId || !artistId) return

    const penalty = await Penalty.findById(penaltyId)
    if (penalty?.status === PENALTY_STATUS.WAIVED && session.payment_intent) {
      const intent = session.payment_intent
      await stripe.refunds.create(
        { payment_intent: typeof intent === 'string' ? intent : intent.id },
        { idempotencyKey: `waived-penalty-${session.id}` }
      )
      logger.warn(`[Stripe Webhook] Refunded payment for waived penalty ${penaltyId}`)
      return
    }
    if (penalty && penalty.status === PENALTY_STATUS.PENDING) {
      penalty.status = PENALTY_STATUS.PAID
      penalty.paidAt = new Date()
      penalty.stripeCheckoutSessionId = session.id
      if (session.payment_intent) {
        penalty.stripePaymentIntentId =
          typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent.id
      }
      await penalty.save()

      // A quote advance repaid this way is no longer money the professional holds
      if ((penalty.advanceRecoveryAmount || 0) > 0) {
        const reversalId = `TXN-${penalty.bookingNumber}-ADVANCE-REVERSAL`
        await PaymentTransaction.findOneAndUpdate(
          { transactionId: reversalId },
          {
            $set: {
              transactionId: reversalId,
              booking: penalty.booking,
              user: penalty.customer,
              artist: penalty.artist,
              type: PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER,
              gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
              status: PAYMENT_STATUS.REFUNDED,
              currency: 'AUD',
              amount: penalty.advanceRecoveryAmount,
              artistNetShare: 0,
            },
          },
          { upsert: true }
        )
      }
      logger.info(
        `[Stripe Webhook] Penalty ${penaltyId} paid via Stripe Checkout by artist ${artistId}`
      )

      // Create PaymentTransaction audit record for penalty settlement
      const paymentIntentId = penalty.stripePaymentIntentId || null
      // A retrieved quote advance is not a platform fee, so no GST split on that part
      const feePortion = round2(penalty.penaltyAmount - (penalty.advanceRecoveryAmount || 0))
      const marketplaceFee = round2(feePortion / 1.1)
      const marketplaceFeeGst = round2(feePortion - marketplaceFee)

      const existingTxn = await PaymentTransaction.findOne({
        $or: [
          { transactionId: `TXN-${penalty.bookingNumber}-PENALTY` },
          ...(paymentIntentId ? [{ stripePaymentIntentId: paymentIntentId }] : []),
        ],
      })

      if (existingTxn) {
        existingTxn.status = PAYMENT_STATUS.SUCCEEDED
        if (paymentIntentId) existingTxn.stripePaymentIntentId = paymentIntentId
        await existingTxn.save()
      } else {
        await PaymentTransaction.create({
          transactionId: `TXN-${penalty.bookingNumber}-PENALTY`,
          booking: penalty.booking,
          bookingGroupId: `GRP-${penalty.bookingNumber}`,
          user: penalty.artist,
          artist: penalty.artist,
          type: PAYMENT_TRANSACTION_TYPE.PENALTY,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          status: PAYMENT_STATUS.SUCCEEDED,
          currency: penalty.currency || 'AUD',
          amount: penalty.penaltyAmount,
          platformCreditUsed: 0,
          marketplaceFee,
          marketplaceFeeGst,
          stripeFeeBorne: 0,
          artistNetShare: 0,
          stripePaymentIntentId: paymentIntentId,
        })
      }
      logger.info(
        `[Stripe Webhook] PaymentTransaction created for penalty #${penalty._id} on booking ${penalty.bookingNumber}`
      )

      // Check if artist has any remaining PENDING penalties
      const remainingPending = await Penalty.countDocuments({
        artist: artistId,
        status: PENALTY_STATUS.PENDING,
      })

      // If 0 remaining pending penalties, restore artist profile visibility and un-suspend account
      if (remainingPending === 0) {
        await Promise.all([
          ArtistProfile.findOneAndUpdate(
            { user: artistId },
            { $set: { isPenaltyRequired: false } }
          ),
          User.findOneAndUpdate(
            { _id: artistId, status: AuthStatus.SUSPENDED },
            { $set: { status: AuthStatus.ACTIVE } }
          ),
        ])
        logger.info(
          `[Stripe Webhook] All penalties cleared for artist ${artistId}. Artist profile re-enabled and account restored to ACTIVE.`
        )
      }
    }
  }
}

const listenStripeEventsForPlatformAccount = async (event: Stripe.Event) => {
  switch (event.type) {
    case 'payment_intent.succeeded':
      await handlePaymentIntentSucceeded(event.data.object as Stripe.PaymentIntent)
      break
    case 'payment_intent.payment_failed':
      await handlePaymentIntentFailed(event.data.object as Stripe.PaymentIntent)
      break
    case 'payment_intent.canceled':
      await handlePaymentIntentCanceled(event.data.object as Stripe.PaymentIntent)
      break
    case 'charge.refunded':
      await handleChargeRefunded(event.data.object as Stripe.Charge)
      break
    case 'invoice.payment_succeeded':
      await handleInvoicePaymentSucceeded(event.data.object as Stripe.Invoice)
      break
    case 'checkout.session.completed':
      await handleCheckoutSessionCompleted(event.data.object as Stripe.Checkout.Session)
      break
    default:
      logger.info(`[Stripe Webhook] Unhandled event type: ${event.type}`)
  }

  return { received: true }
}

const listenStripeEventsForConnectedAccount = async (event: Stripe.Event) => {
  switch (event.type) {
    case 'account.updated':
      await handleAccountUpdated(event)
      break
    default:
      logger.info(`[Stripe Webhook] Unhandled event type: ${event.type}`)
  }

  return { received: true }
}

export const stripeServices = {
  listenStripeEventsForPlatformAccount,
  listenStripeEventsForConnectedAccount,
}
