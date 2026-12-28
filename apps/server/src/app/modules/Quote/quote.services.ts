import httpStatus from 'http-status'
import mongoose from 'mongoose'
import moment from 'moment-timezone'
import Stripe from 'stripe'
import {
  ArtistProfile,
  Address,
  AuthStatus,
  Booking,
  BOOKING_SOURCE,
  BOOKING_STATUS,
  BOOKING_TIMELINE_MILESTONE,
  NOTIFICATION_TYPE,
  PaymentMethod,
  PaymentTransaction,
  PAYMENT_GATEWAY,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  PlatformSettings,
  QUOTE_STATUS,
  User,
  type IUser,
  parseInZone,
} from '@repo/db'
import { bookingStart, getServiceTimezone } from '@app/libs/timezone'
import { AppError } from '@repo/shared'
import { stripe } from '@app/libs/stripe'
import { logger } from '@app/libs/logger'
import { notificationServices } from '../Notification/notification.services'
import { emitBookingStatusUpdate } from '../Chat/chat.socket'
import { bookingServices } from '../Booking/booking.services'
import {
  calculateDistanceKm,
  calculateQuoteBreakdown,
  round2,
  QUOTE_ADVANCE_PERCENT,
  QUOTE_BALANCE_DAYS_BEFORE,
  QUOTE_CREDIT_MONTHS,
  QUOTE_DEPOSIT_PERCENT,
  isQuoteLate,
} from '../Booking/booking.utils'
import { releaseQuoteAdvance, finaliseQuoteBalance } from '../../jobs/quote.jobs'
import { assertQuoteSlotAvailable, checkQuoteSlot, toAppointmentDate } from './quote.slots'
import {
  QUOTE_ARTIST_RESPOND_HOURS,
  QUOTE_CONSENT_TEXT,
  QUOTE_CONSENT_TEXT_VERSION,
  QUOTE_DEFAULT_VALID_DAYS,
  QUOTE_MIN_HOURS_BEFORE_EVENT,
} from './quote.constants'

const idOf = (v: any): string => String(v?._id || v)

const generateBookingNumber = (): string => {
  const datePart = moment().format('YYMM')
  const randomPart = Math.random().toString(36).substring(2, 6).toUpperCase()
  return `BK-${datePart}-${randomPart}`
}

/** bookingDate is stored as server-local start of day (same as createBooking). */
const dateStrOf = (booking: any) => moment(booking.bookingDate).format('YYYY-MM-DD')

/** The exact moment the event starts, built the same way as the slot check. */
const eventStart = (booking: any) => bookingStart(booking)

const notify = async (payload: any) => {
  try {
    await notificationServices.sendNotification(payload)
  } catch (err) {
    logger.warn('[Quote Notification] failed:', err)
  }
}

const loadQuoteBooking = async (id: string) => {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid quote ID')
  }
  const booking = await Booking.findById(id)
  if (!booking || booking.source !== BOOKING_SOURCE.QUOTE) {
    throw new AppError(httpStatus.NOT_FOUND, 'Quote not found')
  }
  return booking
}

/** A professional who was penalised or suspended after quoting cannot take the booking. */
const assertArtistCanTakeBookings = async (artistId: unknown) => {
  const [profile, artist] = await Promise.all([
    ArtistProfile.findOne({ user: artistId as any }),
    User.findById(artistId as any),
  ])
  if (profile?.isPenaltyRequired || artist?.status !== AuthStatus.ACTIVE) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This professional is currently unavailable for new bookings.'
    )
  }
}

/** Schedule timeline the apps show on the quote screen. */
const buildSchedule = (booking: any) => {
  const start = eventStart(booking)
  return {
    bookingDate: dateStrOf(booking),
    timezone: eventStart(booking).tz(),
    startTime: booking.startTime,
    endTime: booking.endTime,
    durationMinutes: booking.durationMinutes,
    artistMustReplyBy: booking.quote?.respondBy || null,
    customerMustAcceptBy: booking.quote?.validUntil || null,
    advanceReleaseAt: booking.advancePayment?.releaseDate || null,
    advanceReleasedAt: booking.advancePayment?.releasedAt || null,
    balanceChargeAt:
      booking.balancePayment?.dueDate ||
      start.clone().subtract(QUOTE_BALANCE_DAYS_BEFORE, 'days').toDate(),
    eventStartsAt: start.toDate(),
  }
}

/** Booked inside the late window: the whole price is charged on accept. */
const isBookedLate = (booking: any) =>
  isQuoteLate(eventStart(booking).diff(moment(), 'hours', true))

