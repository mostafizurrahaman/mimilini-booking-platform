/**
 * Money rules for accepted quote bookings (docs/Quote-Cancellation-Rules.md):
 * customer / professional cancellation, failed balance retry and professional no-show.
 */
import {
  Account,
  ArtistBlockedDate,
  ArtistProfile,
  ArtistServices,
  AuthStatus,
  BLOCKED_DATE_TYPES,
  Booking,
  BOOKING_SOURCE,
  BOOKING_STATUS,
  BOOKING_TIMELINE_MILESTONE,
  NOTIFICATION_TYPE,
  PAYMENT_GATEWAY,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  PaymentTransaction,
  Penalty,
  PENALTY_STATUS,
  PlatformSettings,
  PromoCode,
  PromoCodeUsage,
  User,
  WalletLedger,
  WALLET_SOURCE,
  type IUser,
} from '@repo/db'
import { AppError } from '@repo/shared'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { stripe } from '@app/libs/stripe'
import configs from '@app/configs'
import { logger } from '@app/libs/logger'
import { transferArtistPayout } from '@app/libs/artist-payout'
import { walletServices } from '../Wallet/wallet.services'
import { notificationServices } from '../Notification/notification.services'
import { emitBookingStatusUpdate } from '../Chat/chat.socket'
import { bookingServices } from '../Booking/booking.services'
import { generateAndUploadCreditNotePdf } from '../Booking/booking.pdf.generator'
import {
  calculateArtistCancellationPenalty,
  calculateQuoteCancellation,
  isQuoteLate,
  QUOTE_CREDIT_MONTHS,
  round2,
  type TQuoteCancelBy,
} from '../Booking/booking.utils'
import { finaliseQuoteBalance, releaseQuoteAdvance, withQuoteLock } from '../../jobs/quote.jobs'

import { bookingStart } from '@app/libs/timezone'

const CANCELLABLE = [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED]

const idOf = (v: any): string => String(v?._id || v)

const appointmentOf = (booking: any) => bookingStart(booking)

const notify = async (payload: any) => {
  try {
    await notificationServices.sendNotification(payload)
  } catch (err) {
    logger.warn('[Quote Cancellation] notification failed:', err)
  }
}

const isSandboxTransferError = (err: any) =>
  err?.message?.includes('service agreement') && configs.nodeEnv !== 'production'

/** What the professional was actually sent as advance (0 if not released yet). */
const advanceSent = (booking: any): number =>
  booking.advancePayment?.releasedAt
    ? round2(Math.max(0, (booking.advancePayment.amount || 0) - (booking.stripeAdvanceFee || 0)))
    : 0

/** Takes the advance back from the professional's Stripe account. */
const retrieveAdvance = async (booking: any): Promise<boolean> => {
  const sent = advanceSent(booking)
  if (sent <= 0) return true

  const transferId = booking.advancePayment?.stripeTransferId
  let reversalId: string | null = null
  // No transfer id = sandbox bypass, nothing moved at Stripe.
  if (transferId) {
    try {
      const reversal = await stripe.transfers.createReversal(
        transferId,
        {
          amount: Math.round(sent * 100),
          metadata: { bookingId: booking._id.toString(), type: 'QUOTE_ADVANCE_REVERSAL' },
        },
        { idempotencyKey: `quote-advance-reversal-${booking._id}` }
      )
      reversalId = reversal.id
    } catch (err: any) {
      logger.warn(
        `[Quote Cancellation] Could not retrieve advance for #${booking.bookingNumber}: ${err?.message}`
      )
      return false
    }
  }

  await PaymentTransaction.findOneAndUpdate(
    { transactionId: `TXN-${booking.bookingNumber}-ADVANCE-REVERSAL` },
    {
      $set: {
        transactionId: `TXN-${booking.bookingNumber}-ADVANCE-REVERSAL`,
        booking: booking._id,
        bookingGroupId: booking.bookingGroupId,
        user: idOf(booking.customer),
        artist: idOf(booking.artist),
        type: PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER,
        gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
        status: PAYMENT_STATUS.REFUNDED,
        currency: 'AUD',
        amount: sent,
        artistNetShare: 0,
        ...(reversalId ? { stripeTransferId: reversalId } : {}),
      },
    },
    { upsert: true }
  )
  return true
}

