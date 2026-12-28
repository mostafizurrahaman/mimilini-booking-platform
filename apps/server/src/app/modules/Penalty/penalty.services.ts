import { AuthStatus, User, ArtistProfile, Penalty, PENALTY_STATUS, NOTIFICATION_TYPE, type IUser } from '@repo/db'
import { AppError } from '@repo/shared'
import { logger } from '@app/libs/logger'
import httpStatus from 'http-status'
import Stripe from 'stripe'
import { stripe } from '@app/libs/stripe'
import configs from '@app/configs'
import { PAYMENT_SUCCESS_URL, PAYMENT_CANCEL_URL } from '@app/modules/PaymentWeb/payment-web.routes'
import { notificationServices } from '../Notification/notification.services'

export const formatTimeframeTier = (tier?: string): string => {
  switch (tier) {
    case 'sevenTo13Days':
      return '48 Hours to 13 Days'
    case 'within48Hours':
      return 'Within 48 Hours'
    case 'moreThan14Days':
      return '14 or More Days'
    default:
      return tier || ''
  }
}

/**
 * Get penalties for the logged-in artist
 */
const getMyPenalties = async (user: IUser, query: { page?: number; limit?: number }) => {
  const page = Number(query.page || 1)
  const limit = Number(query.limit || 10)
  const skip = (page - 1) * limit

  const [penalties, total] = await Promise.all([
    Penalty.find({ artist: user._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('booking', 'bookingNumber bookingDate status')
      .lean(),
    Penalty.countDocuments({ artist: user._id }),
  ])

  const pendingCount = await Penalty.countDocuments({
    artist: user._id,
    status: PENALTY_STATUS.PENDING,
  })

  const formattedPenalties = penalties.map((p: any) => ({
    ...p,
    timeframeTier: formatTimeframeTier(p.timeframeTier),
    timeframeTierRaw: p.timeframeTier,
    timeframeTierLabel: formatTimeframeTier(p.timeframeTier),
  }))

  return {
    penalties: formattedPenalties,
    hasPendingPenalties: pendingCount > 0,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

/**
 * Get all penalties (Admin)
 */
const getAllPenalties = async (query: {
  page?: number
  limit?: number
  status?: string
  artistId?: string
}) => {
  const page = Number(query.page || 1)
  const limit = Number(query.limit || 10)
  const skip = (page - 1) * limit

  const filter: any = {}
  if (query.status) filter.status = query.status
  if (query.artistId) filter.artist = query.artistId

  const [penalties, total] = await Promise.all([
    Penalty.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('artist', 'name email phone')
      .populate('customer', 'name email phone')
      .populate('booking', 'bookingNumber bookingDate')
      .lean(),
    Penalty.countDocuments(filter),
  ])

  const formattedPenalties = penalties.map((p: any) => ({
    ...p,
    timeframeTier: formatTimeframeTier(p.timeframeTier),
    timeframeTierRaw: p.timeframeTier,
    timeframeTierLabel: formatTimeframeTier(p.timeframeTier),
  }))

  return {
    penalties: formattedPenalties,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

const checkoutInFlight = new Map<string, Promise<any>>()

/**
 * Artist creates a Stripe Checkout Session to pay a pending penalty directly
 */
const createPenaltyCheckoutSession = (user: IUser, penaltyId: string) => {
  // Two taps share one request, so only one session is opened
  const key = `${user._id}:${penaltyId}`
  let task = checkoutInFlight.get(key)
  if (!task) {
    task = openPenaltyCheckout(user, penaltyId).finally(() => checkoutInFlight.delete(key))
    checkoutInFlight.set(key, task)
  }
  return task as ReturnType<typeof openPenaltyCheckout>
}

const openPenaltyCheckout = async (user: IUser, penaltyId: string) => {
  const penalty = await Penalty.findById(penaltyId)
  if (!penalty) {
    throw new AppError(httpStatus.NOT_FOUND, 'Penalty record not found')
  }

  if (penalty.artist.toString() !== user._id.toString()) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not authorized to pay this penalty')
  }

  if (penalty.status !== PENALTY_STATUS.PENDING) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Penalty cannot be paid. Current status: ${penalty.status}`
    )
  }

  // Reuse the open session: a second link could be paid as well
  if (penalty.stripeCheckoutSessionId) {
    const earlier = await stripe.checkout.sessions.retrieve(penalty.stripeCheckoutSessionId)
    if (earlier.status === 'complete') {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This penalty has been paid. The status will update shortly.'
      )
    }
    if (earlier.status === 'open') return checkoutResult(penalty, earlier)
  }

  // Create Stripe Checkout Session
  const sessionPayload: Stripe.Checkout.SessionCreateParams = {
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'aud',
          product_data: {
            name: `Cancellation Penalty Fee - Booking #${penalty.bookingNumber}`,
            description: `GST Inclusive (10% GST included) | Tier: ${penalty.budgetTier.toUpperCase()} | Timeframe: ${formatTimeframeTier(penalty.timeframeTier)}`,
          },
          unit_amount: Math.round(penalty.penaltyAmount * 100),
        },
        quantity: 1,
      },
    ],
    metadata: {
      type: 'PENALTY_SETTLEMENT',
      penaltyId: penalty._id.toString(),
      artistId: user._id.toString(),
      bookingNumber: penalty.bookingNumber,
      bookingId: penalty.booking.toString(),
      isGstInclusive: 'true',
    },
    success_url: `${PAYMENT_SUCCESS_URL}?type=penalty_success&penaltyId=${penalty._id}&bookingNumber=${penalty.bookingNumber}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${PAYMENT_CANCEL_URL}?type=penalty_cancel&penaltyId=${penalty._id}&bookingNumber=${penalty.bookingNumber}`,
  }

  if (user.stripeCustomerId) {
    sessionPayload.customer = user.stripeCustomerId
  } else if (user.email) {
    sessionPayload.customer_email = user.email
  }

  const session = await stripe.checkout.sessions.create(sessionPayload)

  penalty.stripeCheckoutSessionId = session.id
  penalty.stripeCheckoutUrl = session.url || undefined
  await penalty.save()

  return checkoutResult(penalty, session)
}