const buildBreakdown = async (booking: any) => {
  if (booking.quote?.quotedAmount == null) return null
  const profile = await ArtistProfile.findOne({ user: booking.artist })
  const settings = await PlatformSettings.getSettings()
  return calculateQuoteBreakdown({
    chargeAllNow: isBookedLate(booking),
    quotedAmount: booking.quote.quotedAmount,
    travelFee: booking.travelFee,
    parkingFee: booking.parkingFee,
    isArtistGstRegistered: profile?.isGstRegistered ?? false,
    platformCommissionPercent: settings?.platformPercentage ?? 20,
    gstPercent: settings?.gstPercentage ?? 10,
  })
}

/** Loads the address and checks it is inside the professional's travel radius. */
const computeTravel = async (
  user: IUser,
  artistProfile: any,
  visitType: string,
  addressId?: string
) => {
  let addressDoc: any = null
  if (addressId) {
    if (!mongoose.isValidObjectId(addressId)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid address ID format')
    }
    addressDoc = await Address.findById(addressId)
    if (!addressDoc) throw new AppError(httpStatus.NOT_FOUND, 'Address not found')
    if (addressDoc.customer.toString() !== idOf(user)) {
      throw new AppError(httpStatus.FORBIDDEN, 'Selected address is not listed under your account.')
    }
  }

  let distanceKm = 0
  // Quote bookings have no travel fee. Address and travel radius are still checked.
  const travelFee = 0
  if (visitType === 'home_visit') {
    if (!addressDoc) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Client address is required for home visits'
      )
    }
    if (!addressDoc.location?.coordinates) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Client address is missing location coordinates')
    }
    if (!artistProfile.location?.coordinates) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Professional location coordinates not configured on profile'
      )
    }
    distanceKm = calculateDistanceKm(
      artistProfile.location.coordinates as [number, number],
      addressDoc.location.coordinates as [number, number]
    )
    const maxRadius = artistProfile.travelRadius || 0
    if (maxRadius > 0 && distanceKm > maxRadius) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected address is outside this professional's travel radius (${maxRadius} km). Current distance: ${distanceKm} km.`
      )
    }
  }
  return { addressDoc, distanceKm, travelFee }
}

/** Distance for display, from the saved address snapshot and the artist's location. */
const distanceOfBooking = async (booking: any): Promise<number> => {
  if (booking.visitType !== 'home_visit') return 0
  const customerCoords = booking.serviceLocationSnapshot?.coordinates
  const profile = await ArtistProfile.findOne({ user: booking.artist })
  const artistCoords = profile?.location?.coordinates
  if (!customerCoords?.length || !artistCoords?.length) return 0
  return calculateDistanceKm(artistCoords as [number, number], customerCoords as [number, number])
}

/** The "what you will pay" screen, same shape as the normal booking checkout preview. */
const buildPreview = async (params: {
  artistId: string
  visitType: string
  distanceKm: number
  travelFee: number
  quotedAmount: number | null
  parkingFee?: number
  chargeAllNow?: boolean
}) => {
  const profile = await ArtistProfile.findOne({ user: params.artistId })
  const settings = await PlatformSettings.getSettings()
  const gstPercent = settings?.gstPercentage ?? 10

  const breakdown =
    params.quotedAmount == null
      ? null
      : calculateQuoteBreakdown({
          chargeAllNow: params.chargeAllNow ?? false,
          quotedAmount: params.quotedAmount,
          travelFee: params.travelFee,
          parkingFee: params.parkingFee ?? 0,
          isArtistGstRegistered: profile?.isGstRegistered ?? false,
          platformCommissionPercent: settings?.platformPercentage ?? 20,
          gstPercent,
        })

  return {
    quote: { quotedAmount: params.quotedAmount }, // service price, EXCLUDING GST
    travel: {
      visitType: params.visitType,
      distanceKm: params.distanceKm,
      travelFee: params.travelFee,
      parkingFee: params.parkingFee ?? 0,
    },
    artist: {
      id: params.artistId,
      businessName: profile?.businessName,
      isGstRegistered: profile?.isGstRegistered ?? false,
      travelRadius: profile?.travelRadius,
    },
    taxConfig: {
      gstPercentage: gstPercent,
      stripeGstTaxRateId: settings?.stripeGstTaxRateId || null,
    },
    breakdown,
    // Plain list for the app to render: what is paid when.
    paymentSchedule: !breakdown
      ? []
      : params.chargeAllNow
        ? [
            { stage: 'full', percent: 100, amount: breakdown.totalBookingPrice, when: 'When you accept the quote', refundable: `Within ${QUOTE_BALANCE_DAYS_BEFORE} days of the booking the 20% deposit is not refundable` },
          ]
        : [
            { stage: 'deposit', percent: QUOTE_DEPOSIT_PERCENT, amount: breakdown.initialDepositAmount, when: 'When you accept the quote', refundable: `Refunded as wallet credit (less processing fee) until ${QUOTE_BALANCE_DAYS_BEFORE} days before` },
            { stage: 'balance', percent: 100 - QUOTE_DEPOSIT_PERCENT, amount: breakdown.balanceDueAmount, when: `${QUOTE_BALANCE_DAYS_BEFORE} days before the booking`, refundable: 'Partly refunded as wallet credit if you cancel after it is charged' },
          ],
  }
}