/** Late customer cancel: tops the professional up to their share. */
const payArtistShare = async (booking: any, amount: number) => {
  if (amount <= 0) return
  const txnId = `TXN-${booking.bookingNumber}-LATE-CANCEL`
  let transferId: string | undefined
  let done = false
  let failure: string | null = 'Professional Stripe Connected Account not found'

  const account = await Account.findOne({ user: idOf(booking.artist) })
  if (account?.account) {
    try {
      const transfer = await transferArtistPayout({
        txnId,
        bookingId: booking._id.toString(),
        amount,
        destination: account.account,
      })
      transferId = transfer.id
      done = true
    } catch (err: any) {
      done = isSandboxTransferError(err)
      failure = err?.message || 'Professional payout transfer pending available balance'
    }
  }

  // PENDING rows ending in -LATE-CANCEL are retried by processPendingArtistPayouts
  await PaymentTransaction.findOneAndUpdate(
    { transactionId: txnId },
    {
      $set: {
        transactionId: txnId,
        booking: booking._id,
        bookingGroupId: booking.bookingGroupId,
        user: idOf(booking.customer),
        artist: idOf(booking.artist),
        type: PAYMENT_TRANSACTION_TYPE.CANCELLATION_FEE,
        gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
        status: done ? PAYMENT_STATUS.SUCCEEDED : PAYMENT_STATUS.PENDING,
        currency: 'AUD',
        amount,
        artistNetShare: amount,
        failureReason: done ? null : failure,
        ...(transferId ? { stripeTransferId: transferId } : {}),
      },
    },
    { upsert: true }
  )
}

const creditCustomer = async (booking: any, amount: number, description: string) => {
  const userId = idOf(booking.customer)
  if (amount > 0) {
    const already = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.CANCELLATION_CREDIT,
    })
    if (!already) {
      await walletServices.creditUserWallet({
        userId: userId as any,
        amount,
        source: WALLET_SOURCE.CANCELLATION_CREDIT,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description,
        expiresInMonths: QUOTE_CREDIT_MONTHS,
      })
    }
  }
  if (booking.platformCreditApplied > 0) {
    const restored = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      description: { $not: /payment failed/i },
    })
    if (!restored) {
      await walletServices.creditUserWallet({
        userId: userId as any,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Booking #${booking.bookingNumber} cancelled - platform credit restored`,
        expiresInMonths: QUOTE_CREDIT_MONTHS,
      })
    }
  }
}

const releasePromo = async (booking: any) => {
  if (!booking.promoCode) return
  await PromoCode.findByIdAndUpdate(booking.promoCode, { $inc: { usageCount: -1 } })
  await PromoCodeUsage.deleteOne({ promoCode: booking.promoCode, user: idOf(booking.customer) })
}

const voidInvoices = async (booking: any) => {
  await bookingServices.voidOrCreditNoteInvoice(booking.stripeInvoiceId, booking.bookingNumber)
  await bookingServices.voidOrCreditNoteInvoice(booking.artistStripeInvoiceId, booking.bookingNumber)
}

