import { toStoredDate } from '@app/libs/timezone'
import moment from 'moment-timezone'
import {
  Account,
  Booking,
  BOOKING_SOURCE,
  BOOKING_STATUS,
  BOOKING_TIMELINE_MILESTONE,
  NOTIFICATION_TYPE,
  PaymentTransaction,
  User,
  PAYMENT_GATEWAY,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  QUOTE_STATUS,
  getBookingTimes,
} from '@repo/db'
import configs from '@app/configs'
import { logger } from '@app/libs/logger'
import { stripe } from '@app/libs/stripe'
import { emitBookingStatusUpdate } from '../modules/Chat/chat.socket'
import { bookingServices } from '../modules/Booking/booking.services'
import { notificationServices } from '../modules/Notification/notification.services'
import { round2 } from '../modules/Booking/booking.utils'

/** The server can stop after charging and before saving the acceptance. */
const refundUnrecordedQuoteCharge = async (booking: any) => {
  try {
    const customer = await User.findById(booking.customer).select('stripeCustomerId')
    if (!customer?.stripeCustomerId) return

    const intents = await stripe.paymentIntents.list({
      customer: customer.stripeCustomerId,
      limit: 100,
    })
    for (const intent of intents.data) {
      if (
        intent.status !== 'succeeded' ||
        intent.metadata?.source !== 'quote' ||
        intent.metadata?.bookingId !== String(booking._id)
      ) {
        continue
      }
      await stripe.refunds.create(
        { payment_intent: intent.id },
        { idempotencyKey: `quote-stray-${intent.id}` }
      )
      logger.error(
        `[Quote Expiry] Refunded unrecorded charge ${intent.id} on #${booking.bookingNumber}`
      )
    }
  } catch (err: any) {
    logger.error(
      `[Quote Expiry] Could not check #${booking.bookingNumber} for an unrecorded charge: ${err?.message}`
    )
  }
}

/**
 * Expire Quotes Job (frees the held slot):
 *  - artist never priced it within `quote.respondBy`
 *  - customer never accepted within `quote.validUntil`
 *  - the event start time arrived without an accepted quote
 * Nothing was ever charged for these, so there is no money to undo.
 */
export const processExpiredQuotes = async () => {
  try {
    const now = new Date()
    const candidates = await Booking.find({
      source: BOOKING_SOURCE.QUOTE,
      status: BOOKING_STATUS.REQUESTED,
      $or: [
        { 'quote.status': QUOTE_STATUS.REQUESTED, 'quote.respondBy': { $lte: now } },
        { 'quote.status': QUOTE_STATUS.QUOTED, 'quote.validUntil': { $lte: now } },
        { bookingDate: { $lte: toStoredDate(moment().add(1, 'day').format('YYYY-MM-DD')) } },
      ],
    })

    for (const booking of candidates) {
      // The date query is deliberately wide; decide "event day reached" in the booking's zone.
      const times = getBookingTimes(booking)
      const eventDayReached =
        !!times && moment().tz(times.timezone).format('YYYY-MM-DD') >= times.bookingDateLocal
      const deadline =
        booking.quote?.status === QUOTE_STATUS.REQUESTED
          ? booking.quote?.respondBy
          : booking.quote?.validUntil
      if (!eventDayReached && !(deadline && deadline <= now)) continue

      const isAwaitingArtist = booking.quote?.status === QUOTE_STATUS.REQUESTED
      const reason = isAwaitingArtist
        ? 'Quote expired: the professional did not send a price in time'
        : 'Quote expired: it was not accepted before its valid-until time'

      // Atomic guard: only expire if it is STILL an unaccepted quote.
      const expired = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: BOOKING_STATUS.REQUESTED,
          'quote.status': { $in: [QUOTE_STATUS.REQUESTED, QUOTE_STATUS.QUOTED] },
        },
        {
          $set: {
            status: BOOKING_STATUS.DECLINED,
            'quote.status': QUOTE_STATUS.EXPIRED,
            'quote.closedReason': reason,
            cancellationReason: reason,
            cancelledAt: now,
            cancelledByRole: 'system',
          },
        },
        { new: true }
      )
      if (!expired) continue

      await refundUnrecordedQuoteCharge(booking)

      logger.info(`[Cron: Expire Quotes] #${expired.bookingNumber}: ${reason}`)

      await bookingServices.recordBookingHistory({
        booking: expired._id,
        bookingNumber: expired.bookingNumber,
        status: expired.status,
        milestone: BOOKING_TIMELINE_MILESTONE.DECLINED,
        title: 'Quote expired',
        description: reason,
        performedByRole: 'system',
        note: reason,
      })

      try {
        await Promise.all([
          notificationServices.sendNotification({
            recipient: expired.customer,
            title: 'Quote expired',
            message: `Your quote #${expired.bookingNumber} expired. You were not charged and the time slot is free again.`,
            type: NOTIFICATION_TYPE.BOOKING_DECLINED,
            bookingId: expired._id,
            bookingNumber: expired.bookingNumber,
            actionUrl: `/quotes/${expired._id}`,
          }),
          notificationServices.sendNotification({
            recipient: expired.artist,
            title: 'Quote expired',
            message: `Quote #${expired.bookingNumber} expired and the time slot was released.`,
            type: NOTIFICATION_TYPE.BOOKING_DECLINED,
            bookingId: expired._id,
            bookingNumber: expired.bookingNumber,
            actionUrl: `/quotes/${expired._id}`,
          }),
        ])
      } catch (notifErr) {
        logger.warn('[Cron: Expire Quotes] notification failed:', notifErr)
      }

      emitBookingStatusUpdate(expired)
    }
  } catch (err) {
    logger.error('[Cron: Expire Quotes] Encountered an error:', err)
  }
}