/** Customer-facing estimate while filling the request form (travel only, no price yet). */
const previewQuote = async (
  user: IUser,
  input: { artist: string; visitType: string; address?: string | undefined; quotedAmount?: number | undefined }
) => {
  if (idOf(user) === String(input.artist)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'You cannot request a quote from yourself')
  }
  const artistProfile = await ArtistProfile.findOne({ user: input.artist })
  if (!artistProfile) throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found')
  const travel = await computeTravel(user, artistProfile, input.visitType, input.address)
  const preview = await buildPreview({
    artistId: String(input.artist),
    visitType: input.visitType,
    distanceKm: travel.distanceKm,
    travelFee: travel.travelFee,
    quotedAmount: input.quotedAmount ?? null,
  })
  const timezone = await getServiceTimezone({
    artistId: input.artist,
    visitType: input.visitType,
    addressId: input.address,
  })
  return { ...preview, timezone }
}

// -------------------------------------------------------------------------
// 0. Slot check (read-only)
// -------------------------------------------------------------------------
const checkSlot = async (input: {
  artist: string
  bookingDate: string
  startTime: string
  endTime: string
  quoteId?: string | undefined
  visitType?: string | undefined
  address?: string | undefined
}) => {
  // The times are in the service location's zone: an existing quote already knows it.
  const existing = mongoose.isValidObjectId(input.quoteId)
    ? await Booking.findById(input.quoteId).select('timezone')
    : null
  const timezone =
    existing?.timezone ||
    (await getServiceTimezone({
      artistId: input.artist,
      visitType: input.visitType,
      addressId: input.address,
    }))
  return checkQuoteSlot({
    timezone,
    artistId: input.artist,
    bookingDate: input.bookingDate,
    startTime: input.startTime,
    endTime: input.endTime,
    excludeBookingId: input.quoteId,
  })
}