/** Customer credit note: what was returned, what was not and why. */
const issueCreditNote = async (
  booking: any,
  data: {
    walletAmount: number
    notCharged: number
    notRefunded: Array<{ label: string; amount: number }>
  }
) => {
  try {
    const customer = await User.findById(idOf(booking.customer))
    const number = `CN-${booking.bookingNumber}`
    const url = await generateAndUploadCreditNotePdf({
      creditNoteNumber: number,
      originalInvoiceNumber: `INV-${booking.bookingNumber}`,
      bookingNumber: booking.bookingNumber,
      date: moment().tz('Australia/Sydney').format('DD MMM YYYY'),
      customerName: customer?.name || 'Valued Client',
      customerEmail: customer?.email || null,
      reason: booking.cancellationReason || 'Booking cancelled',
      reversedItems: [{ description: 'Quoted service (cancelled)', amount: booking.totalBookingPrice }],
      totalAdjustment: booking.totalBookingPrice,
      walletRefundAmount: round2(data.walletAmount + (booking.platformCreditApplied || 0)),
      cardRefundAmount: 0,
      voidedAmount: data.notCharged,
      notRefunded: data.notRefunded.filter((line) => line.amount > 0),
    })
    await Booking.updateOne(
      { _id: booking._id },
      { $set: { creditNoteId: number, creditNotePdfUrl: url, customCreditNotePdf: url } }
    )
    booking.creditNoteId = number
    booking.creditNotePdfUrl = url
    booking.customCreditNotePdf = url
  } catch (err: any) {
    logger.warn(`[Quote Cancellation] credit note failed: ${err?.message}`)
  }
}

/** Professional's document: the advance reversal and any late-cancel share, as separate lines. */
const issueArtistAdjustment = async (
  booking: any,
  lines: Array<{ description: string; amount: number }>
) => {
  const items = lines.filter((line) => line.amount !== 0)
  if (!items.length) return
  try {
    const artist = await User.findById(idOf(booking.artist))
    const url = await generateAndUploadCreditNotePdf({
      title: 'PROFESSIONAL ADJUSTMENT NOTE',
      tableTitle: 'AMOUNTS TAKEN BACK / TO BE PAID BY YOU',
      totalLabel: 'Total:',
      recipientLabel: 'ISSUED TO (PROFESSIONAL):',
      fileName: `artist-adjustment-${booking.bookingNumber}.pdf`,
      creditNoteNumber: `ADJ-${booking.bookingNumber}`,
      originalInvoiceNumber: `RCTI-${booking.bookingNumber}`,
      bookingNumber: booking.bookingNumber,
      date: moment().tz('Australia/Sydney').format('DD MMM YYYY'),
      customerName: artist?.name || 'Professional',
      customerEmail: artist?.email || null,
      reason: booking.cancellationReason || 'Booking cancelled',
      reversedItems: items,
      totalAdjustment: round2(items.reduce((sum, line) => sum + line.amount, 0)),
      walletRefundAmount: 0,
      cardRefundAmount: 0,
      voidedAmount: 0,
    })
    await Booking.updateOne({ _id: booking._id }, { $set: { artistCustomPdf: url } })
    booking.artistCustomPdf = url
  } catch (err: any) {
    logger.warn(`[Quote Cancellation] professional adjustment note failed: ${err?.message}`)
  }
}

/** Same tiers and suspension rule as normal bookings, plus any advance we could not retrieve. */
const penaliseArtist = async (
  booking: any,
  hoursUntilAppointment: number,
  unrecovered: number,
  reason: string
) => {
  const artistId = idOf(booking.artist)
  const settings = await PlatformSettings.getSettings()
  const calc = calculateArtistCancellationPenalty(
    booking.totalBookingPrice || 0,
    hoursUntilAppointment,
    settings
  )
  const total = round2(calc.penaltyAmount + unrecovered)
  const suspend = hoursUntilAppointment <= 48

  if (total > 0) {
    await Penalty.create({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      customer: idOf(booking.customer),
      artist: artistId,
      bookingAmount: booking.totalBookingPrice,
      budgetTier: calc.budgetTier,
      timeframeTier: calc.timeframeTier,
      penaltyAmount: total,
      advanceRecoveryAmount: unrecovered,
      currency: 'AUD',
      reason:
        unrecovered > 0
          ? `${reason} (penalty $${calc.penaltyAmount} + advance not returned $${unrecovered})`
          : reason,
      isPenaltyRequired: true,
      status: PENALTY_STATUS.PENDING,
      deductedFromWallet: false,
    })
  }

  // updateOne, not save(): an old profile missing a required field must not stop a half-done cancel
  await ArtistProfile.updateOne(
    { user: artistId },
    {
      $inc: { cancelBookingCount: 1 },
      ...(total > 0 ? { $set: { isPenaltyRequired: true } } : {}),
    }
  )
  if (suspend) await User.findByIdAndUpdate(artistId, { status: AuthStatus.SUSPENDED })

  return { total, suspend }
}