const bookingLocks = new Map<string, Promise<unknown>>()

/** One money movement per booking at a time (advance release vs cancellation). */
export const withQuoteLock = async <T>(bookingId: string, task: () => Promise<T>): Promise<T> => {
  const previous = bookingLocks.get(bookingId) || Promise.resolve()
  const next = previous.catch(() => null).then(task)
  bookingLocks.set(bookingId, next)
  try {
    return await next
  } finally {
    if (bookingLocks.get(bookingId) === next) bookingLocks.delete(bookingId)
  }
}

const RELEASABLE_STATUSES = [
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.RESCHEDULED,
  BOOKING_STATUS.IN_PROGRESS,
  BOOKING_STATUS.COMPLETED,
  BOOKING_STATUS.NO_SHOW_PENDING,
]

/** Invoices once the 80% is in: RCTI, refreshed customer invoice and balance receipt. */
export const finaliseQuoteBalance = async (booking: any) => {
  await bookingServices.issueArtistRctiStripeInvoice(booking)
  await bookingServices.generateAndSaveBookingCustomPdf(booking._id.toString())
  await bookingServices.generateAndSaveBalanceReceiptPdf(booking._id.toString())
}

/** Sends the artist their 30% (minus the Stripe fee) as soon as the 80% is captured. */
export const releaseQuoteAdvance = async (bookingId: string) =>
  withQuoteLock(bookingId, async () => {
    const booking = await Booking.findOne({
      _id: bookingId,
      source: BOOKING_SOURCE.QUOTE,
      status: { $in: RELEASABLE_STATUSES },
      'balancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
      'advancePayment.releasedAt': null,
    })
    if (!booking?.advancePayment) return

    const advance = booking.advancePayment
    const net = round2(Math.max(0, (advance.amount || 0) - (booking.stripeAdvanceFee || 0)))
    if (net <= 0) return

    const account = await Account.findOne({ user: booking.artist })
    if (!account?.account) {
      logger.warn(`[Advance Release] #${booking.bookingNumber}: no Stripe account, will retry`)
      return
    }

    let transferId: string | null = null
    try {
      const transfer = await stripe.transfers.create(
        {
          amount: Math.round(net * 100),
          currency: 'aud',
          destination: account.account,
          transfer_group: booking.bookingGroupId || `GRP-${booking.bookingNumber}`,
          metadata: { bookingId, type: 'QUOTE_ADVANCE_RELEASE' },
        },
        { idempotencyKey: `quote-advance-${bookingId}` }
      )
      transferId = transfer.id
    } catch (err: any) {
      if (err?.message?.includes('service agreement') && configs.nodeEnv !== 'production') {
        logger.warn(`[Advance Release Sandbox Bypass] transfer skipped for #${booking.bookingNumber}`)
      } else {
        logger.warn(`[Advance Release] #${booking.bookingNumber} failed, will retry: ${err?.message}`)
        return
      }
    }

    await Booking.updateOne(
      { _id: booking._id },
      {
        $set: {
          'advancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
          'advancePayment.paidAt': new Date(),
          'advancePayment.releaseDate': new Date(),
          'advancePayment.releasedAt': new Date(),
          'advancePayment.stripeTransferId': transferId,
        },
      }
    )

    try {
      await PaymentTransaction.findOneAndUpdate(
        { transactionId: `TXN-${booking.bookingNumber}-ADVANCE-RELEASE` },
        {
          $set: {
            transactionId: `TXN-${booking.bookingNumber}-ADVANCE-RELEASE`,
            booking: booking._id,
            bookingGroupId: booking.bookingGroupId,
            user: booking.customer,
            artist: booking.artist,
            type: PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER,
            gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
            status: PAYMENT_STATUS.SUCCEEDED,
            currency: 'AUD',
            amount: advance.amount,
            stripeFeeBorne: booking.stripeAdvanceFee || 0,
            artistNetShare: net,
            ...(transferId ? { stripeTransferId: transferId } : {}),
          },
        },
        { upsert: true }
      )
    } catch (txnErr: any) {
      logger.warn(`[Advance Release] txn upsert notice: ${txnErr?.message}`)
    }

    await bookingServices.recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
      title: 'Advance released to professional',
      description: `$${net} AUD advance released to the professional.`,
      performedByRole: 'system',
      metadata: { stripeTransferId: transferId },
    })

    try {
      await notificationServices.sendNotification({
        recipient: booking.artist,
        title: 'Advance released',
        message: `Your advance of $${net} AUD for booking #${booking.bookingNumber} was sent to your Stripe account.`,
        type: NOTIFICATION_TYPE.PAYMENT_SUCCESS,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: '/finances',
      })
    } catch (notifErr) {
      logger.warn('[Advance Release] notification failed:', notifErr)
    }
  })

/** Safety net: releases any advance that could not be sent at capture time. */
export const processQuoteAdvanceReleases = async () => {
  try {
    const due = await Booking.find({
      source: BOOKING_SOURCE.QUOTE,
      status: { $in: RELEASABLE_STATUSES },
      'balancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
      'advancePayment.releasedAt': null,
    }).select('_id')

    for (const booking of due) await releaseQuoteAdvance(booking._id.toString())
  } catch (err) {
    logger.error('[Cron: Advance Release] Encountered an error:', err)
  }
}