// -------------------------------------------------------------------------
// 1. Customer asks for a quote. No money. The time window is HELD on the
//    artist's schedule because the booking row exists with status 'requested'.
// -------------------------------------------------------------------------
const createQuote = async (
  user: IUser,
  input: {
    artist: string
    bookingDate: string
    startTime: string
    endTime: string
    visitType: string
    address?: string | undefined
    guestCount: number
    eventType?: string | undefined
    requirements: string
    budgetMin?: number | undefined
    budgetMax?: number | undefined
  }
) => {
  if (idOf(user) === String(input.artist)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'You cannot request a quote from yourself')
  }
  if (input.budgetMin != null && input.budgetMax != null && input.budgetMax < input.budgetMin) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Budget max must be greater than budget min')
  }

  const artistProfile = await ArtistProfile.findOne({ user: input.artist })
  if (!artistProfile) throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found')
  if (artistProfile.isPenaltyRequired) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This professional is currently unavailable for new bookings.'
    )
  }
  const artistUser = await User.findById(input.artist)
  if (
    !artistUser ||
    artistUser.status !== AuthStatus.ACTIVE ||
    !artistUser.isProfileCompleted ||
    !artistUser.isStripeConnected
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This professional cannot accept bookings as their profile or payment onboarding is incomplete.'
    )
  }

  // A request does not hold the slot (see HOLDS_SLOT_FILTER); sending the price does.
  const timezone = await getServiceTimezone({
    artistId: input.artist,
    visitType: input.visitType,
    addressId: input.address,
  })
  await assertQuoteSlotAvailable({
    timezone,
    artistId: input.artist,
    bookingDate: input.bookingDate,
    startTime: input.startTime,
    endTime: input.endTime,
  })

  const start = parseInZone(input.bookingDate, input.startTime, timezone)
  const end = parseInZone(input.bookingDate, input.endTime, timezone)
  const durationMinutes = end.diff(start, 'minutes')

  // Needs time for: artist reply -> customer accept -> balance charge 24h before.
  if (start.diff(moment(), 'hours', true) <= QUOTE_MIN_HOURS_BEFORE_EVENT + 1) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The event is too soon for a quote. Please choose a date at least 2 days away.'
    )
  }

  const travel = await computeTravel(user, artistProfile, input.visitType, input.address)
  let serviceLocationSnapshot: any
  let addressId: any
  if (travel.addressDoc) {
    addressId = travel.addressDoc._id
    serviceLocationSnapshot = {
      address: travel.addressDoc.address,
      suburb: travel.addressDoc.city || '',
      state: travel.addressDoc.state || '',
      postalCode: travel.addressDoc.postalCode || '',
      coordinates: travel.addressDoc.location?.coordinates,
    }
  }

  const bookingNumber = generateBookingNumber()
  const respondBy = moment().add(QUOTE_ARTIST_RESPOND_HOURS, 'hours').toDate()

  const booking = await Booking.create({
    bookingNumber,
    bookingGroupId: `GRP-${bookingNumber}`,
    source: BOOKING_SOURCE.QUOTE,
    customer: user._id,
    artist: input.artist,
    service: null,
    services: [],
    visitType: input.visitType,
    address: addressId,
    serviceLocationSnapshot,
    bookingDate: toAppointmentDate(input.bookingDate),
    timezone,
    startTime: input.startTime,
    endTime: input.endTime,
    durationMinutes,
    guestCount: input.guestCount,
    status: BOOKING_STATUS.REQUESTED,
    isQuickBooking: false,
    servicePrice: 0,
    travelFee: travel.travelFee,
    grossAmount: travel.travelFee,
    totalBookingPrice: 0,
    initialPayment: {
      percentage: QUOTE_DEPOSIT_PERCENT,
      amount: 0,
      status: PAYMENT_STAGE_STATUS.PENDING,
    },
    advancePayment: {
      percentage: QUOTE_ADVANCE_PERCENT,
      amount: 0,
      status: PAYMENT_STAGE_STATUS.PENDING,
      refundable: false,
    },
    balancePayment: {
      percentage: 100 - QUOTE_DEPOSIT_PERCENT - QUOTE_ADVANCE_PERCENT,
      amount: 0,
      status: PAYMENT_STAGE_STATUS.PENDING,
      dueDate: start.clone().subtract(QUOTE_BALANCE_DAYS_BEFORE, 'days').toDate(),
    },
    quote: {
      status: QUOTE_STATUS.REQUESTED,
      eventType: input.eventType,
      requirements: input.requirements,
      budgetMin: input.budgetMin,
      budgetMax: input.budgetMax,
      respondBy,
    },
  })

  await bookingServices.recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.BOOKING_CREATED,
    title: 'Quote requested',
    description: 'Customer asked the professional for a custom quote.',
    customerTitle: 'Quote requested',
    customerDescription: 'You asked for a quote. The professional will reply with a price.',
    performedBy: user._id,
    performedByRole: 'customer',
  })

  await notify({
    recipient: booking.artist,
    sender: user._id,
    senderName: user.name,
    senderPicture: user.profileImage,
    title: 'New Quote Request',
    message: `${user.name} asked for a quote (#${booking.bookingNumber}) on ${input.bookingDate} ${input.startTime}-${input.endTime}. Reply with a price within ${QUOTE_ARTIST_RESPOND_HOURS} hours.`,
    type: NOTIFICATION_TYPE.BOOKING_REQUESTED,
    bookingId: booking._id,
    bookingNumber: booking.bookingNumber,
    actionUrl: `/quotes/${booking._id}`,
  })

  emitBookingStatusUpdate(booking)
  return {
    booking,
    schedule: buildSchedule(booking),
    preview: await buildPreview({
      artistId: String(input.artist),
      visitType: input.visitType,
      distanceKm: travel.distanceKm,
      travelFee: travel.travelFee,
      quotedAmount: null,
    }),
  }
}

// -------------------------------------------------------------------------
// 2. Artist sends (or revises) the price.
// -------------------------------------------------------------------------
const pricingLocks = new Set<string>()

/** Sending a price is what holds the slot, so one artist prices one quote at a time. */
const sendQuote = async (...args: Parameters<typeof priceQuote>) => {
  const artistId = idOf(args[0])
  if (pricingLocks.has(artistId)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Another quote is being sent. Please wait a moment and try again.'
    )
  }
  pricingLocks.add(artistId)
  try {
    return await priceQuote(...args)
  } finally {
    pricingLocks.delete(artistId)
  }
}