/** The advance could not be reversed: record it as owed. Not a cancellation by the artist. */
const oweAdvance = async (booking: any, hours: number, amount: number, reason: string) => {
  const artistId = idOf(booking.artist)
  const settings = await PlatformSettings.getSettings()
  const calc = calculateArtistCancellationPenalty(booking.totalBookingPrice || 0, hours, settings)
  await Penalty.create({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    customer: idOf(booking.customer),
    artist: artistId,
    bookingAmount: booking.totalBookingPrice,
    budgetTier: calc.budgetTier,
    timeframeTier: calc.timeframeTier,
    penaltyAmount: amount,
    advanceRecoveryAmount: amount,
    currency: 'AUD',
    reason: `Advance not returned after the client cancelled: ${reason}`,
    isPenaltyRequired: true,
    status: PENALTY_STATUS.PENDING,
    deductedFromWallet: false,
  })
  await ArtistProfile.updateOne({ user: artistId }, { $set: { isPenaltyRequired: true } })
}

/** Cancels an accepted quote booking for the customer or the professional. */
export const cancelQuoteBooking = async (
  user: IUser,
  bookingId: string,
  by: Exclude<TQuoteCancelBy, 'artist_no_show'>,
  reason: string
) =>
  withQuoteLock(bookingId, async () => {
    // Atomic: blocks double cancel, started work, and a balance charge that is mid-flight
    const booking: any = await Booking.findOneAndUpdate(
      {
        _id: bookingId,
        source: BOOKING_SOURCE.QUOTE,
        status: { $in: CANCELLABLE },
        'balancePayment.status': { $ne: PAYMENT_STAGE_STATUS.PROCESSING },
      },
      {
        $set: {
          status: BOOKING_STATUS.CANCELLED,
          cancelledBy: user._id,
          cancelledByRole: by,
          cancellationReason: reason,
          cancelledAt: new Date(),
        },
      },
      { new: true }
    )
    if (!booking) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This booking cannot be cancelled now (work started, already closed, or a payment is in progress)'
      )
    }

    const hours = appointmentOf(booking).diff(moment(), 'hours', true)
    const isLate = isQuoteLate(hours)
    const depositPaid =
      booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED
        ? booking.initialPayment.amount || 0
        : 0
    const balancePaid =
      booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED
        ? booking.balancePayment.amount || 0
        : 0

    const result = calculateQuoteCancellation({
      by,
      isLate,
      depositPaid,
      balancePaid,
      depositFee: booking.stripeInitialFee || 0,
      balanceFee: booking.stripeBalanceFee || 0,
      advanceAmount: booking.advancePayment?.amount || 0,
    })

    if (booking.rescheduleRequest?.status === 'pending') {
      booking.rescheduleRequest.status = 'declined'
      booking.rescheduleRequest.respondedAt = new Date()
      booking.rescheduleRequest.declineReason = 'Cancelled: booking was cancelled'
    }

    await releasePromo(booking)
    await voidInvoices(booking)
    await creditCustomer(
      booking,
      result.customerCredit,
      `Quote booking #${booking.bookingNumber} cancelled by ${by === 'artist' ? 'professional' : 'client'} - platform credit (valid ${QUOTE_CREDIT_MONTHS} months)`
    )

    const sent = advanceSent(booking)
    const advanceGross = booking.advancePayment?.amount || 0
    let penalty = { total: 0, suspend: false }

    if (by === 'artist') {
      const retrieved = await retrieveAdvance(booking)
      penalty = await penaliseArtist(booking, hours, retrieved ? 0 : advanceGross, reason)
      await ArtistBlockedDate.findOneAndUpdate(
        { user: idOf(booking.artist), date: appointmentOf(booking).format('YYYY-MM-DD') },
        {
          $setOnInsert: {
            user: idOf(booking.artist),
            date: appointmentOf(booking).format('YYYY-MM-DD'),
            reason: BLOCKED_DATE_TYPES.OTHER,
            note: `Auto-blocked after cancelling confirmed booking #${booking.bookingNumber}`,
          },
        },
        { upsert: true }
      )
      await issueArtistAdjustment(booking, [
        { description: 'Advance (30%) taken back', amount: retrieved ? sent : 0 },
        { description: 'Cancellation penalty (to be paid)', amount: penalty.total },
      ])
    } else if (result.artistTotal <= 0 && sent > 0) {
      // Early cancel after the advance went out (balance paid early, or rescheduled later)
      const retrieved = await retrieveAdvance(booking)
      if (!retrieved) await oweAdvance(booking, hours, sent, reason)
      await issueArtistAdjustment(booking, [
        {
          description: retrieved ? 'Advance (30%) taken back' : 'Advance (30%) to be returned',
          amount: sent,
        },
      ])
    } else if (result.artistTotal > 0) {
      const topUp = round2(Math.max(0, result.artistTotal - sent))
      await payArtistShare(booking, topUp)
      // The share covers the advance; make sure the release job never pays it again
      if (booking.advancePayment && !booking.advancePayment.releasedAt) {
        booking.advancePayment.releasedAt = new Date()
      }
    }

    // Deposit stays "captured" when the platform keeps it
    if (depositPaid > 0 && result.platformKeeps === 0) {
      booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    }
    if (balancePaid > 0) booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    booking.depositForfeited = result.platformKeeps > 0
    booking.cancellationFeeCharged = round2(result.platformKeeps + result.artistTotal)
    booking.platformCreditIssued = result.customerCredit
    await booking.save()

    await issueCreditNote(booking, {
      walletAmount: result.customerCredit,
      notCharged: balancePaid > 0 ? 0 : booking.balancePayment.amount || 0,
      notRefunded: [
        { label: 'Deposit kept by Stunner Alert (late cancellation)', amount: result.platformKeeps },
        { label: 'Professional compensation (late cancellation)', amount: result.artistTotal },
        { label: 'Card processing fee', amount: result.processingFee },
      ],
    })

    const customerText = `You received $${result.customerCredit} AUD as Platform Credit (valid ${QUOTE_CREDIT_MONTHS} months).${result.platformKeeps > 0 ? ` The $${result.platformKeeps} AUD deposit is not refundable.` : ''}`
    const artistText =
      by === 'artist'
        ? `Booking cancelled.${penalty.total > 0 ? ` A penalty of $${penalty.total} AUD was issued.` : ''}${penalty.suspend ? ' Your account has been SUSPENDED for a last-moment cancellation.' : ''}`
        : result.artistTotal > 0
          ? `The client cancelled. Your compensation is $${result.artistTotal} AUD in total.`
          : sent > 0
            ? `The client cancelled. The advance of $${sent} AUD is taken back.`
            : 'The client cancelled the booking. No payout applies.'

    await bookingServices.recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.CANCELLED,
      milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
      title: 'Booking Cancelled',
      description: `Cancelled by ${by === 'artist' ? 'professional' : 'client'}.`,
      customerDescription: customerText,
      artistDescription: artistText,
      performedBy: user._id,
      performedByRole: by,
      note: reason,
      metadata: { ...result, isLate },
    })

    await Promise.all([
      notify({
        recipient: idOf(booking.customer),
        title: 'Booking Cancelled',
        message: `Booking #${booking.bookingNumber} was cancelled. ${customerText}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notify({
        recipient: idOf(booking.artist),
        title: 'Booking Cancelled',
        message: `Booking #${booking.bookingNumber}: ${artistText}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
    emitBookingStatusUpdate(booking)

    const nearbyAlternativeArtists =
      by === 'artist'
        ? await ArtistServices.find({ isActive: true, artist: { $ne: idOf(booking.artist) } })
            .limit(6)
            .populate('artist', 'name profileImage')
            .populate('category', 'name')
            .lean()
        : []

    return {
      message: by === 'artist' ? artistText : `Booking cancelled. ${customerText}`,
      booking,
      nearbyAlternativeArtists,
    }
  })

/** 80% failed: one more try after 2 hours, then cancel and keep the deposit. */
export const retryFailedQuoteBalances = async () => {
  const due = await Booking.find({
    source: BOOKING_SOURCE.QUOTE,
    status: { $in: CANCELLABLE },
    'balancePayment.status': PAYMENT_STAGE_STATUS.FAILED,
    'balancePayment.rectificationDeadline': { $lte: new Date() },
  }).select('_id')

  for (const { _id } of due) {
    try {
      await retryOne(_id.toString())
    } catch (err: any) {
      logger.error(`[Quote Balance Retry] ${_id}: ${err?.message}`)
    }
  }
}

const retryOne = async (bookingId: string) => {
  const booking: any = await Booking.findOneAndUpdate(
    { _id: bookingId, 'balancePayment.status': PAYMENT_STAGE_STATUS.FAILED },
    {
      $set: {
        'balancePayment.status': PAYMENT_STAGE_STATUS.PROCESSING,
        'balancePayment.paidAt': new Date(),
      },
    },
    { new: true }
  )
  if (!booking) return

  let paymentIntentId: string | null = null
  if (booking.stripePaymentMethodId) {
    try {
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount: Math.round(booking.balancePayment.amount * 100),
          currency: 'aud',
          payment_method: booking.stripePaymentMethodId,
          ...(booking.stripeCustomerId ? { customer: booking.stripeCustomerId } : {}),
          off_session: true,
          confirm: true,
          transfer_group: booking.bookingGroupId || `GRP-${booking.bookingNumber}`,
          metadata: {
            bookingId,
            bookingNumber: booking.bookingNumber,
            type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
          },
        },
        { idempotencyKey: `quote-balance-retry-${bookingId}` }
      )
      if (paymentIntent.status === 'succeeded') paymentIntentId = paymentIntent.id
    } catch (err: any) {
      logger.warn(`[Quote Balance Retry] #${booking.bookingNumber} failed: ${err?.message}`)
    }
  }

  if (paymentIntentId) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.CAPTURED
    booking.balancePayment.paidAt = new Date()
    booking.balancePayment.stripePaymentIntentId = paymentIntentId
    await booking.save()
    await PaymentTransaction.findOneAndUpdate(
      { transactionId: `TXN-${booking.bookingNumber}-02` },
      {
        $set: {
          booking: booking._id,
          bookingGroupId: booking.bookingGroupId,
          user: booking.customer,
          artist: booking.artist,
          type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          status: PAYMENT_STATUS.SUCCEEDED,
          currency: 'AUD',
          amount: booking.balancePayment.amount,
          stripePaymentIntentId: paymentIntentId,
          stripeFeeBorne: booking.stripeBalanceFee,
          artistNetShare: booking.artistNetPayout,
        },
      },
      { upsert: true }
    )
    if (booking.stripeInvoiceId) {
      await stripe.invoices
        .pay(booking.stripeInvoiceId, { paid_out_of_band: true })
        .catch(() => null)
    }
    await finaliseQuoteBalance(booking)
    await releaseQuoteAdvance(bookingId)
    emitBookingStatusUpdate(booking)
    return
  }

  const reason = 'Remaining balance could not be charged after a retry'
  const deposit = booking.initialPayment.amount || 0
  booking.status = BOOKING_STATUS.CANCELLED
  booking.balancePayment.status = PAYMENT_STAGE_STATUS.FAILED
  booking.balancePayment.paidAt = null
  booking.cancelledByRole = 'system'
  booking.cancellationReason = reason
  booking.cancelledAt = new Date()
  booking.depositForfeited = true
  booking.cancellationFeeCharged = deposit
  booking.platformCreditIssued = 0
  await booking.save()

  await releasePromo(booking)
  await voidInvoices(booking)
  await creditCustomer(booking, 0, '')
  await issueCreditNote(booking, {
    walletAmount: 0,
    notCharged: booking.balancePayment.amount || 0,
    notRefunded: [{ label: 'Deposit kept by Stunner Alert (balance not paid)', amount: deposit }],
  })
  await bookingServices.recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.CANCELLED,
    milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
    title: 'Booking Cancelled',
    description: reason,
    performedByRole: 'system',
  })
  await Promise.all(
    [booking.customer, booking.artist].map((recipient) =>
      notify({
        recipient: idOf(recipient),
        title: 'Booking Cancelled',
        message: `Booking #${booking.bookingNumber} was cancelled: ${reason.toLowerCase()}.`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      })
    )
  )
  emitBookingStatusUpdate(booking)
}