const checkoutResult = (penalty: any, session: Stripe.Checkout.Session) => ({
  checkoutUrl: session.url,
  sessionId: session.id,
  penalty: {
    ...penalty.toObject(),
    timeframeTier: formatTimeframeTier(penalty.timeframeTier),
    timeframeTierRaw: penalty.timeframeTier,
    timeframeTierLabel: formatTimeframeTier(penalty.timeframeTier),
  },
})

/**
 * Admin waives an artist penalty
 */
const waivePenalty = async (adminUser: IUser, penaltyId: string, reason?: string) => {
  const penalty = await Penalty.findById(penaltyId)
  if (!penalty) {
    throw new AppError(httpStatus.NOT_FOUND, 'Penalty record not found')
  }

  if (penalty.status === PENALTY_STATUS.PAID) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Penalty is already paid and cannot be waived')
  }

  penalty.status = PENALTY_STATUS.WAIVED
  penalty.waivedAt = new Date()
  penalty.waivedBy = adminUser._id
  if (reason) penalty.reason = `${penalty.reason || ''} [Waived: ${reason}]`.trim()
  await penalty.save()

  if (penalty.stripeCheckoutSessionId) {
    try {
      await stripe.checkout.sessions.expire(penalty.stripeCheckoutSessionId)
    } catch (err: any) {
      // Already expired or completed; a payment on a waived penalty is refunded by the webhook
      logger.warn(`[Penalty] Could not expire checkout session: ${err?.message}`)
    }
  }

  // Check if artist has any remaining PENDING penalties
  const remainingPending = await Penalty.countDocuments({
    artist: penalty.artist,
    status: PENALTY_STATUS.PENDING,
  })

  if (remainingPending === 0) {
    await ArtistProfile.findOneAndUpdate(
      { user: penalty.artist },
      { $set: { isPenaltyRequired: false } }
    )
    await User.findOneAndUpdate(
      { _id: penalty.artist, status: AuthStatus.SUSPENDED },
      { $set: { status: AuthStatus.ACTIVE } }
    )
  }

  try {
    await notificationServices.sendNotification({
      recipient: penalty.artist,
      sender: adminUser._id,
      senderName: 'Admin',
      title: 'Penalty Waived',
      message: `Your cancellation penalty of $${penalty.penaltyAmount} AUD for booking #${penalty.bookingNumber} has been waived by admin.${remainingPending === 0 ? ' Your booking privileges have been restored.' : ''}`,
      type: NOTIFICATION_TYPE.GENERAL,
      bookingId: penalty.booking,
      bookingNumber: penalty.bookingNumber,
      actionUrl: '/penalties',
    })
  } catch (notifErr) {
    logger.warn('[Penalty Notification] Failed to notify artist of waived penalty:', notifErr)
  }

  return {
    message: 'Penalty waived successfully by administrator.',
    penalty,
    isPenaltyRequired: remainingPending > 0,
  }
}

export const penaltyServices = {
  getMyPenalties,
  getAllPenalties,
  createPenaltyCheckoutSession,
  waivePenalty,
}