const priceQuote = async (
  user: IUser,
  id: string,
  input: { quotedAmount: number; note?: string | undefined; validUntil?: Date | undefined }
) => {
  const booking = await loadQuoteBooking(id)
  if (booking.artist.toString() !== idOf(user)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the assigned professional can price this quote')
  }
  if (
    booking.status !== BOOKING_STATUS.REQUESTED ||
    ![QUOTE_STATUS.REQUESTED, QUOTE_STATUS.QUOTED].includes(booking.quote?.status as any)
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `This quote can no longer be priced (status '${booking.quote?.status}')`
    )
  }

  const artistUser = await User.findById(booking.artist)
  if (!artistUser?.isStripeConnected) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Connect your Stripe account before sending a quote, so the advance can be paid to you.'
    )
  }

  await assertArtistCanTakeBookings(booking.artist)

  // Slot must STILL be free: a request never held it, so another quote may have taken it.
  await assertQuoteSlotAvailable({
    timezone: eventStart(booking).tz(),
    artistId: booking.artist,
    bookingDate: dateStrOf(booking),
    startTime: booking.startTime,
    endTime: booking.endTime,
    excludeBookingId: booking._id,
    skipMinNotice: true,
  })

  const start = eventStart(booking)
  const latestAcceptable = start.clone().subtract(QUOTE_MIN_HOURS_BEFORE_EVENT, 'hours')
  if (latestAcceptable.isSameOrBefore(moment().add(1, 'hour'))) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The event is too close to send a quote (it must be accepted at least 24 hours before).'
    )
  }

  let validUntil = input.validUntil
    ? moment(input.validUntil)
    : moment().add(QUOTE_DEFAULT_VALID_DAYS, 'days')
  if (validUntil.isAfter(latestAcceptable)) validUntil = latestAcceptable.clone()
  if (!validUntil.isAfter(moment())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Valid-until must be in the future')
  }

  const profile = await ArtistProfile.findOne({ user: booking.artist })
  const settings = await PlatformSettings.getSettings()
  const breakdown = calculateQuoteBreakdown({
    chargeAllNow: isBookedLate(booking),
    quotedAmount: input.quotedAmount,
    travelFee: booking.travelFee,
    parkingFee: booking.parkingFee,
    isArtistGstRegistered: profile?.isGstRegistered ?? false,
    platformCommissionPercent: settings?.platformPercentage ?? 20,
    gstPercent: settings?.gstPercentage ?? 10,
  })

  booking.quote!.status = QUOTE_STATUS.QUOTED
  booking.quote!.quotedAmount = input.quotedAmount
  booking.quote!.quotedNote = input.note ?? null
  booking.quote!.quotedAt = new Date()
  booking.quote!.validUntil = validUntil.toDate()

  booking.servicePrice = breakdown.servicePrice
  booking.grossAmount = breakdown.grossAmount // service + travel + parking
  booking.gstAmount = breakdown.serviceGst
  booking.totalBookingPrice = breakdown.totalBookingPrice
  booking.initialPayment.amount = breakdown.initialDepositAmount
  booking.advancePayment!.amount = breakdown.advanceAmount
  booking.balancePayment.amount = breakdown.balanceDueAmount
  booking.platformCommissionPercentage = breakdown.platformCommissionPercentage
  booking.platformCommissionAmount = breakdown.platformCommissionAmount
  booking.platformCommissionGst = breakdown.platformCommissionGst
  booking.stripeInitialFee = breakdown.stripeInitialFee
  booking.stripeAdvanceFee = breakdown.stripeAdvanceFee
  booking.stripeBalanceFee = breakdown.stripeBalanceFee
  booking.artistNetPayout = breakdown.artistNetPayout
  await booking.save()

  await bookingServices.recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.ARTIST_ACCEPTED,
    title: 'Quote sent',
    description: `Professional quoted $${input.quotedAmount} (ex GST).`,
    customerTitle: 'Quote received',
    customerDescription: `The professional sent a quote of $${breakdown.totalBookingPrice} (incl. GST).`,
    performedBy: user._id,
    performedByRole: 'artist',
  })

  await notify({
    recipient: booking.customer,
    sender: user._id,
    senderName: user.name,
    senderPicture: user.profileImage,
    title: 'You received a quote',
    message: `${user.name} quoted $${breakdown.totalBookingPrice} AUD (incl. GST) for #${booking.bookingNumber}. Accept before ${validUntil.format('D MMM, h:mm A')}.`,
    type: NOTIFICATION_TYPE.BOOKING_ACCEPTED,
    bookingId: booking._id,
    bookingNumber: booking.bookingNumber,
    actionUrl: `/quotes/${booking._id}`,
  })

  emitBookingStatusUpdate(booking)
  return {
    booking,
    breakdown,
    schedule: buildSchedule(booking),
    preview: await buildPreview({
      artistId: idOf(booking.artist),
      visitType: booking.visitType,
      distanceKm: await distanceOfBooking(booking),
      travelFee: booking.travelFee,
      quotedAmount: input.quotedAmount,
      chargeAllNow: isBookedLate(booking),
    }),
  }
}

// -------------------------------------------------------------------------
// 3. Customer accepts: pays the 20% deposit, or 100% when inside the late window.
// -------------------------------------------------------------------------
const acceptLocks = new Set<string>()