/** Customer says the professional did not turn up (from 15 minutes after the start). */
export const reportArtistNoShow = async (
  user: IUser,
  bookingId: string,
  payload: { reason?: string } = {}
) => {
  const booking: any = await Booking.findById(bookingId)
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  if (idOf(booking.customer) !== idOf(user)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the client can report this')
  }
  if (booking.source !== BOOKING_SOURCE.QUOTE) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This report is only available for quote bookings')
  }
  if (!CANCELLABLE.includes(booking.status)) {
    throw new AppError(httpStatus.BAD_REQUEST, `Cannot report for a '${booking.status}' booking`)
  }
  if (moment().isBefore(appointmentOf(booking).add(15, 'minutes'))) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You can report this 15 minutes after the appointment start time'
    )
  }

  booking.status = BOOKING_STATUS.NO_SHOW_PENDING
  booking.noShowDetails = {
    reportedBy: user._id,
    reportedAt: new Date(),
    reason: payload.reason || 'Professional did not arrive',
    isSafetyConcern: false,
    isApproved: false,
  }
  await booking.save()

  await bookingServices.recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED,
    title: 'Professional No-Show Reported',
    description: 'Client reported that the professional did not arrive',
    performedBy: user._id,
    performedByRole: 'customer',
  })

  await notify({
    recipient: idOf(booking.artist),
    title: 'No-Show Reported',
    message: `The client reported that you did not arrive for booking #${booking.bookingNumber}. Admin will review it.`,
    type: NOTIFICATION_TYPE.GENERAL,
    bookingId: booking._id,
    bookingNumber: booking.bookingNumber,
    actionUrl: `/bookings/${booking._id}`,
  })

  return { message: 'Report submitted. An admin will verify it.', booking }
}