const acceptQuote = async (
  user: IUser,
  id: string,
  input: { advanceConsent: boolean; paymentMethodId?: string | undefined },
  ip?: string | null
) => {
  if (input.advanceConsent !== true) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You must agree to the payment and cancellation terms'
    )
  }
  if (acceptLocks.has(id)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This quote is already being accepted. Please wait a moment.'
    )
  }
  acceptLocks.add(id)
  try {
    const booking = await loadQuoteBooking(id)
    if (booking.customer.toString() !== idOf(user)) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Only the customer who asked for this quote can accept it'
      )
    }
    if (
      booking.status !== BOOKING_STATUS.REQUESTED ||
      booking.quote?.status !== QUOTE_STATUS.QUOTED
    ) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `This quote cannot be accepted (status '${booking.quote?.status}')`
      )
    }
    if (!booking.quote?.validUntil || moment(booking.quote.validUntil).isBefore(moment())) {
      throw new AppError(httpStatus.BAD_REQUEST, 'This quote has expired')
    }
    const start = eventStart(booking)
    if (start.diff(moment(), 'hours', true) <= QUOTE_MIN_HOURS_BEFORE_EVENT) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'The event is less than 24 hours away, so this quote can no longer be accepted.'
      )
    }

    await assertArtistCanTakeBookings(booking.artist)

    // Slot re-check: the schedule is validated AGAIN right before money moves.
    await assertQuoteSlotAvailable({
      artistId: booking.artist,
      timezone: eventStart(booking).tz(),
      bookingDate: dateStrOf(booking),
      startTime: booking.startTime,
      endTime: booking.endTime,
      excludeBookingId: booking._id,
      skipMinNotice: true,
    })

    // Never trust stored/client numbers: recompute, and refuse if the price moved.
    const breakdown = await buildBreakdown(booking)
    if (!breakdown || Math.abs(breakdown.totalBookingPrice - booking.totalBookingPrice) > 0.01) {
      throw new AppError(
        httpStatus.CONFLICT,
        'The price changed since this quote was sent. Please refresh and review it again.'
      )
    }

    const customer = await User.findById(user._id)
    if (!customer?.stripeCustomerId) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Stripe client profile not found. Please add a payment method first.'
      )
    }

    let paymentMethodId: string | undefined
    if (input.paymentMethodId) {
      const card = await PaymentMethod.findOne(
        mongoose.isValidObjectId(input.paymentMethodId)
          ? { _id: input.paymentMethodId }
          : { stripePaymentMethodId: input.paymentMethodId }
      )
      if (!card || card.user.toString() !== idOf(user)) {
        throw new AppError(
          httpStatus.FORBIDDEN,
          'Selected payment method is not listed under your account.'
        )
      }
      paymentMethodId = card.stripePaymentMethodId
    } else {
      const card = await PaymentMethod.findOne({ user: user._id, isDefault: true })
      paymentMethodId = card?.stripePaymentMethodId
    }
    if (!paymentMethodId) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'A saved payment method is required to accept this quote.'
      )
    }

    const chargeAll = breakdown.upfrontAmount >= breakdown.totalBookingPrice
    let paymentIntent: Stripe.PaymentIntent
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          amount: Math.round(breakdown.upfrontAmount * 100),
          currency: 'aud',
          customer: customer.stripeCustomerId,
          payment_method: paymentMethodId,
          confirm: true,
          off_session: true,
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          transfer_group: booking.bookingGroupId || `GRP-${booking.bookingNumber}`,
          metadata: {
            source: 'quote',
            stage: chargeAll ? 'full' : 'deposit',
            bookingId: booking._id.toString(),
            bookingNumber: booking.bookingNumber,
            userId: idOf(user),
            artistId: booking.artist.toString(),
            type: PAYMENT_TRANSACTION_TYPE.INITIAL_20,
          },
        },
        // Same quote + card + amount can never be charged twice; a new card may retry.
        { idempotencyKey: `quote-upfront-${booking._id}-${paymentMethodId}-${Math.round(breakdown.upfrontAmount * 100)}` }
      )
    } catch (err: any) {
      throw new AppError(httpStatus.BAD_REQUEST, `Payment failed: ${err?.message || 'Card declined'}`)
    }
    if (paymentIntent.status !== 'succeeded') {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Payment requires additional action (status: ${paymentIntent.status}). Please use another card.`
      )
    }

    const now = new Date()

    // Atomic status flip: only one request can ever move quoted -> confirmed.
    const confirmed = await Booking.findOneAndUpdate(
      { _id: booking._id, status: BOOKING_STATUS.REQUESTED, 'quote.status': QUOTE_STATUS.QUOTED },
      {
        $set: {
          status: BOOKING_STATUS.CONFIRMED,
          'quote.status': QUOTE_STATUS.ACCEPTED,
          'initialPayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
          'initialPayment.amount': breakdown.initialDepositAmount,
          'initialPayment.stripePaymentIntentId': paymentIntent.id,
          'initialPayment.paidAt': now,
          'advancePayment.amount': breakdown.advanceAmount,
          'balancePayment.amount': breakdown.balanceDueAmount,
          'balancePayment.dueDate': start
            .clone()
            .subtract(QUOTE_BALANCE_DAYS_BEFORE, 'days')
            .toDate(),
          ...(chargeAll
            ? {
                'balancePayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
                'balancePayment.paidAt': now,
                'balancePayment.stripePaymentIntentId': paymentIntent.id,
              }
            : {}),
          advanceConsent: {
            agreedAt: now,
            ip: ip || null,
            textVersion: QUOTE_CONSENT_TEXT_VERSION,
          },
          stripeCustomerId: customer.stripeCustomerId,
          stripePaymentMethodId: paymentMethodId,
          stripeInitialFee: breakdown.stripeInitialFee,
          stripeAdvanceFee: breakdown.stripeAdvanceFee,
          stripeBalanceFee: breakdown.stripeBalanceFee,
          artistNetPayout: breakdown.artistNetPayout,
        },
      },
      { new: true }
    )

    if (!confirmed) {
      // Lost a race after charging: give the money straight back.
      try {
        await stripe.refunds.create(
          { payment_intent: paymentIntent.id },
          { idempotencyKey: `quote-undo-${booking._id}` }
        )
      } catch (refundErr) {
        logger.error(
          `[Quote] CRITICAL: charged ${paymentIntent.id} but booking not confirmed and refund failed`,
          refundErr
        )
      }
      throw new AppError(
        httpStatus.CONFLICT,
        'This quote was changed while paying. You were not charged.'
      )
    }

    try {
      await PaymentTransaction.findOneAndUpdate(
        { transactionId: `TXN-${confirmed.bookingNumber}-01` },
        {
          $set: {
            booking: confirmed._id,
            bookingGroupId: confirmed.bookingGroupId,
            user: user._id,
            artist: confirmed.artist,
            gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
            status: PAYMENT_STATUS.SUCCEEDED,
            currency: 'AUD',
            stripePaymentIntentId: paymentIntent.id,
            transactionId: `TXN-${confirmed.bookingNumber}-01`,
            type: chargeAll
              ? PAYMENT_TRANSACTION_TYPE.FULL_100
              : PAYMENT_TRANSACTION_TYPE.INITIAL_20,
            amount: breakdown.upfrontAmount,
            marketplaceFee: breakdown.platformCommissionAmount,
            marketplaceFeeGst: breakdown.platformCommissionGst,
            stripeFeeBorne: breakdown.stripeInitialFee,
            artistNetShare: 0,
          },
        },
        { upsert: true }
      )
    } catch (txnErr: any) {
      logger.warn(`[Quote] PaymentTransaction upsert notice: ${txnErr?.message}`)
    }

    const paymentText = chargeAll
      ? `paid the full $${breakdown.upfrontAmount}`
      : `paid the 20% deposit ($${breakdown.upfrontAmount})`
    const balanceText = chargeAll
      ? ''
      : ` The remaining $${breakdown.balanceDueAmount} is charged ${QUOTE_BALANCE_DAYS_BEFORE} days before your booking.`

    await bookingServices.recordBookingHistory({
      booking: confirmed._id,
      bookingNumber: confirmed.bookingNumber,
      status: confirmed.status,
      milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
      title: chargeAll ? 'Quote accepted - paid in full' : 'Quote accepted - deposit paid',
      description: `Customer accepted the quote and ${paymentText}.`,
      customerTitle: 'Quote accepted',
      customerDescription: `You ${paymentText}.${balanceText}`,
      performedBy: user._id,
      performedByRole: 'customer',
      metadata: { stripePaymentIntentId: paymentIntent.id },
    })

    // Invoices (and, if already paid in full, the artist's 30%). Never fails the accept.
    try {
      await bookingServices.issueCustomerStripeInvoice(confirmed)
      if (chargeAll) {
        await finaliseQuoteBalance(confirmed)
        await releaseQuoteAdvance(confirmed._id.toString())
      }
    } catch (invoiceErr: any) {
      logger.warn(`[Quote] Invoice/advance step failed: ${invoiceErr?.message}`)
    }

    await Promise.all([
      notify({
        recipient: confirmed.artist,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Quote accepted - booking confirmed',
        message: `${user.name} accepted your quote for #${confirmed.bookingNumber}. Your advance ($${breakdown.advanceNetToArtist} AUD) is sent when the balance is charged.`,
        type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
        bookingId: confirmed._id,
        bookingNumber: confirmed.bookingNumber,
        actionUrl: `/bookings/${confirmed._id}`,
      }),
      notify({
        recipient: confirmed.customer,
        title: 'Booking confirmed',
        message: `Your quote booking #${confirmed.bookingNumber} is confirmed. You ${paymentText}.${balanceText} Cancellation credit is valid ${QUOTE_CREDIT_MONTHS} months.`,
        type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
        bookingId: confirmed._id,
        bookingNumber: confirmed.bookingNumber,
        actionUrl: `/bookings/${confirmed._id}`,
      }),
    ])

    emitBookingStatusUpdate(confirmed)
    return { booking: confirmed, breakdown, schedule: buildSchedule(confirmed) }
  } finally {
    acceptLocks.delete(id)
  }
}