/** Admin decision on a professional no-show report. */
export const verifyArtistNoShow = async (
  admin: IUser,
  bookingId: string,
  payload: { isApproved: boolean; adminNotes?: string }
) =>
  withQuoteLock(bookingId, async () => {
    const booking: any = await Booking.findById(bookingId)
    if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
    if (
      booking.status !== BOOKING_STATUS.NO_SHOW_PENDING ||
      !booking.noShowDetails ||
      idOf(booking.noShowDetails.reportedBy) !== idOf(booking.customer)
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, 'No professional no-show report is pending')
    }

    booking.noShowDetails.verifiedBy = admin._id
    booking.noShowDetails.verifiedAt = new Date()
    booking.noShowDetails.isApproved = payload.isApproved
    booking.noShowDetails.adminNotes = payload.adminNotes

    if (!payload.isApproved) {
      booking.status = BOOKING_STATUS.CONFIRMED
      await booking.save()
      await bookingServices.recordBookingHistory({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        status: booking.status,
        milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED,
        title: 'No-Show Claim Rejected',
        description: 'Admin rejected the professional no-show report',
        performedBy: admin._id,
        performedByRole: 'admin',
        metadata: { reported: 'professional', isApproved: false },
      })
      await Promise.all(
        [
          {
            recipient: idOf(booking.customer),
            message: `Your no-show report for booking #${booking.bookingNumber} was reviewed and not upheld. Your booking remains active.`,
          },
          {
            recipient: idOf(booking.artist),
            message: `The no-show report on booking #${booking.bookingNumber} was reviewed and dismissed. Your booking remains active.`,
          },
        ].map((target) =>
          notify({
            ...target,
            title: 'No-Show Claim Rejected',
            type: NOTIFICATION_TYPE.GENERAL,
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            actionUrl: `/bookings/${booking._id}`,
          })
        )
      )
      return { message: 'Report rejected. The booking stays confirmed.', booking }
    }

    const depositPaid =
      booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED
        ? booking.initialPayment.amount || 0
        : 0
    const balancePaid =
      booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED
        ? booking.balancePayment.amount || 0
        : 0
    const { customerCredit } = calculateQuoteCancellation({
      by: 'artist_no_show',
      isLate: true,
      depositPaid,
      balancePaid,
      depositFee: booking.stripeInitialFee || 0,
      balanceFee: booking.stripeBalanceFee || 0,
      advanceAmount: booking.advancePayment?.amount || 0,
    })

    booking.status = BOOKING_STATUS.CANCELLED
    booking.cancelledBy = admin._id
    booking.cancelledByRole = 'artist'
    booking.cancellationReason = 'Professional did not arrive (verified by admin)'
    booking.cancelledAt = new Date()

    await releasePromo(booking)
    await voidInvoices(booking)
    await creditCustomer(
      booking,
      customerCredit,
      `Booking #${booking.bookingNumber} - professional did not arrive, full amount credited`
    )
    const sent = advanceSent(booking)
    const retrieved = await retrieveAdvance(booking)
    // hours = 0: the "within 48 hours" penalty tier and suspension
    const penalty = await penaliseArtist(
      booking,
      0,
      retrieved ? 0 : booking.advancePayment?.amount || 0,
      'Professional did not arrive'
    )

    if (depositPaid > 0) booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    if (balancePaid > 0) booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    booking.depositForfeited = false
    booking.platformCreditIssued = customerCredit
    await booking.save()

    await issueCreditNote(booking, {
      walletAmount: customerCredit,
      notCharged: balancePaid > 0 ? 0 : booking.balancePayment.amount || 0,
      notRefunded: [],
    })
    await issueArtistAdjustment(booking, [
      { description: 'Advance (30%) taken back', amount: retrieved ? sent : 0 },
      { description: 'No-show penalty (to be paid)', amount: penalty.total },
    ])

    await bookingServices.recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.CANCELLED,
      milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
      title: 'Professional No-Show Verified',
      description: booking.cancellationReason,
      performedBy: admin._id,
      performedByRole: 'admin',
    })
    await Promise.all([
      notify({
        recipient: idOf(booking.customer),
        title: 'Full refund to your wallet',
        message: `$${customerCredit} AUD was added to your wallet for booking #${booking.bookingNumber}.`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notify({
        recipient: idOf(booking.artist),
        title: 'No-Show Verified',
        message: `Your no-show on booking #${booking.bookingNumber} was verified. Penalty $${penalty.total} AUD; your account is suspended.`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
    emitBookingStatusUpdate(booking)

    return { message: 'Professional no-show verified. The client was fully credited.', booking }
  })