// -------------------------------------------------------------------------
// 4. Either side closes the quote BEFORE it is accepted. Frees the slot.
// -------------------------------------------------------------------------
const closeQuote = async (user: IUser, id: string, reason: string) => {
  const booking = await loadQuoteBooking(id)
  const isArtist = booking.artist.toString() === idOf(user)
  const isCustomer = booking.customer.toString() === idOf(user)
  if (!isArtist && !isCustomer) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this quote')
  }
  if (
    booking.status !== BOOKING_STATUS.REQUESTED ||
    ![QUOTE_STATUS.REQUESTED, QUOTE_STATUS.QUOTED].includes(booking.quote?.status as any)
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Only a quote that is not yet accepted can be closed here. For an accepted quote use the booking cancel flow.'
    )
  }

  const closed = await Booking.findOneAndUpdate(
    { _id: booking._id, status: BOOKING_STATUS.REQUESTED },
    {
      $set: {
        status: isArtist ? BOOKING_STATUS.DECLINED : BOOKING_STATUS.CANCELLED,
        'quote.status': QUOTE_STATUS.CLOSED,
        'quote.closedReason': reason,
        cancellationReason: reason,
        cancelledAt: new Date(),
        cancelledBy: user._id,
        cancelledByRole: isArtist ? 'artist' : 'customer',
      },
    },
    { new: true }
  )
  if (!closed) throw new AppError(httpStatus.CONFLICT, 'This quote was already updated.')

  await bookingServices.recordBookingHistory({
    booking: closed._id,
    bookingNumber: closed.bookingNumber,
    status: closed.status,
    milestone: isArtist
      ? BOOKING_TIMELINE_MILESTONE.DECLINED
      : BOOKING_TIMELINE_MILESTONE.CANCELLED,
    title: isArtist ? 'Quote declined' : 'Quote withdrawn',
    description: reason,
    performedBy: user._id,
    performedByRole: isArtist ? 'artist' : 'customer',
    note: reason,
  })

  await notify({
    recipient: isArtist ? closed.customer : closed.artist,
    sender: user._id,
    senderName: user.name,
    senderPicture: user.profileImage,
    title: isArtist ? 'Quote declined' : 'Quote withdrawn',
    message: `Quote #${closed.bookingNumber} was ${isArtist ? 'declined by the professional' : 'withdrawn by the customer'}. No payment was taken.`,
    type: NOTIFICATION_TYPE.BOOKING_DECLINED,
    bookingId: closed._id,
    bookingNumber: closed.bookingNumber,
    actionUrl: `/quotes/${closed._id}`,
  })

  emitBookingStatusUpdate(closed)
  return closed
}

// -------------------------------------------------------------------------
// Reads
// -------------------------------------------------------------------------
const getQuote = async (user: IUser, id: string) => {
  const booking = await loadQuoteBooking(id)
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (
    !isAdmin &&
    booking.customer.toString() !== idOf(user) &&
    booking.artist.toString() !== idOf(user)
  ) {
    throw new AppError(httpStatus.FORBIDDEN, 'You do not have access to this quote')
  }
  await booking.populate([
    { path: 'customer', select: 'name profileImage' },
    { path: 'artist', select: 'name profileImage' },
  ])
  const preview = await buildPreview({
    artistId: idOf(booking.artist),
    visitType: booking.visitType,
    distanceKm: await distanceOfBooking(booking),
    travelFee: booking.travelFee,
    parkingFee: booking.parkingFee,
    quotedAmount: booking.quote?.quotedAmount ?? null,
    chargeAllNow: booking.status === BOOKING_STATUS.REQUESTED && isBookedLate(booking),
  })
  return {
    booking,
    breakdown: preview.breakdown,
    preview,
    schedule: buildSchedule(booking),
    consent: { text: QUOTE_CONSENT_TEXT, version: QUOTE_CONSENT_TEXT_VERSION },
  }
}

const listQuotes = async (
  user: IUser,
  query: { status?: string; page?: number | string; limit?: number | string }
) => {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 10))
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  const filter: Record<string, any> = { source: BOOKING_SOURCE.QUOTE }
  if (!isAdmin) {
    filter[user.role === 'artist' ? 'artist' : 'customer'] = user._id
  }
  if (query.status) filter['quote.status'] = query.status

  const [data, total] = await Promise.all([
    Booking.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('customer', 'name profileImage')
      .populate('artist', 'name profileImage'),
    Booking.countDocuments(filter),
  ])
  return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } }
}

export const quoteServices = {
  previewQuote,
  checkSlot,
  createQuote,
  sendQuote,
  acceptQuote,
  closeQuote,
  getQuote,
  listQuotes,
}
