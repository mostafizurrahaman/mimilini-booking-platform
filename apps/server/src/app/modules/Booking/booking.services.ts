import {
  bookingStart,
  getArtistTimezone,
  getServiceTimezone,
  toStoredDate,
} from '@app/libs/timezone'
import { countArtistBookingsOn, findArtistOverlap } from '@app/libs/booking-overlap'
import { getBookingTimes, parseInZone, HOLDS_SLOT_FILTER, BUSINESS_TIMEZONE } from '@repo/db'
import { notificationServices } from '../Notification/notification.services'
import { emitBookingStatusUpdate } from '../Chat/chat.socket'
import { sendBookingConfirmationEmail, sendProfessionalSummaryEmail } from './booking.emails'
import {
  Account,
  Address,
  ArtistBlockedDate,
  BLOCKED_DATE_TYPES,
  ArtistProfile,
  ArtistServices,
  AuthStatus,
  Availability,
  Booking,
  BOOKING_STATUS,
  QUOTE_STATUS,
  NOTIFICATION_TYPE,
  BookingHistory,
  BOOKING_TIMELINE_MILESTONE,
  PaymentMethod,
  PaymentTransaction,
  PAYMENT_GATEWAY,
  PAYMENT_STAGE_STATUS,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  Penalty,
  PENALTY_STATUS,
  PlatformSettings,
  PromoCode,
  PromoCodeUsage,
  Review,
  User,
  WalletLedger,
  WALLET_SOURCE,
  type IBooking,
  type IUser,
} from '@repo/db'
import { AppError } from '@repo/shared'
import { stripe, getOrCreateStripeGstTaxRate } from '@app/libs/stripe'
import configs from '@app/configs'
import { logger } from '@app/libs/logger'
import { withArtistLock } from '@app/libs/artist-lock'
import { assertQuoteSlotAvailable } from '../Quote/quote.slots'
import { withQuoteLock } from '../../jobs/quote.jobs'
import { chargeBalanceOnce, findPaidBalance } from '@app/libs/balance-charge'
import { withBookingLock } from '@app/libs/booking-lock'
import { transferArtistPayout } from '@app/libs/artist-payout'
import Stripe from 'stripe'
import mongoose from 'mongoose'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { walletServices } from '../Wallet/wallet.services'
import { uploadMultipleFileToS3 } from 'packages/media-hub/src'
import { AWS_FOLDER_NAMES } from '@app/libs/files_folder'
import { isValidCoordinates } from '@app/libs'
import {
  calculateBookingBreakdown,
  cancelledArtistPayout,
  calculateLateCancelSplit,
  lateCancellationCredit,
  calculateArtistCancellationPenalty,
  calculateDistanceKm,
  round2,
  resolveFinalDisplayedPdfUrl,
  resolveCancellationNoticeTexts,
  artistFundedDiscount,
  closePendingReschedule,
  QUOTE_BALANCE_DAYS_BEFORE,
} from './booking.utils'
import {
  findBookingPromo,
  holdPromoForClient,
  isPromoForArtist,
  releaseBookingPromo,
  returnPromoSlot,
  takePromoSlot,
} from '../PromoCode/promo-code.booking'
import {
  generateBookingTaxInvoice,
  generateBalancePaymentReceipt,
  generateArtistRctiInvoice,
} from './booking.invoice.utils'
import {
  generateAndUploadCustomerInvoicePdf,
  generateAndUploadArtistRctiPdf,
  generateAndUploadBalanceReceiptPdf,
  generateAndUploadCreditNotePdf,
  generateAndSaveBookingCustomPdf,
  generateAndSaveBalanceReceiptPdf,
  generateAndSaveCreditNotePdf,
} from './booking.pdf.generator'
import { cancelQuoteBooking } from '../Quote/quote.cancellation'
import { releaseQuoteAdvance } from '../../jobs/quote.jobs'

export interface ICreateBookingInput {
  artist: string
  services: string[]
  visitType: 'home_visit' | 'salon_visit'
  address?: string
  bookingDate: string // YYYY-MM-DD
  startTime: string // HH:mm
  guestCount: number
  promoCode?: string
  usePlatformCredit?: boolean
  isQuickBooking?: boolean
  paymentMethodId?: string
}

export interface ICheckoutPreviewInput {
  artist: string
  services: string[]
  guestCount: number
  visitType?: 'home_visit' | 'salon_visit'
  address?: string
  promoCode?: string
  usePlatformCredit?: boolean
}

export interface IPublicCheckoutPreviewInput {
  artist: string
  services: string[]
  guestCount: number
  visitType?: 'home_visit' | 'salon_visit'
  latitude?: number
  longitude?: number
  promoCode?: string
}

/**
 * Extracts and deduplicates service IDs from input services array
 */
const extractServiceIds = (services: string[] = []): string[] => {
  if (!Array.isArray(services)) return []
  return Array.from(new Set(services.map((s) => String(s).trim()).filter(Boolean)))
}

/**
 * Generates a human-friendly unique booking number: BK-YYMM-XXXX
 */
const generateBookingNumber = (): string => {
  const datePart = moment().format('YYMM')
  const randomPart = Math.random().toString(36).substring(2, 6).toUpperCase()
  return `BK-${datePart}-${randomPart}`
}

/**
 * Preview financial breakdown before booking confirmation
 */
const checkoutPreview = async (user: IUser, input: ICheckoutPreviewInput) => {
  const serviceIds = extractServiceIds(input.services)
  if (serviceIds.length === 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'At least one service must be selected')
  }

  const services = await ArtistServices.find({ _id: { $in: serviceIds }, isActive: true })
  if (services.length !== serviceIds.length) {
    throw new AppError(httpStatus.NOT_FOUND, 'One or more selected services are unavailable or inactive')
  }

  for (const s of services) {
    if (s.artist.toString() !== input.artist.toString()) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected service '${s.name}' does not belong to this professional`
      )
    }
  }

  if (user._id.toString() === input.artist.toString()) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You cannot book your own service'
    )
  }

  const artistProfile = await ArtistProfile.findOne({ user: input.artist })
  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found')
  }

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

  const guestCount = Math.max(1, Number(input.guestCount) || 1)
  const totalServicePrice = round2(
    services.reduce((acc, s) => acc + (s.price || 0) * guestCount, 0)
  )
  const totalDuration = services.reduce(
    (acc, s) => acc + (s.durationMinutes || 60) * guestCount,
    0
  )

  const platformSettings = await PlatformSettings.getSettings()
  const platformCommissionPercent = platformSettings?.platformPercentage ?? 20
  const gstPercent = platformSettings?.gstPercentage ?? 10
  const stripeGstTaxRateId = platformSettings?.stripeGstTaxRateId || null
  const travelingFeePerKm = platformSettings?.travelingFeePerKm ?? 0

  let travelFee = 0
  let distanceKm = 0
  const visitType = input.visitType || 'home_visit'
  let addressDoc: any = null

  if (input.address) {
    if (!mongoose.isValidObjectId(input.address)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid address ID format')
    }
    const foundAddress = await Address.findById(input.address)
    if (!foundAddress) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Client address is not listed in the database. Please provide a valid saved address.'
      )
    }
    if (foundAddress.customer.toString() !== user._id.toString()) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Selected address is not listed under your account.'
      )
    }
    addressDoc = foundAddress
  }

  if (visitType === 'home_visit') {
    if (!input.address || !addressDoc) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Client address is required for home visits to calculate travel fee'
      )
    }

    if (!addressDoc.location?.coordinates) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Client address is missing location coordinates'
      )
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

    const artistMaxRadius = artistProfile.travelRadius || 0
    if (artistMaxRadius > 0 && distanceKm > artistMaxRadius) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected address is outside this professional's travel radius (${artistMaxRadius} km). Current distance: ${distanceKm} km.`
      )
    }

    travelFee = round2(distanceKm * travelingFeePerKm)
  }

  // Promo code
  let promoDoc = null
  if (input.promoCode) {
    promoDoc = await findBookingPromo(input.promoCode, input.artist)
    if (promoDoc) {
      const alreadyUsed = await PromoCodeUsage.exists({
        user: user._id,
        promoCode: promoDoc._id,
      })
      if (alreadyUsed) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          'You have already used this promo code. Promo codes can only be used once per client.'
        )
      }
    }
  }

  // Wallet balance
  const wallet = await walletServices.getMyWallet(user._id)

  const breakdown = calculateBookingBreakdown({
    servicePrice: totalServicePrice,
    travelFee,
    parkingFee: 0,
    isArtistGstRegistered: artistProfile.isGstRegistered,
    promoCode: promoDoc,
    usePlatformCredit: Boolean(input.usePlatformCredit),
    availableWalletCredit: wallet.balance,
    platformCommissionPercent,
    gstPercent,
  })

  return {
    service: {
      id: services[0]?._id,
      name: services.map((s) => s.name).join(', '),
      unitPrice: services[0]?.price,
      guestCount,
      totalServicePrice,
      durationMinutes: totalDuration,
    },
    services: services.map((s) => ({
      id: s._id,
      name: s.name,
      unitPrice: s.price,
      guestCount,
      totalServicePrice: round2((s.price || 0) * guestCount),
      durationMinutes: (s.durationMinutes || 60) * guestCount,
    })),
    travel: {
      visitType,
      distanceKm,
      travelFee,
      parkingFee: 0,
    },
    artist: {
      id: input.artist,
      businessName: artistProfile.businessName,
      isGstRegistered: artistProfile.isGstRegistered,
      travelRadius: artistProfile.travelRadius,
    },
    taxConfig: {
      gstPercentage: gstPercent,
      stripeGstTaxRateId,
    },
    walletBalance: wallet.balance,
    breakdown,
  }
}

/**
 * Public preview financial breakdown using coordinates instead of saved address
 */
const publicCheckoutPreview = async (input: IPublicCheckoutPreviewInput) => {
  const serviceIds = extractServiceIds(input.services)
  if (serviceIds.length === 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'At least one service must be selected')
  }

  const services = await ArtistServices.find({ _id: { $in: serviceIds }, isActive: true })
  if (services.length !== serviceIds.length) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      'One or more selected services are unavailable or inactive'
    )
  }

  for (const s of services) {
    if (s.artist.toString() !== input.artist.toString()) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected service '${s.name}' does not belong to this professional`
      )
    }
  }

  const artistProfile = await ArtistProfile.findOne({ user: input.artist })
  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found')
  }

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

  const guestCount = Math.max(1, Number(input.guestCount) || 1)
  const totalServicePrice = round2(
    services.reduce((acc, s) => acc + (s.price || 0) * guestCount, 0)
  )
  const totalDuration = services.reduce(
    (acc, s) => acc + (s.durationMinutes || 60) * guestCount,
    0
  )

  const platformSettings = await PlatformSettings.getSettings()
  const platformCommissionPercent = platformSettings?.platformPercentage ?? 20
  const gstPercent = platformSettings?.gstPercentage ?? 10
  const stripeGstTaxRateId = platformSettings?.stripeGstTaxRateId || null
  const travelingFeePerKm = platformSettings?.travelingFeePerKm ?? 0

  let travelFee = 0
  let distanceKm = 0
  const visitType = input.visitType || 'home_visit'

  if (visitType === 'home_visit') {
    if (input.latitude === undefined || input.longitude === undefined) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Latitude and longitude coordinates are required for home visits to calculate travel fee'
      )
    }

    const latNum = Number(input.latitude)
    const lngNum = Number(input.longitude)
    if (!isValidCoordinates(latNum, lngNum)) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Invalid latitude or longitude coordinates provided'
      )
    }

    if (!artistProfile.location?.coordinates) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Professional location coordinates not configured on profile'
      )
    }

    distanceKm = calculateDistanceKm(
      artistProfile.location.coordinates as [number, number],
      [lngNum, latNum]
    )

    const artistMaxRadius = artistProfile.travelRadius || 0
    if (artistMaxRadius > 0 && distanceKm > artistMaxRadius) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected location is outside this professional's travel radius (${artistMaxRadius} km). Current distance: ${distanceKm} km.`
      )
    }

    travelFee = round2(distanceKm * travelingFeePerKm)
  }

  // Promo code check
  let promoDoc = null
  if (input.promoCode) {
    promoDoc = await findBookingPromo(input.promoCode, input.artist)
  }

  const breakdown = calculateBookingBreakdown({
    servicePrice: totalServicePrice,
    travelFee,
    parkingFee: 0,
    isArtistGstRegistered: artistProfile.isGstRegistered,
    promoCode: promoDoc,
    usePlatformCredit: false,
    availableWalletCredit: 0,
    platformCommissionPercent,
    gstPercent,
  })

  return {
    service: {
      id: services[0]?._id,
      name: services.map((s) => s.name).join(', '),
      unitPrice: services[0]?.price,
      guestCount,
      totalServicePrice,
      durationMinutes: totalDuration,
    },
    services: services.map((s) => ({
      id: s._id,
      name: s.name,
      unitPrice: s.price,
      guestCount,
      totalServicePrice: round2((s.price || 0) * guestCount),
      durationMinutes: (s.durationMinutes || 60) * guestCount,
    })),
    travel: {
      visitType,
      distanceKm,
      travelFee,
      parkingFee: 0,
    },
    artist: {
      id: input.artist,
      businessName: artistProfile.businessName,
      isGstRegistered: artistProfile.isGstRegistered,
      travelRadius: artistProfile.travelRadius,
    },
    taxConfig: {
      gstPercentage: gstPercent,
      stripeGstTaxRateId,
    },
    walletBalance: 0,
    breakdown,
  }
}

/**
 * Ensures the given YYYY-MM-DD calendar date is not blocked by the artist.
 */
const assertDateNotBlockedByArtist = async (
  artistId: any,
  dateStr: string,
  customMessage?: string
) => {
  const blockedDate = await ArtistBlockedDate.findOne({
    user: artistId,
    date: dateStr,
  })
  if (blockedDate) {
    throw new AppError(
      httpStatus.CONFLICT,
      customMessage ||
        `The professional is unavailable on this date (${blockedDate.reason || 'Blocked date'}).`
    )
  }
}

/**
 * Create a new booking, apply promo/wallet, charge 20% deposit and vault card
 */
// One at a time per professional, so two customers cannot take the same slot
const createBooking = async (user: IUser, input: ICreateBookingInput) =>
  withArtistLock(String(input.artist), () => createBookingUnlocked(user, input))

const createBookingUnlocked = async (user: IUser, input: ICreateBookingInput) => {
  const serviceIds = extractServiceIds(input.services)
  if (serviceIds.length === 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'At least one service must be selected')
  }

  const services = await ArtistServices.find({ _id: { $in: serviceIds }, isActive: true })
  if (services.length !== serviceIds.length) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      'One or more selected services are unavailable or inactive'
    )
  }

  for (const s of services) {
    if (s.artist.toString() !== input.artist.toString()) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected service '${s.name}' does not belong to this professional`
      )
    }
  }

  if (user._id.toString() === input.artist.toString()) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You cannot book your own service'
    )
  }

  const artistProfile = await ArtistProfile.findOne({ user: input.artist })
  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found')
  }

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

  const guestCount = Math.max(1, Number(input.guestCount) || 1)
  const totalServicePrice = round2(
    services.reduce((acc, s) => acc + (s.price || 0) * guestCount, 0)
  )

  // 1. Calculate appointment end time (duration multiplied by guest count across all services)
  const duration = services.reduce(
    (acc, s) => acc + (s.durationMinutes || 60) * guestCount,
    0
  )
  // The requested time is wall-clock time at the place of service.
  const timezone = await getServiceTimezone({
    artistId: input.artist,
    visitType: input.visitType,
    addressId: input.address,
  })
  const artistTimezone = await getArtistTimezone(input.artist)
  const startMoment = parseInZone(input.bookingDate, input.startTime, timezone)
  if (!startMoment.isValid() || startMoment.isBefore(moment())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Booking date and time must be in the future')
  }
  const normalizedStartTime = startMoment.format('HH:mm')
  const endMoment = startMoment.clone().add(duration, 'minutes')
  const endTime = endMoment.format('HH:mm')
  const appointmentDate = toStoredDate(startMoment.format('YYYY-MM-DD'))

  // 1b. Reject if the artist has blocked this date (blocked dates are in the artist's zone)
  const artistDate = startMoment.clone().tz(artistTimezone).format('YYYY-MM-DD')
  await assertDateNotBlockedByArtist(
    input.artist,
    artistDate,
    'This professional is unavailable on the selected date.'
  )

  // 2. Check artist schedule settings (minNotice, maxBookingPerDay, isQuickBookingEnabled)
  const availability = await Availability.findOne({ user: input.artist })
  if (availability) {
    const minNoticeHours = availability.minNotice || 0
    if (minNoticeHours > 0 && startMoment.isBefore(moment().add(minNoticeHours, 'hours'))) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `This professional requires at least ${minNoticeHours} hours advance notice for appointments.`
      )
    }

    if (availability.maxBookingPerDay) {
      const dailyCount = await countArtistBookingsOn({
        artistId: input.artist,
        dateStr: artistDate,
        artistTimezone,
      })
      if (dailyCount >= availability.maxBookingPerDay) {
        throw new AppError(
          httpStatus.CONFLICT,
          `This professional has reached the maximum booking limit for this day (${availability.maxBookingPerDay} bookings).`
        )
      }
    }
  }

  const wantsQuickBooking = Boolean(input.isQuickBooking)
  const artistAllowsQuickBooking = Boolean(availability?.isQuickBookingEnabled)

  if (wantsQuickBooking && !artistAllowsQuickBooking) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Quick Booking is not available for this professional. Please submit a standard booking request.'
    )
  }

  const isQuickBooking = wantsQuickBooking && artistAllowsQuickBooking

  // 3. Check for double booking conflicts on the artist schedule
  const existingConflict = await findArtistOverlap({
    artistId: input.artist,
    start: startMoment,
    end: endMoment,
  })

  if (existingConflict) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This professional is already booked for the selected time slot. Please choose another time.'
    )
  }

  // Vacation, working days, hours and breaks: the same rules a quote has to pass
  await assertQuoteSlotAvailable({
    artistId: input.artist,
    bookingDate: input.bookingDate,
    startTime: normalizedStartTime,
    endTime,
    timezone,
  })

  // 4. Address & Travel Distance Calculation
  let travelFee = 0
  let distanceKm = 0
  let addressDoc: any = null
  let serviceLocationSnapshot: any = null

  if (input.address) {
    if (!mongoose.isValidObjectId(input.address)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid address ID format')
    }
    const foundAddress = await Address.findById(input.address)
    if (!foundAddress) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Client address is not listed in the database. Please provide a valid saved address.'
      )
    }
    if (foundAddress.customer.toString() !== user._id.toString()) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Selected address is not listed under your account.'
      )
    }
    addressDoc = foundAddress
    serviceLocationSnapshot = {
      address: addressDoc.address,
      suburb: addressDoc.city || '',
      state: addressDoc.state || '',
      postalCode: addressDoc.postalCode || '',
      coordinates: addressDoc.location?.coordinates,
    }
  }

  if (input.visitType === 'home_visit') {
    if (!input.address || !addressDoc) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Client address is required for home visits to calculate travel fee'
      )
    }

    if (!addressDoc.location?.coordinates) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Client address is missing location coordinates'
      )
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

    const artistMaxRadius = artistProfile.travelRadius || 0
    if (artistMaxRadius > 0 && distanceKm > artistMaxRadius) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Selected address is outside this professional's travel radius (${artistMaxRadius} km). Current distance: ${distanceKm} km.`
      )
    }

    const platformSettings = await PlatformSettings.getSettings()
    travelFee = round2(distanceKm * (platformSettings?.travelingFeePerKm || 0))
  }

  // 5. Promo Code check
  let promoDoc = null
  if (input.promoCode) {
    promoDoc = await findBookingPromo(input.promoCode, input.artist)
    if (!promoDoc) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid promo code')
    }
    const alreadyUsed = await PromoCodeUsage.exists({
      user: user._id,
      promoCode: promoDoc._id,
    })
    if (alreadyUsed) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'You have already used this promo code. Promo codes can only be used once per client.'
      )
    }
  }

  // 6. Wallet platform credit check
  const wallet = await walletServices.getMyWallet(user._id)

  const platformSettings = await PlatformSettings.getSettings()
  const platformCommissionPercent = platformSettings?.platformPercentage ?? 20
  const gstPercent = platformSettings?.gstPercentage ?? 10

  let stripeGstTaxRateId = platformSettings?.stripeGstTaxRateId
  if (!stripeGstTaxRateId) {
    try {
      const taxRate = await getOrCreateStripeGstTaxRate(gstPercent)
      stripeGstTaxRateId = taxRate.id
      if (platformSettings) {
        platformSettings.stripeGstTaxRateId = taxRate.id
        await platformSettings.save()
      }
    } catch (taxErr: any) {
      // Fallback
    }
  }

  // 7. Calculate Financial Breakdown
  const breakdown = calculateBookingBreakdown({
    servicePrice: totalServicePrice,
    travelFee,
    parkingFee: 0,
    isArtistGstRegistered: artistProfile.isGstRegistered,
    promoCode: promoDoc,
    usePlatformCredit: Boolean(input.usePlatformCredit),
    availableWalletCredit: wallet.balance,
    platformCommissionPercent,
    gstPercent,
  })

  const bookingNumber = generateBookingNumber()
  const bookingGroupId = `GRP-${bookingNumber}`
  const balanceDueDate = startMoment.clone().subtract(24, 'hours').toDate()

  let stripePaymentIntentId: string | undefined
  let clientSecret: string | undefined
  let initialStatus: 'pending' | 'captured' = 'pending'
  let bookingStatus: string = BOOKING_STATUS.REQUESTED
  let stripeInvoiceId: string | null = null
  let stripeInvoiceUrl: string | null = null
  let stripeInvoicePdf: string | null = null
  let effectivePaymentMethodId: string | undefined

  // 8. Validate and retrieve customer payment method
  if (input.paymentMethodId) {
    const existingCard = await PaymentMethod.findOne(
      mongoose.isValidObjectId(input.paymentMethodId)
        ? { _id: input.paymentMethodId }
        : { stripePaymentMethodId: input.paymentMethodId }
    )
    if (!existingCard) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Payment method is not listed in the database. Please provide a valid saved payment method.'
      )
    }
    if (existingCard.user.toString() !== user._id.toString()) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Selected payment method is not listed under your account.'
      )
    }
    effectivePaymentMethodId = existingCard.stripePaymentMethodId
  }

  if (isQuickBooking) {
    // 7. Verify Stripe customer exists
    if (!user.stripeCustomerId) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Stripe client profile not found. Please setup a payment method first.'
      )
    }

    if (breakdown.initialDepositAmount > 0 && !effectivePaymentMethodId) {
      const defaultCard = await PaymentMethod.findOne({ user: user._id, isDefault: true })
      if (!defaultCard) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          'Payment method required for quick booking deposit.'
        )
      }
      effectivePaymentMethodId = defaultCard.stripePaymentMethodId
    }
  }

  // 8a. Hold the promo before any money moves, so two requests cannot both use the last one
  const appliedPromo = promoDoc && breakdown.discountAmount > 0 ? promoDoc : null
  let promoSlotTaken = false
  if (appliedPromo) {
    await holdPromoForClient({
      promoId: appliedPromo._id,
      userId: user._id,
      discountAmount: breakdown.discountAmount,
    })
  }
  const releasePromoHold = async () => {
    if (!appliedPromo) return
    if (promoSlotTaken) await returnPromoSlot(appliedPromo._id)
    promoSlotTaken = false
    await PromoCodeUsage.deleteOne({ promoCode: appliedPromo._id, user: user._id })
  }

  let booking: any
  try {
  // Only a charge made now counts against the usage limit; a request counts when accepted
  if (appliedPromo && isQuickBooking) {
    promoSlotTaken = await takePromoSlot(appliedPromo._id)
    if (!promoSlotTaken) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This promo code has reached its maximum usage limit.'
      )
    }
  }

  // 8b. Debit wallet credit after the card checks, so a rejected request never loses credit
  if (breakdown.platformCreditApplied > 0) {
    await walletServices.debitUserWallet({
      userId: user._id,
      amount: breakdown.platformCreditApplied,
      source: WALLET_SOURCE.BOOKING_PAYMENT,
      bookingGroupId,
      description: `Platform credit applied to booking #${bookingNumber}`,
    })
  }

  if (isQuickBooking) {
    const stripeCustomerId = user.stripeCustomerId!

    // 9. 20% Deposit Stripe Payment Intent
    if (breakdown.initialDepositAmount > 0 && effectivePaymentMethodId) {
      try {
        const piParams: Stripe.PaymentIntentCreateParams = {
          amount: Math.round(breakdown.initialDepositAmount * 100), // in cents
          currency: 'aud',
          customer: stripeCustomerId,
          payment_method: effectivePaymentMethodId,
          confirm: true, // Attempt capture immediately
          off_session: true, // Card is pre-vaulted and authorized
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          transfer_group: bookingGroupId,
          metadata: {
            bookingNumber,
            bookingGroupId,
            userId: user._id.toString(),
            artistId: input.artist,
            type: PAYMENT_TRANSACTION_TYPE.INITIAL_20,
            gstPercentage: gstPercent.toString(),
            gstAmount: breakdown.serviceGst.toString(),
            stripeGstTaxRateId: stripeGstTaxRateId || '',
          },
        }

        const paymentIntent = await stripe.paymentIntents.create(piParams)

        stripePaymentIntentId = paymentIntent.id
        clientSecret = paymentIntent.client_secret || undefined

        if (paymentIntent.status === 'succeeded') {
          initialStatus = 'captured'
          bookingStatus = BOOKING_STATUS.CONFIRMED
        }
      } catch (paymentErr: any) {
        if (breakdown.platformCreditApplied > 0) {
          await walletServices.rollbackDebit(
            user._id,
            breakdown.platformCreditApplied,
            undefined,
            'Initial deposit payment failed - credit reversed'
          )
        }
        throw new AppError(
          httpStatus.BAD_REQUEST,
          `Payment failed: ${paymentErr?.message || 'Card declined'}`
        )
      }
    } else {
      // Booking is fully covered by promo or platform credit
      initialStatus = 'captured'
      bookingStatus = BOOKING_STATUS.CONFIRMED
    }
  } else {
    // Quick booking disabled: Customer places booking request; no charge executed yet.
    if (!effectivePaymentMethodId) {
      const defaultCard = await PaymentMethod.findOne({ user: user._id, isDefault: true })
      if (defaultCard) {
        effectivePaymentMethodId = defaultCard.stripePaymentMethodId
      }
    }
    bookingStatus = BOOKING_STATUS.REQUESTED
  }

  // 11. Not charged after all: give the use back to the code
  if (promoSlotTaken && initialStatus !== 'captured') {
    await returnPromoSlot(appliedPromo!._id)
    promoSlotTaken = false
  }

  // 12. Create Booking Document
  booking = await Booking.create({
    bookingNumber,
    bookingGroupId,
    customer: user._id,
    artist: input.artist,
    service: new mongoose.Types.ObjectId(serviceIds[0]),
    services: serviceIds.map((id) => new mongoose.Types.ObjectId(id)),
    visitType: input.visitType,
    address: input.address,
    serviceLocationSnapshot: serviceLocationSnapshot || undefined,
    bookingDate: appointmentDate,
    timezone,
    startTime: normalizedStartTime,
    endTime,
    durationMinutes: duration,
    guestCount,
    status: bookingStatus,
    isQuickBooking,
    usePlatformCredit: Boolean(input.usePlatformCredit),
    servicePrice: breakdown.servicePrice,
    travelFee: breakdown.travelFee,
    parkingFee: breakdown.parkingFee,
    grossAmount: breakdown.grossAmount,
    discountAmount: breakdown.discountAmount,
    platformCreditApplied: breakdown.platformCreditApplied,
    gstAmount: breakdown.serviceGst,
    stripeGstTaxRateId: stripeGstTaxRateId || null,
    totalBookingPrice: breakdown.totalBookingPrice,
    initialPayment: {
      percentage: 20,
      amount: breakdown.initialDepositAmount,
      status: initialStatus,
      stripePaymentIntentId: stripePaymentIntentId || null,
      paidAt: initialStatus === 'captured' ? new Date() : null,
    },
    balancePayment: {
      percentage: 80,
      amount: breakdown.balanceDueAmount,
      dueDate: balanceDueDate,
      status:
        breakdown.balanceDueAmount === 0
          ? PAYMENT_STAGE_STATUS.CAPTURED
          : PAYMENT_STAGE_STATUS.PENDING,
      paidAt: breakdown.balanceDueAmount === 0 ? new Date() : null,
    },
    stripeCustomerId: user.stripeCustomerId || null,
    stripePaymentMethodId: effectivePaymentMethodId || null,
    platformCommissionPercentage: breakdown.platformCommissionPercentage,
    platformCommissionAmount: breakdown.platformCommissionAmount,
    platformCommissionGst: breakdown.platformCommissionGst,
    stripeInitialFee: breakdown.stripeInitialFee,
    stripeBalanceFee: breakdown.stripeBalanceFee,
    artistNetPayout: breakdown.artistNetPayout,
    promoCode: appliedPromo?._id || null,
    promoCodeText: appliedPromo?.promoCode || null,
  })
  } catch (err) {
    await releasePromoHold()
    throw err
  }

  // 12b. Point the held promo use at its booking
  if (appliedPromo) {
    try {
      await PromoCodeUsage.updateOne(
        { promoCode: appliedPromo._id, user: user._id },
        { $set: { booking: booking._id } }
      )
    } catch (usageErr: any) {
      logger.warn(`[Promo] Could not link usage to booking ${bookingNumber}: ${usageErr?.message}`)
    }
  }

  // 13. Issue official Stripe Tax Invoice if payment captured immediately
  if (initialStatus === 'captured') {
    await issueCustomerStripeInvoice(booking)
  }

  // 13b. Generate Customer Custom PDF Invoice immediately for all bookings (Pending or Confirmed)
  try {
    const generatedPdfUrl = await generateAndSaveBookingCustomPdf(booking._id.toString())
    if (generatedPdfUrl) {
      booking.customPdf = generatedPdfUrl
    }
  } catch (pdfErr) {
    logger.warn('[Custom PDF] Failed to generate custom PDF during booking creation:', pdfErr)
  }

  // 13. Create PaymentTransaction audit record if payment occurred
  if (
    initialStatus === 'captured' &&
    (breakdown.initialDepositAmount > 0 || breakdown.platformCreditApplied > 0)
  ) {
    const txnPayload: any = {
      transactionId: `TXN-${bookingNumber}-01`,
      booking: (booking as any)._id,
      bookingGroupId,
      user: (user as any)._id,
      artist: input.artist,
      type: PAYMENT_TRANSACTION_TYPE.INITIAL_20,
      gateway:
        breakdown.platformCreditApplied > 0
          ? PAYMENT_GATEWAY.MIXED
          : PAYMENT_GATEWAY.STRIPE_CONNECT,
      status: PAYMENT_STATUS.SUCCEEDED,
      currency: 'AUD',
      amount: breakdown.initialDepositAmount,
      platformCreditUsed: breakdown.platformCreditApplied,
      marketplaceFee: breakdown.platformCommissionAmount,
      marketplaceFeeGst: breakdown.platformCommissionGst,
      stripeFeeBorne: breakdown.stripeInitialFee,
      artistNetShare: 0, // Artist gets payout upon 80% & completion
    }
    if (stripePaymentIntentId) {
      txnPayload.stripePaymentIntentId = stripePaymentIntentId
    }
    try {
      await PaymentTransaction.findOneAndUpdate(
        {
          $or: [
            ...(stripePaymentIntentId ? [{ stripePaymentIntentId }] : []),
            { transactionId: `TXN-${bookingNumber}-01` },
            { booking: (booking as any)._id, type: PAYMENT_TRANSACTION_TYPE.INITIAL_20 },
          ],
        },
        { $set: txnPayload },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )
    } catch (txnErr: any) {
      logger.warn(`[PaymentTransaction] Deposit audit record upsert notice: ${txnErr?.message}`)
    }
  }

  // Record BookingHistory
  await recordBookingHistory({
    booking: (booking as any)._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.BOOKING_CREATED,
    title: 'Booking request submitted',
    description: 'Booking request submitted',
    customerTitle: 'Booking request submitted',
    customerDescription: 'Booking request submitted',
    performedBy: user._id,
    performedByRole: 'customer',
  })

  if (initialStatus === 'captured') {
    await recordBookingHistory({
      booking: (booking as any)._id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
      title: 'Deposit Paid',
      description: 'You paid 20% deposit',
      customerTitle: 'Deposit Paid',
      customerDescription: 'You paid 20% deposit',
      performedBy: user._id,
      performedByRole: 'customer',
      metadata: { stripePaymentIntentId },
    })
  }

  // Notify professional of incoming request or confirmed quick booking
  try {
    await notificationServices.sendNotification({
      recipient: booking.artist,
      sender: user._id,
      senderName: user.name,
      senderPicture: user.profileImage,
      title: isQuickBooking ? 'New Quick Booking Confirmed' : 'New Booking Request',
      message: isQuickBooking
        ? `${user.name} has booked and confirmed #${booking.bookingNumber} via Quick Booking`
        : `${user.name} has requested a new booking #${booking.bookingNumber}`,
      type: isQuickBooking ? NOTIFICATION_TYPE.BOOKING_CONFIRMED : NOTIFICATION_TYPE.BOOKING_REQUESTED,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      actionUrl: `/bookings/${booking._id}`,
    })
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify professional:', notifErr)
  }

  // Notify customer of created booking
  try {
    await notificationServices.sendNotification({
      recipient: user._id,
      title: isQuickBooking ? 'Booking Confirmed' : 'Booking Request Sent',
      message: isQuickBooking
        ? `Your quick booking #${booking.bookingNumber} is confirmed! Initial deposit ($${breakdown.initialDepositAmount} AUD) was charged.`
        : `Your booking request #${booking.bookingNumber} has been sent to the professional. You will be notified once they accept.`,
      type: isQuickBooking ? NOTIFICATION_TYPE.BOOKING_CONFIRMED : NOTIFICATION_TYPE.BOOKING_REQUESTED,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      actionUrl: `/bookings/${booking._id}`,
    })
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify customer of booking creation:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  if (isQuickBooking) {
    void sendBookingConfirmationEmail(booking)
  }

  return {
    booking,
    clientSecret,
    breakdown,
  }
}

/** Stripe's customer credit is shared by all their bookings: one invoice changes it at a time. */
const withStripeCreditLock = <T>(stripeCustomerId: string, task: () => Promise<T>) =>
  withArtistLock(`stripe-credit:${stripeCustomerId}`, task)

/** Takes the same lock for a stretch of a longer function; call the result to let go. */
const holdStripeCredit = (stripeCustomerId: string) =>
  new Promise<() => void>((held) => {
    void withStripeCreditLock(stripeCustomerId, () => new Promise<void>((done) => held(done)))
  })

const voidOrCreditNoteInvoice = async (
  invoiceId: string | null | undefined,
  bookingNumber: string
) => {
  if (!invoiceId) return

  let owner: string | null = null
  try {
    const { customer } = await stripe.invoices.retrieve(invoiceId)
    owner = typeof customer === 'string' ? customer : customer?.id || null
  } catch (err: any) {
    logger.warn(`Could not read invoice ${invoiceId} before cancelling it: ${err?.message}`)
  }

  const cancelInvoice = () => cancelStripeInvoice(invoiceId, bookingNumber)
  await (owner ? withStripeCreditLock(owner, cancelInvoice) : cancelInvoice())
}

const cancelStripeInvoice = async (invoiceId: string, bookingNumber: string) => {
  let customerIdToClear: string | null = null
  try {
    const voided = await stripe.invoices.voidInvoice(invoiceId)
    customerIdToClear =
      typeof voided.customer === 'string' ? voided.customer : voided.customer?.id || null
  } catch (voidErr: any) {
    // If invoice was already marked paid or cannot be voided, issue Credit Note for legal cancellation
    try {
      const cn = await stripe.creditNotes.create({
        invoice: invoiceId,
        reason: 'order_cancellation',
        memo: `Cancelled booking #${bookingNumber}`,
      })
      customerIdToClear =
        typeof cn.customer === 'string' ? cn.customer : cn.customer?.id || null
    } catch (cnErr: any) {
      logger.warn(`Failed to void or credit-note invoice ${invoiceId}: ${cnErr?.message}`)
    }
  }

  // Ensure voided/credited invoice does not leave orphan credit balance on the Stripe customer
  if (customerIdToClear) {
    try {
      const cust = await stripe.customers.retrieve(customerIdToClear)
      if (!cust.deleted && typeof cust.balance === 'number' && cust.balance < 0) {
        await stripe.customers.createBalanceTransaction(customerIdToClear, {
          amount: -cust.balance,
          currency: 'aud',
          description: `Clear residual credit balance from cancelled booking #${bookingNumber}`,
        })
      }
    } catch {
      // safe fallback
    }
  }
}

/**
 * Cancel Booking adhering to the 24h refund / forfeiture policy
 */
/**
 * Customer specific cancellation service
 */
// One cancellation per booking at a time (single PM2 instance). Separate from the quote
// money lock, which cancelQuoteBooking takes inside this one.
/** A cancel in the middle of a charge would take the money for a cancelled booking. */
const assertNoPaymentInProgress = async (booking: any) => {
  if (booking.balancePayment?.status !== PAYMENT_STAGE_STATUS.PROCESSING) return

  const claimedAt = booking.balancePayment.paidAt
  if (claimedAt && moment().diff(claimedAt, 'minutes') < 10) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'A payment is being processed for this booking. Please try again in a few minutes.'
    )
  }

  // Left over from a crash: ask Stripe whether the money was taken
  const paid = booking.stripeCustomerId
    ? await findPaidBalance(booking.stripeCustomerId, booking.bookingNumber)
    : undefined
  booking.balancePayment.status = paid
    ? PAYMENT_STAGE_STATUS.CAPTURED
    : PAYMENT_STAGE_STATUS.PENDING
  if (paid) booking.balancePayment.stripePaymentIntentId = paid.id
  else booking.balancePayment.paidAt = null
  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        'balancePayment.status': booking.balancePayment.status,
        ...(paid
          ? { 'balancePayment.stripePaymentIntentId': paid.id }
          : { 'balancePayment.paidAt': null }),
      },
    }
  )
}

/** Work has started or a no-show is under review: only an admin decides from here. */
const assertNotUnderWayOrDisputed = (status: string) => {
  if (status === BOOKING_STATUS.IN_PROGRESS || status === BOOKING_STATUS.NO_SHOW_PENDING) {
    throw new AppError(httpStatus.BAD_REQUEST, `Cannot cancel a booking that is '${status}'`)
  }
}

/** A quote cancelled before it was accepted must not stay 'requested' / 'quoted'. */
const closeUnacceptedQuote = (booking: any, reason: string) => {
  if (booking.source !== 'quote' || !booking.quote) return
  booking.quote.status = QUOTE_STATUS.CLOSED
  booking.quote.closedReason = reason
}

const customerCancelUnlocked = async (
  user: IUser,
  bookingId: string,
  cancellationReason?: string
) => {
  if (!cancellationReason || !cancellationReason.trim()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Cancellation reason is required to cancel a booking')
  }
  const booking = await Booking.findById(bookingId).populate('artist customer')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }
  await assertNoPaymentInProgress(booking)

  const isCustomer = booking.customer._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isCustomer && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the client can cancel this booking')
  }
  if (booking.source === 'quote' && !isCustomer) {
    throw new AppError(httpStatus.FORBIDDEN, 'Admin cannot cancel quote bookings')
  }

  if (
    booking.status === BOOKING_STATUS.CANCELLED ||
    booking.status === BOOKING_STATUS.COMPLETED ||
    booking.status === BOOKING_STATUS.DECLINED ||
    booking.status === BOOKING_STATUS.NO_SHOW
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot cancel booking that is already '${booking.status}'`
    )
  }
  assertNotUnderWayOrDisputed(booking.status)
  if (!isAdmin && bookingStart(booking).isSameOrBefore(moment())) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This appointment has already started. It can no longer be cancelled; please contact support.'
    )
  }

  const isInitialPaid = booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED
  const isBalancePaid =
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (booking.balancePayment.amount || 0) > 0

  // Accepted quote bookings have their own money rules
  if (booking.source === 'quote' && isInitialPaid) {
    return cancelQuoteBooking(user, bookingId, 'customer', cancellationReason.trim())
  }

  // Pre-payment cancellation (Rule 1): Customer cancels before paying/confirming -> no charge, no refund
  if (!isInitialPaid) {
    closeUnacceptedQuote(booking, cancellationReason.trim())
    booking.status = BOOKING_STATUS.CANCELLED
    if (booking.rescheduleRequest && booking.rescheduleRequest.status === 'pending') {
      booking.rescheduleRequest.status = 'declined'
      booking.rescheduleRequest.respondedAt = new Date()
      booking.rescheduleRequest.declineReason = 'Cancelled: Booking was cancelled before payment'
    }
    booking.cancelledBy = user._id
    booking.cancelledByRole = isAdmin && !isCustomer ? 'admin' : 'customer'
    booking.cancellationReason = cancellationReason || 'Cancelled by client before payment/confirmation'
    booking.cancelledAt = new Date()
    booking.cancellationFeeCharged = 0
    booking.depositForfeited = false
    booking.platformCreditIssued = 0

    if (booking.platformCreditApplied > 0) {
      await walletServices.creditUserWallet({
        userId: booking.customer._id,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Booking #${booking.bookingNumber} cancelled before payment - platform credit restored`,
      })
    }

    await releaseBookingPromo(booking, false)

    await booking.save()

    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.CANCELLED,
      milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
      title: 'Booking Cancelled',
      description: 'Client cancelled the booking request before payment',
      performedBy: user._id,
      performedByRole: booking.cancelledByRole,
      note: booking.cancellationReason,
    })

    // Notify artist
    try {
      await notificationServices.sendNotification({
        recipient: (booking.artist as any)._id || booking.artist,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Booking Request Cancelled',
        message: `${user.name} has cancelled booking #${booking.bookingNumber} before payment.`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      })
    } catch (notifErr) {
      logger.warn('[Booking Notification] Failed to notify artist of customer cancellation:', notifErr)
    }

    return {
      message: 'Booking cancelled successfully. No payment was charged.',
      booking,
    }
  }

  const appointmentDateTime = bookingStart(booking)
  const hoursUntilAppointment = appointmentDateTime.diff(moment(), 'hours', true)

  // Release promo code if applied and deposit was captured
  if (isInitialPaid) {
    await releaseBookingPromo(booking, true)
  }

  // Void customer Stripe invoice or issue Credit Note if already finalized/paid
  await voidOrCreditNoteInvoice(booking.stripeInvoiceId, booking.bookingNumber)
  if (booking.artistStripeInvoiceId) {
    await voidOrCreditNoteInvoice(booking.artistStripeInvoiceId, booking.bookingNumber)
  }

  // Scenario A: Customer cancels > 24 hours prior (Point 1 & 2)
  if (hoursUntilAppointment > 24) {
    const depositPaid = isInitialPaid ? (booking.initialPayment.amount || 0) : 0
    const initialFee = isInitialPaid ? (booking.stripeInitialFee || 0) : 0

    const balancePaid = isBalancePaid ? (booking.balancePayment.amount || 0) : 0
    const balanceFee = isBalancePaid ? (booking.stripeBalanceFee || 0) : 0

    const totalPaid = round2(depositPaid + balancePaid)
    const totalFee = round2(initialFee + balanceFee)
    const refundCreditAmount = round2(Math.max(0, totalPaid - totalFee))

    // Issue Platform Credit to wallet (Valid for 12 months) after reducing Stripe processing fee
    if (refundCreditAmount > 0) {
      const alreadyCredited = await WalletLedger.findOne({
        booking: booking._id,
        source: WALLET_SOURCE.CANCELLATION_CREDIT,
      })
      if (!alreadyCredited) {
        const description = isBalancePaid
          ? `Booking #${booking.bookingNumber} cancellation credit (>24h policy, 100% payment $${totalPaid} minus Platform processing fee $${totalFee})`
          : `Booking #${booking.bookingNumber} cancellation credit (>24h policy, 20% deposit $${depositPaid} minus Platform processing fee $${initialFee})`

        await walletServices.creditUserWallet({
          userId: booking.customer._id,
          amount: refundCreditAmount,
          source: WALLET_SOURCE.CANCELLATION_CREDIT,
          bookingId: booking._id,
          bookingGroupId: booking.bookingGroupId,
          description,
        })
      }
    }

    // Restore original platform credit if applied
    if (booking.platformCreditApplied > 0) {
      const alreadyRestored = await WalletLedger.findOne({
        booking: booking._id,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        description: { $not: /payment failed/i },
      })
      if (!alreadyRestored) {
        await walletServices.creditUserWallet({
          userId: booking.customer._id,
          amount: booking.platformCreditApplied,
          source: WALLET_SOURCE.BOOKING_ROLLBACK,
          bookingId: booking._id,
          bookingGroupId: booking.bookingGroupId,
          description: `Booking #${booking.bookingNumber} cancellation (>24h) - platform credit restored`,
        })
      }
    }

    booking.status = BOOKING_STATUS.CANCELLED
    if (booking.rescheduleRequest && booking.rescheduleRequest.status === 'pending') {
      booking.rescheduleRequest.status = 'declined'
      booking.rescheduleRequest.respondedAt = new Date()
      booking.rescheduleRequest.declineReason = 'Cancelled: Booking was cancelled before payment'
    }
    booking.cancelledBy = user._id
    booking.cancelledByRole = isAdmin && !isCustomer ? 'admin' : 'customer'
    booking.cancellationReason = cancellationReason || 'Cancelled by client >24h'
    booking.cancelledAt = new Date()
    booking.platformCreditIssued = refundCreditAmount
    if (isInitialPaid) {
      booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    }
    if (isBalancePaid) {
      booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    }

    // Generate Custom Manual Credit Note PDF
    try {
      const creditNoteNumber = `CR-${booking.bookingNumber}`
      booking.creditNoteId = creditNoteNumber
      const creditNoteUrl = await generateAndUploadCreditNotePdf({
        creditNoteNumber,
        originalInvoiceNumber: `INV-${booking.bookingNumber}`,
        bookingNumber: booking.bookingNumber,
        date: moment().format('DD MMM YYYY'),
        customerName: (booking.customer as any)?.name || 'Valued Client',
        customerEmail: (booking.customer as any)?.email || null,
        reason: cancellationReason || 'Cancelled by client (>24 hours prior)',
        reversedItems: [
          {
            description: 'Core Service Booking (Cancelled)',
            amount: booking.servicePrice || 0,
            gstRate: '10%',
          },
          ...(booking.travelFee > 0
            ? [
                {
                  description: 'Mobile Travel Surcharge (Cancelled)',
                  amount: booking.travelFee,
                  gstRate: '10%',
                },
              ]
            : []),
        ],
        totalAdjustment: booking.totalBookingPrice,
        walletRefundAmount: refundCreditAmount + (booking.platformCreditApplied || 0),
        cardRefundAmount: 0,
        voidedAmount: isBalancePaid ? 0 : booking.balancePayment?.amount || 0,
      })
      booking.customCreditNotePdf = creditNoteUrl
      booking.creditNotePdfUrl = creditNoteUrl
    } catch (cnErr: any) {
      logger.warn(`[Custom Credit Note PDF] Generation failed: ${cnErr?.message}`)
    }

    await booking.save()
    await issueCancelledPayoutAdjustment(booking)

    let message = 'Booking cancelled successfully. No payment was charged.'
    if (isBalancePaid && totalPaid > 0) {
      message = `Booking cancelled successfully (more than 24 hours in advance). Your 100% payment ($${totalPaid}) minus Platform processing fee ($${totalFee}) has been credited to your wallet as $${refundCreditAmount} Platform Credit (valid 12 months).`
    } else if (isInitialPaid && depositPaid > 0) {
      message = `Booking cancelled successfully (more than 24 hours in advance). Your 20% deposit ($${depositPaid}) minus Platform processing fee ($${initialFee}) has been credited to your wallet as $${refundCreditAmount} Platform Credit (valid 12 months).`
    } else if (booking.platformCreditApplied > 0) {
      message = `Booking cancelled successfully (more than 24 hours in advance). Your applied Platform Credit ($${booking.platformCreditApplied}) has been restored to your wallet.`
    }

    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.CANCELLED,
      milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
      title: 'Booking Cancelled',
      description: message,
      performedBy: user._id,
      performedByRole: booking.cancelledByRole,
      note: booking.cancellationReason,
    })

    try {
      await Promise.all([
        notificationServices.sendNotification({
          recipient: (booking.artist as any)._id || booking.artist,
          sender: user._id,
          senderName: user.name,
          senderPicture: user.profileImage,
          title: 'Booking Cancelled by Client',
          message: `${user.name} has cancelled booking #${booking.bookingNumber}.`,
          type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
        notificationServices.sendNotification({
          recipient: (booking.customer as any)._id || booking.customer,
          title: 'Booking Cancelled',
          message: `Your booking #${booking.bookingNumber} was cancelled. ${message}`,
          type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
      ])
    } catch (notifErr) {
      logger.warn('[Booking Notification] Failed to notify parties of customer cancellation:', notifErr)
    }

    emitBookingStatusUpdate(booking)

    return {
      message,
      booking,
    }
  }

  // Scenario B: Customer cancels within 24 hours (< 24h) (Point 3)
  let customerCreditAmount = 0
  let artistShareAmount = 0

  const lateSplit = calculateLateCancelSplit(booking)

  if (lateSplit.isFullyPaid) {
    // Platform keeps the original 20% deposit
    // Customer gets 50% of artist net payout (40% of total booking) as Platform Credit
    // Artist gets 50% of artist net payout (40% of total booking) transferred to their Stripe account
    customerCreditAmount = lateSplit.customerCredit
    artistShareAmount = lateSplit.artistShare

    if (customerCreditAmount > 0) {
      const alreadyCredited = await WalletLedger.findOne({
        booking: booking._id,
        source: WALLET_SOURCE.CANCELLATION_CREDIT,
      })
      if (!alreadyCredited) {
        await walletServices.creditUserWallet({
          userId: booking.customer._id,
          amount: customerCreditAmount,
          source: WALLET_SOURCE.CANCELLATION_CREDIT,
          bookingId: booking._id,
          bookingGroupId: booking.bookingGroupId,
          description: `Booking #${booking.bookingNumber} late cancellation credit (50% of professional net payout)`,
        })
      }
    }

    let isTransferSuccessful = false
    let stripeTransferId: string | undefined
    let transferFailureReason: string | undefined
    const artistAccount = await Account.findOne({ user: booking.artist._id })
    if (artistAccount?.account && artistShareAmount > 0) {
      try {
        const transfer = await transferArtistPayout({
          txnId: `TXN-${booking.bookingNumber}-LATE-CANCEL`,
          bookingId: booking._id.toString(),
          amount: artistShareAmount,
          destination: artistAccount.account,
        })
        isTransferSuccessful = true
        stripeTransferId = transfer.id
      } catch (err: any) {
        if (err?.message?.includes('service agreement') && configs.nodeEnv !== 'production') {
          isTransferSuccessful = true
          logger.warn(
            `[Late Cancel Payout Sandbox Bypass] Cross-border US->AU transfer skipped in ${configs.nodeEnv} mode (${err.message}). Marked as transferred for testing.`
          )
        } else {
          transferFailureReason = err?.message || 'Professional payout transfer pending available balance'
          logger.warn(
            `[Late Cancel Payout Queued] Transfer pending for booking ${booking.bookingNumber}: ${transferFailureReason}`
          )
        }
      }
    } else if (artistShareAmount > 0) {
      transferFailureReason = 'Professional Stripe Connected Account not found'
    }

    const lateCancelTxnId = `TXN-${booking.bookingNumber}-LATE-CANCEL`
    await PaymentTransaction.findOneAndUpdate(
      { transactionId: lateCancelTxnId },
      {
        $set: {
          status: isTransferSuccessful ? PAYMENT_STATUS.SUCCEEDED : PAYMENT_STATUS.PENDING,
          ...(stripeTransferId ? { stripeTransferId } : {}),
          failureReason: isTransferSuccessful ? null : transferFailureReason,
          amount: artistShareAmount,
          artistNetShare: artistShareAmount,
        },
        $setOnInsert: {
          transactionId: lateCancelTxnId,
          booking: booking._id,
          bookingGroupId: `GRP-${booking.bookingNumber}`,
          user: booking.customer._id,
          artist: booking.artist._id,
          type: PAYMENT_TRANSACTION_TYPE.CANCELLATION_FEE,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          currency: 'AUD',
          platformCreditUsed: 0,
          marketplaceFee: booking.platformCommissionAmount || 0,
          marketplaceFeeGst: booking.platformCommissionGst || 0,
          stripeFeeBorne: booking.stripeBalanceFee || 0,
        },
      },
      { upsert: true, new: true }
    )

    booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
    booking.depositForfeited = true
    booking.cancellationFeeCharged = round2(
      (booking.initialPayment?.amount || 0) + artistShareAmount
    )
  } else if (isInitialPaid) {
    booking.depositForfeited = true
    booking.cancellationFeeCharged = booking.initialPayment?.amount || 0
  } else {
    booking.depositForfeited = false
    booking.cancellationFeeCharged = 0
  }

  // Deposit-only bookings get their wallet credit back. When fully paid, the split above
  // already covers the credit, so restoring it too would return more than was paid.
  if (!lateSplit.isFullyPaid && booking.platformCreditApplied > 0) {
    const alreadyRestored = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      description: { $not: /payment failed/i },
    })
    if (!alreadyRestored) {
      await walletServices.creditUserWallet({
        userId: booking.customer._id,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Booking #${booking.bookingNumber} late cancellation - platform credit restored`,
      })
    }
  }

  booking.status = BOOKING_STATUS.CANCELLED
  closePendingReschedule(booking)
  booking.cancelledBy = user._id
  booking.cancelledByRole = isAdmin && !isCustomer ? 'admin' : 'customer'
  booking.cancellationReason = cancellationReason || 'Late cancellation by client (<24h)'
  booking.cancelledAt = new Date()
  booking.platformCreditIssued = customerCreditAmount
  await booking.save()
  await issueCancelledPayoutAdjustment(booking)

  // Generate and save Credit Note PDF for late cancellation
  try {
    const cnUrl = await generateAndSaveCreditNotePdf(
      booking._id.toString(),
      booking.cancellationReason
    )
    if (cnUrl) {
      booking.customCreditNotePdf = cnUrl
      booking.creditNotePdfUrl = cnUrl
    }
  } catch (cnErr: any) {
    logger.warn(`[Custom Credit Note PDF] Generation failed for late cancellation: ${cnErr?.message}`)
  }

  const lateMessage = lateSplit.isFullyPaid
    ? `Booking cancelled under Late Cancellation policy (within 24 hours of appointment). Platform retained the 20% deposit. You received $${customerCreditAmount} Platform Credit (50% of professional net payout).`
    : isInitialPaid
      ? 'Booking cancelled under Late Cancellation policy (within 24 hours of appointment). The 20% deposit is non-refundable and forfeited.'
      : 'Booking cancelled successfully. No payment was charged.'

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.CANCELLED,
    milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
    title: 'Booking Cancelled',
    description: lateMessage,
    performedBy: user._id,
    performedByRole: booking.cancelledByRole,
    note: booking.cancellationReason,
  })

  try {
    await Promise.all([
      notificationServices.sendNotification({
        recipient: (booking.artist as any)._id || booking.artist,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Booking Cancelled by Client',
        message: `${user.name} has cancelled booking #${booking.bookingNumber} within 24 hours of appointment.${lateSplit.isFullyPaid ? ` You received 50% compensation payout ($${artistShareAmount} AUD).` : ''}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notificationServices.sendNotification({
        recipient: (booking.customer as any)._id || booking.customer,
        title: 'Booking Cancelled (Late Cancellation)',
        message: `Your booking #${booking.bookingNumber} was cancelled under the late cancellation policy (within 24 hours of appointment). ${lateMessage}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of late cancellation:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return {
    message: lateMessage,
    booking,
  }
}

/**
 * The RCTI showed the full payout. After a cancellation the professional's document becomes an
 * adjustment note down to what they actually get. Money movement is not touched.
 */
const issueCancelledPayoutAdjustment = async (booking: any) => {
  if (!booking.artistCustomPdf && !booking.artistStripeInvoiceId) return
  const original = booking.artistNetPayout || 0
  const payable = cancelledArtistPayout(booking)
  const reduction = round2(original - payable)
  if (reduction <= 0) return

  try {
    const url = await generateAndUploadCreditNotePdf({
      title: 'PROFESSIONAL ADJUSTMENT NOTE',
      tableTitle: 'PAYOUT REDUCED (BOOKING CANCELLED)',
      totalLabel: 'Total reduction:',
      recipientLabel: 'ISSUED TO (PROFESSIONAL):',
      fileName: `artist-adjustment-${booking.bookingNumber}.pdf`,
      creditNoteNumber: `ADJ-${booking.bookingNumber}`,
      originalInvoiceNumber: `RCTI-${booking.bookingNumber}`,
      bookingNumber: booking.bookingNumber,
      date: moment().tz('Australia/Sydney').format('DD MMM YYYY'),
      customerName: booking.artist?.name || 'Professional',
      customerEmail: booking.artist?.email || null,
      reason: booking.cancellationReason || 'Booking cancelled',
      reversedItems: [
        {
          description: `Net payout on RCTI $${original.toFixed(2)}, now payable to you $${payable.toFixed(2)}`,
          amount: reduction,
        },
      ],
      totalAdjustment: reduction,
      walletRefundAmount: 0,
      cardRefundAmount: 0,
      voidedAmount: 0,
    })
    await Booking.updateOne({ _id: booking._id }, { $set: { artistCustomPdf: url } })
    booking.artistCustomPdf = url
  } catch (err: any) {
    logger.warn(`[Cancellation] Professional adjustment note failed: ${err?.message}`)
  }
}

/**
 * Artist specific cancellation service
 */
const artistCancelUnlocked = async (
  user: IUser,
  bookingId: string,
  cancellationReason?: string
) => {
  if (!cancellationReason || !cancellationReason.trim()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Cancellation reason is required to cancel a booking')
  }
  const booking = await Booking.findById(bookingId).populate('artist customer')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }
  await assertNoPaymentInProgress(booking)

  const isArtist = booking.artist._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the assigned professional can cancel this booking')
  }
  if (booking.source === 'quote' && !isArtist) {
    throw new AppError(httpStatus.FORBIDDEN, 'Admin cannot cancel quote bookings')
  }

  if (
    booking.status === BOOKING_STATUS.CANCELLED ||
    booking.status === BOOKING_STATUS.COMPLETED ||
    booking.status === BOOKING_STATUS.DECLINED ||
    booking.status === BOOKING_STATUS.NO_SHOW
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot cancel booking that is already '${booking.status}'`
    )
  }
  assertNotUnderWayOrDisputed(booking.status)
  if (!isAdmin && bookingStart(booking).isSameOrBefore(moment())) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This appointment has already started. It can no longer be cancelled; please contact support.'
    )
  }

  const isInitialPaid = booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED
  const isBalancePaid =
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (booking.balancePayment.amount || 0) > 0

  if (booking.source === 'quote' && isInitialPaid) {
    return cancelQuoteBooking(user, bookingId, 'artist', cancellationReason.trim())
  }

  // Pre-payment cancellation: Professional cancels before payment/confirmation -> no charge, no refund
  if (!isInitialPaid) {
    closeUnacceptedQuote(booking, cancellationReason.trim())
    // Z-10: free the promo code for the customer (usageCount only rises on deposit capture)
    await releaseBookingPromo(booking, false)
    booking.status = BOOKING_STATUS.CANCELLED
    if (booking.rescheduleRequest && booking.rescheduleRequest.status === 'pending') {
      booking.rescheduleRequest.status = 'declined'
      booking.rescheduleRequest.respondedAt = new Date()
      booking.rescheduleRequest.declineReason = 'Cancelled: Booking was cancelled before payment'
    }
    booking.cancelledBy = user._id
    booking.cancelledByRole = isAdmin && !isArtist ? 'admin' : 'artist'
    booking.cancellationReason = cancellationReason || 'Cancelled by professional before payment/confirmation'
    booking.cancelledAt = new Date()
    booking.cancellationFeeCharged = 0
    booking.depositForfeited = false
    booking.platformCreditIssued = 0

    if (booking.platformCreditApplied > 0) {
      await walletServices.creditUserWallet({
        userId: booking.customer._id,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Booking #${booking.bookingNumber} cancelled by professional before payment - platform credit restored`,
      })
    }

    await booking.save()

    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.CANCELLED,
      milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
      title: 'Booking Cancelled',
      description: 'Professional cancelled the booking before payment',
      performedBy: user._id,
      performedByRole: booking.cancelledByRole,
      note: booking.cancellationReason,
    })

    // Notify customer
    try {
      await notificationServices.sendNotification({
        recipient: booking.customer._id || booking.customer,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Booking Cancelled by Professional',
        message: `${user.name} has cancelled booking #${booking.bookingNumber} before payment.`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      })
    } catch (notifErr) {
      logger.warn('[Booking Notification] Failed to notify customer of professional cancellation:', notifErr)
    }

    return {
      message: 'Booking cancelled successfully. No payment was charged.',
      booking,
    }
  }

  const appointmentDateTime = bookingStart(booking)
  const hoursUntilAppointment = appointmentDateTime.diff(moment(), 'hours', true)

  // Release promo code if applied and deposit was captured
  if (isInitialPaid) {
    await releaseBookingPromo(booking, true)
  }

  // Void Stripe invoices if exist
  await voidOrCreditNoteInvoice(booking.stripeInvoiceId, booking.bookingNumber)
  await voidOrCreditNoteInvoice(booking.artistStripeInvoiceId, booking.bookingNumber)

  // Scenario C: Artist cancels - Issue Platform Credit to customer minus transaction fee
  const depositPaid = isInitialPaid ? (booking.initialPayment.amount || 0) : 0
  const balancePaid = isBalancePaid ? (booking.balancePayment.amount || 0) : 0
  const totalPaid = round2(depositPaid + balancePaid)

  // Deduct processing transaction fee incurred on payment
  const totalTransactionFee = round2(
    (isInitialPaid ? (booking.stripeInitialFee || 0) : 0) +
      (isBalancePaid ? (booking.stripeBalanceFee || 0) : 0)
  )
  const refundCreditAmount = round2(Math.max(0, totalPaid - totalTransactionFee))

  if (refundCreditAmount > 0) {
    const alreadyCredited = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.CANCELLATION_CREDIT,
    })
    if (!alreadyCredited) {
      await walletServices.creditUserWallet({
        userId: booking.customer._id,
        amount: refundCreditAmount,
        source: WALLET_SOURCE.CANCELLATION_CREDIT,
        bookingId: booking._id,
        bookingGroupId: booking.bookingGroupId,
        description: `Professional cancelled booking #${booking.bookingNumber} - Platform credit issued ($${totalPaid} minus $${totalTransactionFee} Platform processing fee, valid 12 months)`,
      })
    }
  }

  // Restore platform credit if customer originally used credit
  if (booking.platformCreditApplied > 0) {
    const alreadyRestored = await WalletLedger.findOne({
      booking: booking._id,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      description: { $not: /payment failed/i },
    })
    if (!alreadyRestored) {
      await walletServices.creditUserWallet({
        userId: booking.customer._id,
        amount: booking.platformCreditApplied,
        source: WALLET_SOURCE.BOOKING_ROLLBACK,
        bookingId: booking._id,
        description: `Professional cancelled booking #${booking.bookingNumber} - credit restored`,
      })
    }
  }

  // Artist Penalty Calculation & Flagging (Point 9, 10, 11)
  const artistUserId = booking.artist._id
  const artistProfile = await ArtistProfile.findOne({ user: artistUserId })
  let penaltyIncurred = 0
  let isSuspended = false

  if (artistProfile) {
    artistProfile.cancelBookingCount = (artistProfile.cancelBookingCount || 0) + 1

    const platformSettings = await PlatformSettings.getSettings()
    const penaltyCalc = calculateArtistCancellationPenalty(
      booking.totalBookingPrice || booking.grossAmount || 0,
      hoursUntilAppointment,
      platformSettings
    )

    if (penaltyCalc.penaltyAmount > 0) {
      artistProfile.isPenaltyRequired = true
      penaltyIncurred = penaltyCalc.penaltyAmount

      await Penalty.create({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        customer: booking.customer._id,
        artist: booking.artist._id,
        bookingAmount: booking.totalBookingPrice || booking.grossAmount || 0,
        budgetTier: penaltyCalc.budgetTier,
        timeframeTier: penaltyCalc.timeframeTier,
        penaltyAmount: penaltyCalc.penaltyAmount,
        currency: 'AUD',
        reason: cancellationReason || 'Professional cancelled appointment',
        isPenaltyRequired: true,
        status: PENALTY_STATUS.PENDING,
        deductedFromWallet: false,
      })

      // Point 11: If cancelled within 48 hours (< 48h / last moment), hard block suspend the artist account!
      if (hoursUntilAppointment <= 48) {
        isSuspended = true
        await User.findByIdAndUpdate(artistUserId, { status: AuthStatus.SUSPENDED })
        logger.warn(
          `[Artist Suspended] Artist ${artistUserId} account SUSPENDED due to last-minute cancellation (<48h) for booking ${booking.bookingNumber}.`
        )
      } else {
        logger.warn(
          `[Artist Penalty] Artist ${artistUserId} incurred $${penaltyCalc.penaltyAmount} AUD penalty (${penaltyCalc.budgetTier} tier, ${penaltyCalc.timeframeTier}) for cancelling booking ${booking.bookingNumber}. Profile hidden from discovery.`
        )
      }
    }

    await artistProfile.save()
  }

  booking.status = BOOKING_STATUS.CANCELLED
  closePendingReschedule(booking)
  booking.cancelledBy = user._id
  booking.cancelledByRole = isAdmin && !isArtist ? 'admin' : 'artist'
  booking.cancellationReason = cancellationReason || 'Professional cancelled appointment'
  booking.cancelledAt = new Date()
  if (isInitialPaid) {
    booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }
  if (isBalancePaid) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }
  booking.platformCreditIssued = refundCreditAmount
  await booking.save()
  await issueCancelledPayoutAdjustment(booking)

  // Auto-block the appointment date for the artist so the day's slots become unavailable
  if (booking.cancelledByRole === 'artist') {
    const artistUserIdForBlock = (booking.artist as any)?._id || booking.artist
    const appointmentDateStr = bookingStart(booking)
      .tz(await getArtistTimezone(artistUserIdForBlock))
      .format('YYYY-MM-DD')
    await ArtistBlockedDate.findOneAndUpdate(
      { user: artistUserIdForBlock, date: appointmentDateStr },
      {
        $setOnInsert: {
          user: artistUserIdForBlock,
          date: appointmentDateStr,
          reason: BLOCKED_DATE_TYPES.OTHER,
          note: `Auto-blocked after cancelling confirmed booking #${booking.bookingNumber}`,
        },
      },
      { upsert: true, new: true }
    )
  }

  // Generate and save Credit Note PDF for professional cancellation
  try {
    const cnUrl = await generateAndSaveCreditNotePdf(
      booking._id.toString(),
      booking.cancellationReason
    )
    if (cnUrl) {
      booking.customCreditNotePdf = cnUrl
      booking.creditNotePdfUrl = cnUrl
    }
  } catch (cnErr: any) {
    logger.warn(`[Custom Credit Note PDF] Generation failed for professional cancellation: ${cnErr?.message}`)
  }

  // Find nearby alternative artists for customer (Point 8)
  const nearbyAlternativeArtists = await ArtistServices.find({
    isActive: true,
    artist: { $ne: booking.artist._id },
  })
    .limit(6)
    .populate('artist', 'name profileImage')
    .populate('category', 'name')
    .lean()

  const refundSummary =
    totalPaid > 0
      ? `Client received $${refundCreditAmount} Platform Credit ($${totalPaid} minus $${totalTransactionFee} Platform processing fee).`
      : 'No payment had been charged to the client.'

  let timeframeLabel = '14 or more days in advance'
  if (hoursUntilAppointment <= 48) {
    timeframeLabel = 'within 48 hours of appointment'
  } else if (hoursUntilAppointment < 14 * 24) {
    timeframeLabel = 'between 48 hours and 13 days of appointment'
  }

  const artistCancelMessage = isSuspended
    ? `Booking cancelled successfully. Your account has been SUSPENDED due to last-moment cancellation (${timeframeLabel}). A penalty of $${penaltyIncurred} AUD must be paid to reactivate your account.`
    : penaltyIncurred > 0
      ? `Booking cancelled successfully. A penalty of $${penaltyIncurred} AUD was issued for cancellation ${timeframeLabel}, and your profile is hidden from client search until paid.`
      : `Booking cancelled successfully (${timeframeLabel} - zero penalty).`

  const professionalName =
    (user as any)?.name ||
    (typeof booking.artist === 'object' ? (booking.artist as any)?.name : null) ||
    'Professional'

  const customerCancelMessage =
    totalPaid > 0
      ? `${professionalName} cancelled this booking. You received $${refundCreditAmount} Platform Credit (Total paid $${totalPaid} - Platform processing fee $${totalTransactionFee}).`
      : `${professionalName} cancelled this booking. No payment was charged.`

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.CANCELLED,
    milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
    title: 'Booking Cancelled by Professional',
    description: artistCancelMessage,
    customerTitle: 'Booking Cancelled by Professional',
    customerDescription: customerCancelMessage,
    artistTitle: 'You Cancelled Booking',
    artistDescription: artistCancelMessage,
    performedBy: user._id,
    performedByRole: booking.cancelledByRole,
    note: booking.cancellationReason,
    metadata: {
      totalPaid,
      totalTransactionFee,
      refundCreditAmount,
    },
  })

  try {
    await Promise.all([
      notificationServices.sendNotification({
        recipient: (booking.customer as any)._id || booking.customer,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Booking Cancelled by Professional',
        message: `${user.name} has cancelled booking #${booking.bookingNumber}.${refundCreditAmount > 0 ? ` You received $${refundCreditAmount} Platform Credit (Total paid $${totalPaid} - Platform processing fee $${totalTransactionFee}).` : ' No payment was charged.'}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notificationServices.sendNotification({
        recipient: (booking.artist as any)._id || booking.artist,
        title: penaltyIncurred > 0 ? 'Booking Cancelled (Penalty Incurred)' : 'Booking Cancelled',
        message: `Booking #${booking.bookingNumber} was cancelled. ${artistCancelMessage}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of professional cancellation:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return {
    message: artistCancelMessage,
    booking,
    nearbyAlternativeArtists,
  }
}

/**
 * Cancel Booking adhering to the 24h refund / forfeiture policy
 * Routes to customerCancelBooking or artistCancelBooking based on role, or executes admin cancellation.
 */
const customerCancelBooking = (user: IUser, bookingId: string, cancellationReason?: string) =>
  withBookingLock(bookingId, () => customerCancelUnlocked(user, bookingId, cancellationReason))

const artistCancelBooking = (user: IUser, bookingId: string, cancellationReason?: string) =>
  withBookingLock(bookingId, () => artistCancelUnlocked(user, bookingId, cancellationReason))

const cancelBooking = (user: IUser, bookingId: string, cancellationReason?: string) =>
  withBookingLock(bookingId, () => cancelUnlocked(user, bookingId, cancellationReason))

const cancelUnlocked = async (user: IUser, bookingId: string, cancellationReason?: string) => {
  if (!cancellationReason || !cancellationReason.trim()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Cancellation reason is required to cancel a booking')
  }
  const booking = await Booking.findById(bookingId).populate('artist customer')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }
  await assertNoPaymentInProgress(booking)

  const isCustomer = booking.customer._id.toString() === user._id.toString()
  const isArtist = booking.artist._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isCustomer && !isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not authorized to cancel this booking')
  }

  if (
    booking.status === BOOKING_STATUS.CANCELLED ||
    booking.status === BOOKING_STATUS.COMPLETED ||
    booking.status === BOOKING_STATUS.DECLINED ||
    booking.status === BOOKING_STATUS.NO_SHOW
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot cancel booking that is already '${booking.status}'`
    )
  }

  if (isCustomer) {
    return customerCancelUnlocked(user, bookingId, cancellationReason)
  }

  if (isArtist) {
    return artistCancelUnlocked(user, bookingId, cancellationReason)
  }

  // Admin cancellation
  if (booking.source === 'quote') {
    throw new AppError(httpStatus.FORBIDDEN, 'Admin cannot cancel quote bookings')
  }
  // An unpaid request holds a use of the code too; only a captured deposit was counted
  await releaseBookingPromo(
    booking,
    booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED
  )
  await voidOrCreditNoteInvoice(booking.stripeInvoiceId, booking.bookingNumber)
  if (booking.artistStripeInvoiceId) {
    await voidOrCreditNoteInvoice(booking.artistStripeInvoiceId, booking.bookingNumber)
  }

  // Calculate customer payments to refund / credit
  const isInitialPaid = booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED
  const isBalancePaid = booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED
  const depositPaid = isInitialPaid ? (booking.initialPayment.amount || 0) : 0
  const balancePaid = isBalancePaid ? (booking.balancePayment.amount || 0) : 0
  const totalPaid = round2(depositPaid + balancePaid)

  let customerCreditAmount = 0
  if (totalPaid > 0) {
    customerCreditAmount = totalPaid
    await walletServices.creditUserWallet({
      userId: (booking.customer as any)._id || booking.customer,
      amount: customerCreditAmount,
      source: WALLET_SOURCE.CANCELLATION_CREDIT,
      bookingId: booking._id,
      bookingGroupId: booking.bookingGroupId,
      description: `Admin cancelled booking #${booking.bookingNumber} - Platform credit issued ($${customerCreditAmount} AUD)`,
    })
  }

  // Restore platform credit if customer originally used credit
  if (booking.platformCreditApplied > 0) {
    await walletServices.creditUserWallet({
      userId: (booking.customer as any)._id || booking.customer,
      amount: booking.platformCreditApplied,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      bookingId: booking._id,
      bookingGroupId: booking.bookingGroupId,
      description: `Admin cancelled booking #${booking.bookingNumber} - platform credit restored`,
    })
  }

  if (isInitialPaid) {
    booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }
  if (isBalancePaid) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }

  booking.status = BOOKING_STATUS.CANCELLED
  closePendingReschedule(booking)
  booking.cancelledBy = user._id
  booking.cancelledByRole = 'admin'
  booking.cancellationReason = cancellationReason || 'Cancelled by admin'
  booking.cancelledAt = new Date()
  booking.platformCreditIssued = customerCreditAmount
  await booking.save()
  await issueCancelledPayoutAdjustment(booking)

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.CANCELLED,
    milestone: BOOKING_TIMELINE_MILESTONE.CANCELLED,
    title: 'Booking Cancelled by Admin',
    description: booking.cancellationReason,
    performedBy: user._id,
    performedByRole: 'admin',
    note: booking.cancellationReason,
  })

  try {
    await Promise.all([
      notificationServices.sendNotification({
        recipient: (booking.customer as any)._id || booking.customer,
        sender: user._id,
        senderName: 'Admin',
        title: 'Booking Cancelled by Admin',
        message: `Your booking #${booking.bookingNumber} was cancelled by administrator.${booking.cancellationReason ? ` Reason: ${booking.cancellationReason}` : ''}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notificationServices.sendNotification({
        recipient: (booking.artist as any)._id || booking.artist,
        sender: user._id,
        senderName: 'Admin',
        title: 'Booking Cancelled by Admin',
        message: `Booking #${booking.bookingNumber} was cancelled by administrator.${booking.cancellationReason ? ` Reason: ${booking.cancellationReason}` : ''}`,
        type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of admin cancellation:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return { message: 'Booking cancelled by admin.', booking }
}

/**
 * Get user bookings list
 */
const getMyBookings = async (
  user: IUser,
  query: { page?: number; limit?: number; status?: string; tab?: string }
) => {
  const page = Number(query.page || 1)
  const limit = Number(query.limit || 10)
  const skip = (page - 1) * limit

  const filter: any = {}
  if (user.role === 'artist') {
    filter.artist = user._id
  } else {
    filter.customer = user._id
  }

  if (query.status && query.status.toLowerCase() !== 'all') {
    const st = query.status.toLowerCase()
    if (st === 'accepted') {
      filter.status = BOOKING_STATUS.ACCEPTED
    } else if (st === 'pending') {
      filter.status = { $in: [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.ACCEPTED] }
    } else if (st === 'requested' || st === 'new_requests') {
      filter.status = BOOKING_STATUS.REQUESTED
    } else if (st === 'confirmed') {
      filter.status = { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED] }
    } else if (st === 'in_progress' || st === 'in progress') {
      filter.status = BOOKING_STATUS.IN_PROGRESS
    } else if (st === 'completed') {
      filter.status = BOOKING_STATUS.COMPLETED
    } else if (st === 'cancelled' || st === 'canceled') {
      filter.status = { $in: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED, BOOKING_STATUS.NO_SHOW] }
    } else {
      filter.status = query.status
    }
  } else if (query.tab) {
    const todayStart = moment().startOf('day').toDate()
    switch (query.tab) {
      case 'accepted':
        filter.status = BOOKING_STATUS.ACCEPTED
        break
      case 'upcoming':
        filter.bookingDate = { $gte: todayStart }
        filter.status = {
          $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED],
        }
        break
      case 'pending':
        filter.status = {
          $in: [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.ACCEPTED],
        }
        break
      case 'new_requests':
        filter.status = BOOKING_STATUS.REQUESTED
        break
      case 'completed':
        filter.status = BOOKING_STATUS.COMPLETED
        break
      case 'cancelled':
        filter.status = {
          $in: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED, BOOKING_STATUS.NO_SHOW],
        }
        break
      default:
        break
    }
  }

  const isAscendingSort =
    query.tab === 'upcoming' ||
    query.tab === 'new_requests' ||
    query.tab === 'accepted' ||
    query.status?.toLowerCase() === 'accepted' ||
    query.status?.toLowerCase() === 'requested'

  const sortOrder: any = isAscendingSort
    ? { bookingDate: 1, startTime: 1 }
    : { bookingDate: -1, startTime: -1 }

  const [bookings, total, platformSettings] = await Promise.all([
    Booking.find(filter)
      .sort(sortOrder)
      .skip(skip)
      .limit(limit)
      .populate('service', 'name durationMinutes price')
      .populate('services', 'name durationMinutes price')
      .populate('artist', 'name profileImage profilePicture')
      .populate('customer', 'name profileImage profilePicture phone')
      .lean(),
    Booking.countDocuments(filter),
    PlatformSettings.getSettings(),
  ])

  const bookingIds = bookings.map((b: any) => b._id)
  const bookingReviews =
    bookingIds.length > 0
      ? await Review.find({ booking: { $in: bookingIds }, isActive: true })
          .select('_id booking rating comment tags images beforeImage afterImage createdAt')
          .lean()
      : []

  const reviewByBookingId = new Map(bookingReviews.map((r: any) => [String(r.booking), r]))

  const enrichedBookings = bookings.map((b: any) => {
    const pdfInfo = resolveFinalDisplayedPdfUrl(b, user.role, user._id)
    const cancellationNotices = resolveCancellationNoticeTexts(b, platformSettings)
    return {
      ...b,
      ...getBookingTimes(b),
      ...(user.role === 'artist' ? {} : { lateCancellationCredit: lateCancellationCredit(b) }),
      finalDisplayedPdfUrl: pdfInfo.finalDisplayedPdfUrl,
      finalDisplayedPdfType: pdfInfo.pdfType,
      finalDisplayedPdfLabel: pdfInfo.label,
      displayTextForCustomerBeforeCancelling:
        cancellationNotices.displayTextForCustomerBeforeCancelling,
      displayTextForProfessionalBeforeCancelling:
        cancellationNotices.displayTextForProfessionalBeforeCancelling,
      review: reviewByBookingId.get(String(b._id)) || null,
    }
  })

  return {
    bookings: enrichedBookings,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

/**
 * Get single booking detailed invoice & appointment view
 */
const getBookingById = async (user: IUser, bookingId: string) => {
  const booking = await Booking.findById(bookingId)
    .populate('service')
    .populate('services')
    .populate('artist', 'name email profileImage profilePicture phone')
    .populate('customer', 'name email profileImage profilePicture phone')
    .populate('address')
    .populate('promoCode', 'promotionName promoCode discountType discountValue')

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isCustomer = booking.customer._id.toString() === user._id.toString()
  const isArtist = booking.artist._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isCustomer && !isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to this booking')
  }

  if (
    booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (!booking.stripeInvoiceId || !booking.stripeInvoiceUrl || !booking.stripeInvoicePdf)
  ) {
    await issueCustomerStripeInvoice(booking)
  }

  // Ensure Customer Custom PDF exists
  if (!booking.customPdf) {
    try {
      const generated = await generateAndSaveBookingCustomPdf(booking._id.toString())
      if (generated) {
        booking.customPdf = generated
      }
    } catch {
      // safe fallback
    }
  }

  if (
    booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (!booking.artistStripeInvoiceId ||
      !booking.artistStripeInvoiceUrl ||
      !booking.artistStripeInvoicePdf)
  ) {
    await issueArtistRctiStripeInvoice(booking)
  }

  // Ensure Customer Balance Receipt PDF exists if balance is captured
  if (booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED && !booking.customReceiptPdf) {
    try {
      const generatedReceipt = await generateAndSaveBalanceReceiptPdf(booking._id.toString())
      if (generatedReceipt) {
        booking.customReceiptPdf = generatedReceipt
      }
    } catch {
      // safe fallback
    }
  }

  // Ensure Credit Note PDF exists if booking is cancelled/declined
  const isCancelled =
    booking.status === BOOKING_STATUS.CANCELLED ||
    booking.status === BOOKING_STATUS.DECLINED ||
    booking.status === BOOKING_STATUS.NO_SHOW

  if (isCancelled && !booking.customCreditNotePdf) {
    try {
      const generatedCreditNote = await generateAndSaveCreditNotePdf(booking._id.toString())
      if (generatedCreditNote) {
        booking.customCreditNotePdf = generatedCreditNote
      }
    } catch {
      // safe fallback
    }
  }

  const [artistReviews, bookingReview] = await Promise.all([
    Review.find({ artist: booking.artist._id, isActive: true }).select('rating').lean(),
    // Reports and moderation flags are for admins only
    Review.findOne({ booking: booking._id, isActive: true })
      .select(isAdmin ? '' : '-reports -reportsCount -isFakeFlagged -adminWarningCount')
      .lean(),
  ])

  const reviewsCount = artistReviews.length
  const artistRating = reviewsCount
    ? Number(
        (artistReviews.reduce((acc, r) => acc + (r.rating || 0), 0) / reviewsCount).toFixed(1)
      )
    : 0

  const bookingObj = booking.toObject() as Record<string, any>
  if (bookingObj.artist && typeof bookingObj.artist === 'object') {
    bookingObj.artist.rating = artistRating
    bookingObj.artist.reviewsCount = reviewsCount
  }
  bookingObj.review = bookingReview || null
  if (isCustomer || isAdmin) bookingObj.lateCancellationCredit = lateCancellationCredit(booking)
  bookingObj.timeline = await getBookingTimelineFromHistory(booking, user)

  const pdfInfo = resolveFinalDisplayedPdfUrl(bookingObj, user.role, user._id)
  bookingObj.finalDisplayedPdfUrl = pdfInfo.finalDisplayedPdfUrl
  bookingObj.finalDisplayedPdfType = pdfInfo.pdfType
  bookingObj.finalDisplayedPdfLabel = pdfInfo.label

  // Dynamic cancellation policy notices based on role, status, tier, and timeframe
  const platformSettings = await PlatformSettings.getSettings()
  const cancellationNotices = resolveCancellationNoticeTexts(bookingObj, platformSettings)
  bookingObj.displayTextForCustomerBeforeCancelling =
    cancellationNotices.displayTextForCustomerBeforeCancelling
  bookingObj.displayTextForProfessionalBeforeCancelling =
    cancellationNotices.displayTextForProfessionalBeforeCancelling

  return bookingObj
}

/**
 * Pay remaining 80% balance (manual customer settlement or retry during 1-hour rectification)
 */
const payBalance = (user: IUser, bookingId: string, paymentMethodId?: string) =>
  withBookingLock(bookingId, () => payBalanceUnlocked(user, bookingId, paymentMethodId))

const payBalanceUnlocked = async (user: IUser, bookingId: string, paymentMethodId?: string) => {
  const booking = await Booking.findOne({
    _id: bookingId,
    customer: user._id,
  })

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  if (booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Remaining balance is already paid')
  }

  if (
    booking.source === 'quote' &&
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.PROCESSING
  ) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The balance payment is already being processed')
  }

  if (booking.initialPayment.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Initial deposit must be paid and captured before paying the remaining balance'
    )
  }

  const validBalancePayStatuses = [
    BOOKING_STATUS.CONFIRMED,
    BOOKING_STATUS.RESCHEDULED,
    BOOKING_STATUS.COMPLETED,
  ]
  if (!validBalancePayStatuses.includes(booking.status as any)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot pay balance for booking with status '${booking.status}'`
    )
  }

  let effectivePaymentMethodId: string | undefined
  if (paymentMethodId) {
    const existingCard = await PaymentMethod.findOne(
      mongoose.isValidObjectId(paymentMethodId)
        ? { _id: paymentMethodId }
        : { stripePaymentMethodId: paymentMethodId }
    )
    if (!existingCard) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Payment method is not listed in the database. Please provide a valid saved payment method.'
      )
    }
    if (existingCard.user.toString() !== user._id.toString()) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Selected payment method is not listed under your account.'
      )
    }
    effectivePaymentMethodId = existingCard.stripePaymentMethodId
    booking.stripePaymentMethodId = effectivePaymentMethodId
  } else if (booking.stripePaymentMethodId) {
    const bookedCard = await PaymentMethod.findOne({
      stripePaymentMethodId: booking.stripePaymentMethodId,
      user: user._id,
    })
    if (bookedCard) {
      effectivePaymentMethodId = bookedCard.stripePaymentMethodId
    }
  }

  if (!effectivePaymentMethodId) {
    const defaultCard = await PaymentMethod.findOne({ user: user._id, isDefault: true })
    if (defaultCard) {
      effectivePaymentMethodId = defaultCard.stripePaymentMethodId
      booking.stripePaymentMethodId = effectivePaymentMethodId
    } else {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'No payment method provided or saved on your account for balance payment'
      )
    }
  }

  // Claim the balance before charging, so a second tap or the auto charge cannot charge again.
  // A claim older than 10 minutes is left over from a crash.
  const statusBeforeAttempt =
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.PROCESSING
      ? PAYMENT_STAGE_STATUS.PENDING
      : booking.balancePayment.status
  const claimed = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      status: { $in: validBalancePayStatuses },
      $or: [
        {
          'balancePayment.status': {
            $in: [PAYMENT_STAGE_STATUS.PENDING, PAYMENT_STAGE_STATUS.FAILED],
          },
        },
        {
          'balancePayment.status': PAYMENT_STAGE_STATUS.PROCESSING,
          'balancePayment.paidAt': { $lte: moment().subtract(10, 'minutes').toDate() },
        },
      ],
    },
    {
      $set: {
        'balancePayment.status': PAYMENT_STAGE_STATUS.PROCESSING,
        'balancePayment.paidAt': new Date(),
      },
    },
    { new: true }
  )
  if (!claimed) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The balance payment is already being processed')
  }
  // Keeps the in-memory copy in step, so a later save writes whatever status and paidAt follow
  booking.balancePayment.status = PAYMENT_STAGE_STATUS.PROCESSING
  booking.balancePayment.paidAt = claimed.balancePayment?.paidAt

  const transferGroup = booking.bookingGroupId || `GRP-${booking.bookingNumber}`
  const balanceDueAt =
    booking.balancePayment.dueDate ||
    bookingStart(booking).subtract(24, 'hours').toDate()

  try {
    const piParams: Stripe.PaymentIntentCreateParams = {
      amount: Math.round(booking.balancePayment.amount * 100),
      currency: 'aud',
      payment_method: effectivePaymentMethodId,
      confirm: true,
      off_session: true,
      transfer_group: transferGroup,
      metadata: {
        bookingNumber: booking.bookingNumber,
        bookingGroupId: transferGroup,
        bookingId: (booking as any)._id.toString(),
        userId: user._id.toString(),
        artistId: booking.artist.toString(),
        type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
        stripeGstTaxRateId: booking.stripeGstTaxRateId || '',
      },
    }
    if (booking.stripeCustomerId) {
      piParams.customer = booking.stripeCustomerId
    }

    const paymentIntent = await chargeBalanceOnce(piParams)

    if (paymentIntent.status === 'succeeded') {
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
      booking.balancePayment.stripeReceiptUrl = stripeReceiptUrl
      await booking.save()
      // Only a rescheduled booking moves back to confirmed: never revive a cancelled one
      await Booking.updateOne(
        { _id: booking._id, status: BOOKING_STATUS.RESCHEDULED },
        { $set: { status: BOOKING_STATUS.CONFIRMED } }
      )

      // Mark customer master invoice paid in full in Stripe
      if (booking.stripeInvoiceId) {
        try {
          await stripe.invoices.pay(booking.stripeInvoiceId, { paid_out_of_band: true })
        } catch (e: any) {
          // safe fallback
        }
      }

      // Automatically issue official Recipient Created Tax Invoice (RCTI) for artist
      await issueArtistRctiStripeInvoice(booking)

      // Refresh customer invoice reflecting PAID IN FULL
      try {
        const updatedPdfUrl = await generateAndSaveBookingCustomPdf(booking._id.toString())
        if (updatedPdfUrl) {
          booking.customPdf = updatedPdfUrl
        }
      } catch (pdfErr) {
        logger.warn('[Custom PDF] Failed to refresh custom invoice PDF after balance payment:', pdfErr)
      }

      // Generate and save Customer 80% Balance Payment Receipt PDF
      try {
        const receiptPdfUrl = await generateAndSaveBalanceReceiptPdf(booking._id.toString())
        if (receiptPdfUrl) {
          booking.customReceiptPdf = receiptPdfUrl
        }
      } catch (receiptErr) {
        logger.warn('[Custom Receipt PDF] Failed to generate receipt after balance payment:', receiptErr)
      }

      try {
        await PaymentTransaction.findOneAndUpdate(
          {
            $or: [
              ...(paymentIntent.id ? [{ stripePaymentIntentId: paymentIntent.id }] : []),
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
      } catch (txnErr: any) {
        logger.warn(`[PaymentTransaction] Balance audit record upsert notice: ${txnErr?.message}`)
      }

      await recordBookingHistory({
        booking: (booking as any)._id,
        bookingNumber: booking.bookingNumber,
        status: booking.status,
        milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
        title: 'Balance Payment Completed',
        description: `Remaining 80% balance ($${booking.balancePayment.amount} AUD) paid in full`,
        performedBy: user._id,
        performedByRole: 'customer',
        metadata: { stripePaymentIntentId: paymentIntent.id },
      })

      try {
        await Promise.all([
          notificationServices.sendNotification({
            recipient: (booking.artist as any)._id || booking.artist,
            sender: user._id,
            senderName: user.name,
            senderPicture: user.profileImage,
            title: 'Balance Payment Completed',
            message: `${user.name} has paid the remaining balance ($${booking.balancePayment.amount} AUD) for booking #${booking.bookingNumber}.`,
            type: NOTIFICATION_TYPE.PAYMENT_SUCCESS,
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            actionUrl: `/bookings/${booking._id}`,
          }),
          notificationServices.sendNotification({
            recipient: (booking.customer as any)._id || booking.customer,
            title: 'Balance Payment Successful',
            message: `You have paid the remaining balance ($${booking.balancePayment.amount} AUD) for booking #${booking.bookingNumber}. Your appointment is confirmed!`,
            type: NOTIFICATION_TYPE.PAYMENT_SUCCESS,
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            actionUrl: `/bookings/${booking._id}`,
          }),
        ])
      } catch (notifErr) {
        logger.warn('[Booking Notification] Failed to notify parties of balance payment:', notifErr)
      }

      if (booking.source === 'quote') await releaseQuoteAdvance(booking._id.toString())

      emitBookingStatusUpdate(booking)

      return {
        success: true,
        message: 'Balance payment succeeded and marked paid in full',
        booking,
      }
    } else {
      throw new Error(`PaymentIntent status: ${paymentIntent.status}`)
    }
  } catch (err: any) {
    // The money was taken: an error in the follow-up work must not reopen the balance
    if ((booking.balancePayment.status as string) === PAYMENT_STAGE_STATUS.CAPTURED) throw err

    // Paying early and failing changes nothing: the auto charge still runs on the due date
    if (statusBeforeAttempt !== PAYMENT_STAGE_STATUS.FAILED && moment().isBefore(balanceDueAt)) {
      await Booking.updateOne(
        { _id: booking._id, 'balancePayment.status': PAYMENT_STAGE_STATUS.PROCESSING },
        { $set: { 'balancePayment.status': statusBeforeAttempt, 'balancePayment.paidAt': null } }
      )
      throw new AppError(
        httpStatus.PAYMENT_REQUIRED,
        `Balance payment failed: ${err?.message || 'Card declined'}. Your booking is not affected, please try another card.`
      )
    }
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.FAILED
    booking.balancePayment.paidAt = null
    if (!booking.balancePayment.rectificationDeadline) {
      booking.balancePayment.rectificationDeadline = moment().add(2, 'hours').toDate()
    }
    await booking.save()

    throw new AppError(
      httpStatus.PAYMENT_REQUIRED,
      `Balance payment failed: ${err?.message || 'Card declined'}. Rectification deadline: ${booking.balancePayment.rectificationDeadline?.toISOString()}`
    )
  }
}

const customerInvoiceLocks = new Map<string, Promise<any>>()
const artistRctiLocks = new Map<string, Promise<any>>()
const acceptBookingLocks = new Map<string, Promise<any>>()

/**
 * Sync Stripe customer balance to the exact desired credit (in cents) so that
 * Subtotal and Total remain 100% accurate and Applied balance equals the exact deposit/credit.
 */
const syncCustomerCreditBalance = async (
  stripeCustomerId: string,
  desiredCreditCents: number,
  bookingNumber: string,
  bookingGroupId: string
) => {
  try {
    const stripeCust = await stripe.customers.retrieve(stripeCustomerId)
    if (stripeCust.deleted) return
    const currentBalance = typeof stripeCust.balance === 'number' ? stripeCust.balance : 0
    const targetBalance = -Math.max(0, Math.round(desiredCreditCents))
    const delta = targetBalance - currentBalance
    if (delta !== 0) {
      await stripe.customers.createBalanceTransaction(stripeCustomerId, {
        amount: delta,
        currency: 'aud',
        description:
          desiredCreditCents > 0
            ? `Initial Deposit / Credit Applied to Booking #${bookingNumber}`
            : `Balance sync for Booking #${bookingNumber}`,
        metadata: { bookingNumber, bookingGroupId },
      })
    }
  } catch (balErr: any) {
    logger.warn(`Failed to sync customer credit balance: ${balErr?.message}`)
  }
}

/**
 * Issue official Customer Master Tax Invoice in Stripe for the booking
 */
const issueCustomerStripeInvoice = async (booking: any) => {
  const lockKey = String(
    booking.customer?._id || booking.customer || booking._id || booking.bookingNumber
  )
  // Looped: two waiters must not both start building an invoice when the first one finishes
  while (customerInvoiceLocks.has(lockKey)) {
    await customerInvoiceLocks.get(lockKey)?.catch(() => null)
  }

  let releaseCredit = () => {}
  const task = (async () => {
    if (booking.stripeInvoiceId && booking.stripeInvoiceUrl && booking.stripeInvoicePdf) {
      return {
        stripeInvoiceId: booking.stripeInvoiceId,
        stripeInvoiceUrl: booking.stripeInvoiceUrl,
        stripeInvoicePdf: booking.stripeInvoicePdf,
      }
    }

    // Prevent concurrency race conditions with Stripe webhooks
    const freshBooking = await Booking.findById(booking._id || booking.id)
    if (
      freshBooking?.stripeInvoiceId &&
      freshBooking?.stripeInvoiceUrl &&
      freshBooking?.stripeInvoicePdf
    ) {
      booking.stripeInvoiceId = freshBooking.stripeInvoiceId
      booking.stripeInvoiceUrl = freshBooking.stripeInvoiceUrl
      booking.stripeInvoicePdf = freshBooking.stripeInvoicePdf
      return {
        stripeInvoiceId: freshBooking.stripeInvoiceId,
        stripeInvoiceUrl: freshBooking.stripeInvoiceUrl,
        stripeInvoicePdf: freshBooking.stripeInvoicePdf,
      }
    }

    try {
      const existingInvId = booking.stripeInvoiceId || freshBooking?.stripeInvoiceId
      if (existingInvId) {
        try {
          let inv = await stripe.invoices.retrieve(existingInvId)
          if (inv.status === 'draft') {
            await stripe.invoices.update(inv.id, {
              due_date: Math.floor(Date.now() / 1000) + 86400,
            })
            inv = await stripe.invoices.finalizeInvoice(inv.id)
          }
          if (inv.hosted_invoice_url || inv.invoice_pdf) {
            booking.stripeInvoiceId = inv.id
            booking.stripeInvoiceUrl = inv.hosted_invoice_url || null
            booking.stripeInvoicePdf = inv.invoice_pdf || null
            await Booking.findByIdAndUpdate(booking._id, {
              stripeInvoiceId: inv.id,
              stripeInvoiceUrl: inv.hosted_invoice_url || null,
              stripeInvoicePdf: inv.invoice_pdf || null,
            })
            return {
              stripeInvoiceId: inv.id,
              stripeInvoiceUrl: inv.hosted_invoice_url,
              stripeInvoicePdf: inv.invoice_pdf,
            }
          }
        } catch {
          // continue
        }
      }

      const customerUser = await User.findById(booking.customer?._id || booking.customer)
      const artistProfile = await ArtistProfile.findOne({
        user: booking.artist?._id || booking.artist,
      })
      const serviceIds =
        Array.isArray(booking.services) && booking.services.length > 0
          ? booking.services.map((s: any) => s?._id || s)
          : [booking.service?._id || booking.service].filter(Boolean)
      const fetchedServices =
        serviceIds.length > 0 ? await ArtistServices.find({ _id: { $in: serviceIds } }) : []
      const serviceNames =
        fetchedServices.length > 0
          ? fetchedServices.map((s) => s.name).join(', ')
          : (booking.service as any)?.name || 'Beauty Service'
      const stripeCustomerId = booking.stripeCustomerId || customerUser?.stripeCustomerId
      if (!stripeCustomerId) return null

      // Check Stripe directly if an invoice for this bookingNumber was already created
      try {
        const existingInvoices = await stripe.invoices.list({
          customer: stripeCustomerId,
          limit: 10,
        })
        const matched = existingInvoices.data.find(
          (inv) =>
            inv.metadata?.bookingNumber === booking.bookingNumber && inv.status !== 'void'
        )
        if (matched?.status === 'draft') {
          // A leftover draft may be missing lines: never finalize it, build a new one
          await stripe.invoices
            .del(matched.id as string)
            .catch((delErr: any) =>
              logger.warn(`[Stripe Invoice] Could not delete draft ${matched.id}: ${delErr?.message}`)
            )
        } else if (matched) {
          booking.stripeInvoiceId = matched.id
          booking.stripeInvoiceUrl = matched.hosted_invoice_url || null
          booking.stripeInvoicePdf = matched.invoice_pdf || null
          await Booking.findByIdAndUpdate(booking._id, {
            stripeInvoiceId: matched.id,
            stripeInvoiceUrl: matched.hosted_invoice_url || null,
            stripeInvoicePdf: matched.invoice_pdf || null,
          })
          return {
            stripeInvoiceId: matched.id,
            stripeInvoiceUrl: matched.hosted_invoice_url,
            stripeInvoicePdf: matched.invoice_pdf,
          }
        }
      } catch {
        // Safe fallback if invoice list fails
      }

      const bookingGroupId = booking.bookingGroupId || `GRP-${booking.bookingNumber}`
      const artistDisplayName = artistProfile?.businessName || 'Independent Professional'
      const artistAbnText = artistProfile?.abn ? `, ABN: ${artistProfile.abn}` : ''

      const siteTitle = configs.site?.name || 'Stunner alert'
      const appointmentDateStr = `${moment(booking.bookingDate).format('DD MMM YYYY')}, ${booking.startTime}`

      let dueDateUnix: number | undefined
      if (booking.balancePayment?.dueDate) {
        const targetUnix = Math.floor(new Date(booking.balancePayment.dueDate).getTime() / 1000)
        const nowPlusOneHour = Math.floor(Date.now() / 1000) + 3600
        dueDateUnix = Math.max(targetUnix, nowPlusOneHour)
      }

      let desiredCreditCents = 0
      if (booking.balancePayment?.status !== 'captured') {
        if (booking.initialPayment?.status === 'captured' && booking.initialPayment.amount > 0) {
          desiredCreditCents += Math.round(booking.initialPayment.amount * 100)
        }
        if (booking.platformCreditApplied > 0) {
          desiredCreditCents += Math.round(booking.platformCreditApplied * 100)
        }
      }

      // Held until the invoice is finalized, so no other booking changes the credit in between
      releaseCredit = await holdStripeCredit(stripeCustomerId)

      // Sync customer credit balance before draft creation so Stripe never double-deducts
      await syncCustomerCreditBalance(
        stripeCustomerId,
        desiredCreditCents,
        booking.bookingNumber,
        bookingGroupId
      )

      const isQuote = booking.source === 'quote'
      const balanceTiming = isQuote
        ? `${QUOTE_BALANCE_DAYS_BEFORE} days prior to appointment`
        : '24 hours prior to appointment'

      // Create draft first with custom fields, footer, and full breakdown description
      const stripeInvoice = await stripe.invoices.create({
        customer: stripeCustomerId,
        currency: 'aud',
        auto_advance: false,
        collection_method: 'send_invoice',
        ...(dueDateUnix ? { due_date: dueDateUnix } : { days_until_due: 1 }),
        pending_invoice_items_behavior: 'exclude',
        description: `Tax Invoice for Booking #${booking.bookingNumber} | Service: ${serviceNames} (${appointmentDateStr}) | Initial Deposit (${booking.initialPayment?.percentage || 20}%): $${(booking.initialPayment?.amount || 0).toFixed(2)} AUD [PAID] | Balance Due (80%): $${(booking.balancePayment?.amount || 0).toFixed(2)} AUD`,
        custom_fields: [
          { name: 'Booking Ref', value: `#${booking.bookingNumber}` },
          { name: 'Appointment', value: appointmentDateStr.substring(0, 30) },
          { name: 'Professional ABN', value: (artistProfile?.abn || 'Not Registered').substring(0, 30) },
          {
            name: 'Deposit Paid (20%)',
            value: `$${(booking.initialPayment?.amount || 0).toFixed(2)} AUD [PAID]`.substring(
              0,
              30
            ),
          },
        ],
        footer: `${siteTitle} - Official Tax Invoice. All prices in AUD and include 10% Australian GST (where applicable). Remaining 80% balance is automatically charged ${balanceTiming}.`,
        metadata: {
          bookingNumber: booking.bookingNumber,
          bookingGroupId,
          userId: (booking.customer?._id || booking.customer).toString(),
          artistId: (booking.artist?._id || booking.artist).toString(),
          gstAmount: (booking.gstAmount || 0).toString(),
          initialDeposit: (booking.initialPayment?.amount || 0).toString(),
          balanceDue: (booking.balancePayment?.amount || 0).toString(),
        },
      })
      const invoice = stripeInvoice.id
      // Ensure official Stripe 10% GST Tax Rate is applied to invoice items
      let gstTaxRateId = booking.stripeGstTaxRateId
      if (!gstTaxRateId && booking.gstAmount > 0) {
        try {
          const platformSettings = await PlatformSettings.getSettings()
          if (platformSettings.stripeGstTaxRateId) {
            gstTaxRateId = platformSettings.stripeGstTaxRateId
          } else {
            const taxRate = await getOrCreateStripeGstTaxRate(platformSettings.gstPercentage || 10)
            gstTaxRateId = taxRate.id
            platformSettings.stripeGstTaxRateId = taxRate.id
            await platformSettings.save()
          }
          booking.stripeGstTaxRateId = gstTaxRateId
          await Booking.findByIdAndUpdate(booking._id, { stripeGstTaxRateId: gstTaxRateId })
        } catch (taxErr: any) {
          logger.warn(`Failed to resolve Stripe GST tax rate: ${taxErr?.message}`)
        }
      }

      const gstTax =
        gstTaxRateId && (booking.gstAmount || 0) > 0 ? { tax_rates: [gstTaxRateId] } : {}

      try {
        if (booking.gstAmount > 0 && !gstTaxRateId) {
          throw new Error('GST is due but the Stripe GST tax rate could not be resolved')
        }
        await stripe.invoiceItems.create({
          customer: stripeCustomerId,
          invoice,
          amount: Math.round(booking.servicePrice * 100),
          currency: 'aud',
          description: `${serviceNames} (Supplied by Professional: ${artistDisplayName}${artistAbnText})`,
          ...gstTax,
          metadata: {
            bookingNumber: booking.bookingNumber,
            bookingGroupId,
            type: 'SERVICE_CHARGE',
          },
        })

        if (booking.travelFee > 0) {
          await stripe.invoiceItems.create({
            customer: stripeCustomerId,
            invoice,
            amount: Math.round(booking.travelFee * 100),
            currency: 'aud',
            description: 'Mobile Professional Travel Surcharge',
            ...gstTax,
            metadata: { bookingNumber: booking.bookingNumber, bookingGroupId, type: 'TRAVEL_FEE' },
          })
        }

        if (booking.parkingFee > 0) {
          await stripe.invoiceItems.create({
            customer: stripeCustomerId,
            invoice,
            amount: Math.round(booking.parkingFee * 100),
            currency: 'aud',
            description: 'Professional Parking Fee Reimbursement',
            ...gstTax,
            metadata: { bookingNumber: booking.bookingNumber, bookingGroupId, type: 'PARKING_FEE' },
          })
        }

        if (booking.discountAmount > 0) {
          await stripe.invoiceItems.create({
            customer: stripeCustomerId,
            invoice,
            amount: -Math.round(booking.discountAmount * 100),
            currency: 'aud',
            description: `Promo Code Discount: ${booking.promoCodeText || 'PROMO'}`,
            metadata: {
              bookingNumber: booking.bookingNumber,
              bookingGroupId,
              type: 'PROMO_DISCOUNT',
            },
          })
        }
      } catch (itemErr: any) {
        // An incomplete tax invoice must not be issued: drop the draft, the next view retries
        await stripe.invoices
          .del(invoice as string)
          .catch((delErr: any) =>
            logger.warn(`[Stripe Invoice] Could not delete draft ${invoice}: ${delErr?.message}`)
          )
        // Take back the credit set up for this invoice
        await syncCustomerCreditBalance(stripeCustomerId, 0, booking.bookingNumber, bookingGroupId)
        throw new Error(`Invoice could not be completed: ${itemErr?.message}`)
      }

      // Verify customer credit balance right before finalization so Applied balance is exact
      await syncCustomerCreditBalance(
        stripeCustomerId,
        desiredCreditCents,
        booking.bookingNumber,
        bookingGroupId
      )

      let finalizedInvoice = await stripe.invoices.finalizeInvoice(stripeInvoice.id)
      releaseCredit()

      // Only mark invoice paid if the full balance is already captured (e.g. covered by credit)
      if (booking.balancePayment?.status === 'captured') {
        try {
          finalizedInvoice = await stripe.invoices.pay(finalizedInvoice.id, {
            paid_out_of_band: true,
          })
        } catch (e: any) {
          // safe fallback
        }
      }

      booking.stripeInvoiceId = finalizedInvoice.id
      booking.stripeInvoiceUrl = finalizedInvoice.hosted_invoice_url || null
      booking.stripeInvoicePdf = finalizedInvoice.invoice_pdf || null

      // Generate custom manual branded PDF for customer
      let customPdfUrl: string | null = null
      try {
        customPdfUrl = await generateAndSaveBookingCustomPdf(booking._id.toString())
        if (customPdfUrl) {
          booking.customPdf = customPdfUrl
        }
      } catch (pdfErr: any) {
        logger.warn(`[Custom PDF] Customer Invoice PDF generation failed: ${pdfErr?.message}`)
      }

      await Booking.findByIdAndUpdate(booking._id, {
        stripeInvoiceId: finalizedInvoice.id,
        stripeInvoiceUrl: finalizedInvoice.hosted_invoice_url || null,
        stripeInvoicePdf: finalizedInvoice.invoice_pdf || null,
        ...(customPdfUrl ? { customPdf: customPdfUrl } : {}),
      })

      return {
        stripeInvoiceId: finalizedInvoice.id,
        stripeInvoiceUrl: finalizedInvoice.hosted_invoice_url,
        stripeInvoicePdf: finalizedInvoice.invoice_pdf,
        customPdf: customPdfUrl,
      }
    } catch (err: any) {
      logger.error(`[Stripe Invoice] Failed to issue Customer Stripe invoice: ${err?.message}`)
      return null
    } finally {
      releaseCredit()
    }
  })()

  customerInvoiceLocks.set(lockKey, task)
  try {
    return await task
  } finally {
    if (customerInvoiceLocks.get(lockKey) === task) {
      customerInvoiceLocks.delete(lockKey)
    }
  }
}

/**
 * Issue official Recipient Created Tax Invoice (RCTI) in Stripe for the Artist
 */
const issueArtistRctiStripeInvoice = async (booking: any) => {
  const lockKey = String(booking._id || booking.id || booking.bookingNumber)
  const existingLock = artistRctiLocks.get(lockKey)
  if (existingLock) {
    await existingLock.catch(() => null)
  }

  const task = (async () => {
    if (
      booking.artistStripeInvoiceId &&
      booking.artistStripeInvoiceUrl &&
      booking.artistStripeInvoicePdf
    ) {
      return {
        artistStripeInvoiceId: booking.artistStripeInvoiceId,
        artistStripeInvoiceUrl: booking.artistStripeInvoiceUrl,
        artistStripeInvoicePdf: booking.artistStripeInvoicePdf,
      }
    }

    // Prevent concurrency race conditions with Stripe webhooks
    const freshBooking = await Booking.findById(booking._id || booking.id)
    if (
      freshBooking?.artistStripeInvoiceId &&
      freshBooking?.artistStripeInvoiceUrl &&
      freshBooking?.artistStripeInvoicePdf
    ) {
      booking.artistStripeInvoiceId = freshBooking.artistStripeInvoiceId
      booking.artistStripeInvoiceUrl = freshBooking.artistStripeInvoiceUrl
      booking.artistStripeInvoicePdf = freshBooking.artistStripeInvoicePdf
      return {
        artistStripeInvoiceId: freshBooking.artistStripeInvoiceId,
        artistStripeInvoiceUrl: freshBooking.artistStripeInvoiceUrl,
        artistStripeInvoicePdf: freshBooking.artistStripeInvoicePdf,
      }
    }

    try {
      const existingRctiId = booking.artistStripeInvoiceId || freshBooking?.artistStripeInvoiceId
      if (existingRctiId) {
        try {
          let inv = await stripe.invoices.retrieve(existingRctiId)
          if (inv.status === 'draft') {
            await stripe.invoices.update(inv.id, {
              due_date: Math.floor(Date.now() / 1000) + 86400,
            })
            inv = await stripe.invoices.finalizeInvoice(inv.id)
            try {
              inv = await stripe.invoices.pay(inv.id, { paid_out_of_band: true })
            } catch {
              // safe fallback
            }
          }
          if (inv.hosted_invoice_url || inv.invoice_pdf) {
            booking.artistStripeInvoiceId = inv.id
            booking.artistStripeInvoiceUrl = inv.hosted_invoice_url || null
            booking.artistStripeInvoicePdf = inv.invoice_pdf || null
            await Booking.findByIdAndUpdate(booking._id, {
              artistStripeInvoiceId: inv.id,
              artistStripeInvoiceUrl: inv.hosted_invoice_url || null,
              artistStripeInvoicePdf: inv.invoice_pdf || null,
            })
            return {
              artistStripeInvoiceId: inv.id,
              artistStripeInvoiceUrl: inv.hosted_invoice_url,
              artistStripeInvoicePdf: inv.invoice_pdf,
            }
          }
        } catch {
          // continue
        }
      }

      const artistId = booking.artist?._id || booking.artist
      const artistUser = await User.findById(artistId)
      const artistProfile = await ArtistProfile.findOne({ user: artistId })
      if (!artistUser) return null

      let artistCustomerId = artistUser.stripeCustomerId
      if (!artistCustomerId) {
        const customerParams: Stripe.CustomerCreateParams = {
          name: artistProfile?.businessName || artistUser.name,
          email: artistUser.email,
          metadata: {
            userId: artistUser._id.toString(),
            role: 'artist',
            businessName: artistProfile?.businessName || '',
            abn: artistProfile?.abn || '',
          },
        }
        if (artistUser.phone) {
          customerParams.phone = artistUser.phone
        }

        const customer = await stripe.customers.create(customerParams)
        artistCustomerId = customer.id
        artistUser.stripeCustomerId = artistCustomerId
        await artistUser.save()
      }

      // Check Stripe directly if an RCTI invoice for this bookingNumber was already created
      try {
        const existingInvoices = await stripe.invoices.list({
          customer: artistCustomerId,
          limit: 10,
        })
        let matched = existingInvoices.data.find(
          (inv) =>
            inv.metadata?.bookingNumber === booking.bookingNumber &&
            inv.metadata?.type === 'RCTI' &&
            inv.status !== 'void'
        )
        if (matched) {
          if (matched.status === 'draft') {
            try {
              await stripe.invoices.update(matched.id, {
                due_date: Math.floor(Date.now() / 1000) + 86400,
              })
              matched = await stripe.invoices.finalizeInvoice(matched.id)
              try {
                matched = await stripe.invoices.pay(matched.id, { paid_out_of_band: true })
              } catch {
                // safe fallback
              }
            } catch {
              matched = await stripe.invoices.retrieve(matched.id)
            }
          }
          booking.artistStripeInvoiceId = matched.id
          booking.artistStripeInvoiceUrl = matched.hosted_invoice_url || null
          booking.artistStripeInvoicePdf = matched.invoice_pdf || null
          await Booking.findByIdAndUpdate(booking._id, {
            artistStripeInvoiceId: matched.id,
            artistStripeInvoiceUrl: matched.hosted_invoice_url || null,
            artistStripeInvoicePdf: matched.invoice_pdf || null,
          })
          return {
            artistStripeInvoiceId: matched.id,
            artistStripeInvoiceUrl: matched.hosted_invoice_url,
            artistStripeInvoicePdf: matched.invoice_pdf,
          }
        }
      } catch {
        // Safe fallback if invoice list fails
      }

      const bookingGroupId = booking.bookingGroupId || `GRP-${booking.bookingNumber}`

      const grossTotal = ((booking.grossAmount || 0) + (booking.gstAmount || 0)).toFixed(2)
      const platformFee = (
        (booking.platformCommissionAmount || 0) + (booking.platformCommissionGst || 0)
      ).toFixed(2)
      const netPayout = (booking.artistNetPayout || 0).toFixed(2)
      const ownDiscount = artistFundedDiscount(booking)

      // 1. Create the RCTI draft invoice first (days_until_due: 1 so finalizeInvoice never fails due to past due_date)
      const rctiInvoice = await stripe.invoices.create({
        customer: artistCustomerId,
        auto_advance: false,
        collection_method: 'send_invoice',
        days_until_due: 1,
        pending_invoice_items_behavior: 'exclude',
        description: `Recipient Created Tax Invoice (RCTI) - Platform Fee Deduction for Booking #${booking.bookingNumber}`,
        custom_fields: [
          { name: 'Gross Booking Total', value: `$${grossTotal} AUD` },
          { name: 'Platform Fee (20%+GST)', value: `$${platformFee} AUD` },
          { name: 'Net Professional Payout', value: `$${netPayout} AUD` },
          ...(ownDiscount > 0
            ? [{ name: 'Your Promo Discount', value: `$${ownDiscount.toFixed(2)} AUD` }]
            : []),
        ],
        footer: `Gross Collection: $${grossTotal} AUD | ${ownDiscount > 0 ? `Your Promo Discount: $${ownDiscount.toFixed(2)} AUD | ` : ''}Platform Deductions: $${platformFee} AUD | Net Payout to Professional: $${netPayout} AUD`,
        metadata: {
          bookingNumber: booking.bookingNumber,
          bookingGroupId,
          type: 'RCTI',
          customerGrossCollection: (booking.grossAmount + (booking.gstAmount || 0)).toString(),
          netArtistPayout: (booking.artistNetPayout || 0).toString(),
        },
      })
      const invoice = rctiInvoice.id

      // 2. Line item: Platform Facilitation Fee (20%) attached directly to this draft
      await stripe.invoiceItems.create({
        customer: artistCustomerId,
        invoice,
        amount: Math.round((booking.platformCommissionAmount || 0) * 100),
        currency: 'aud',
        description: `Platform Facilitation Fee (${booking.platformCommissionPercentage || 20}%) - Booking #${booking.bookingNumber}`,
        metadata: {
          bookingNumber: booking.bookingNumber,
          bookingGroupId,
          type: 'RCTI_PLATFORM_FEE',
        },
      })

      // 3. Line item: GST on Platform Facilitation Fee (10%)
      if (booking.platformCommissionGst > 0) {
        await stripe.invoiceItems.create({
          customer: artistCustomerId,
          invoice,
          amount: Math.round(booking.platformCommissionGst * 100),
          currency: 'aud',
          description: 'GST on Platform Facilitation Fee (10%)',
          metadata: {
            bookingNumber: booking.bookingNumber,
            bookingGroupId,
            type: 'RCTI_PLATFORM_FEE_GST',
          },
        })
      }

      let finalized = await stripe.invoices.finalizeInvoice(rctiInvoice.id)

      // Mark paid out of band (deducted directly from gross customer collection during payout)
      try {
        finalized = await stripe.invoices.pay(finalized.id, { paid_out_of_band: true })
      } catch (e: any) {
        // safe fallback
      }

      if (!finalized.hosted_invoice_url || !finalized.invoice_pdf) {
        finalized = await stripe.invoices.retrieve(finalized.id)
      }

      booking.artistStripeInvoiceId = finalized.id
      booking.artistStripeInvoiceUrl = finalized.hosted_invoice_url || null
      booking.artistStripeInvoicePdf = finalized.invoice_pdf || null

      // Generate custom manual branded RCTI PDF for Artist
      let artistCustomPdfUrl: string | null = null
      try {
        const isGst = Boolean(artistProfile?.isGstRegistered)
        const gstRateStr = isGst ? '10.0%' : '0.0%'

        const collections: Array<{ description: string; gstRate: string; amount: number }> = [
          {
            description: `Core Beauty Service - Booking #${booking.bookingNumber}`,
            gstRate: gstRateStr,
            amount: booking.servicePrice || 0,
          },
        ]
        if (booking.travelFee > 0) {
          collections.push({
            description: 'Mobile Travel Surcharge (100% Professional Pass-through)',
            gstRate: gstRateStr,
            amount: booking.travelFee,
          })
        }
        if (booking.parkingFee > 0) {
          collections.push({
            description: 'Parking Fee Reimbursement (100% Professional Pass-through)',
            gstRate: '0.0%',
            amount: booking.parkingFee,
          })
        }

        const totalServiceGst = isGst ? booking.gstAmount || 0 : 0
        const totalGrossCollection = round2(
          (booking.grossAmount ||
            (booking.servicePrice || 0) + (booking.travelFee || 0) + (booking.parkingFee || 0)) +
            totalServiceGst
        )

        const deductions: Array<{
          description: string
          basis?: string
          amount: number
          isAbsorbed?: boolean
          isNote?: boolean
        }> = [
          {
            description: `Platform Facilitation Commission (${booking.platformCommissionPercentage || 20}%)`,
            basis: `${booking.platformCommissionPercentage || 20}% on Service`,
            amount: booking.platformCommissionAmount || 0,
          },
        ]
        if ((booking.platformCommissionGst || 0) > 0) {
          deductions.push({
            description: 'GST on Platform Facilitation Commission (10%)',
            basis: '10% on Platform Fee',
            amount: booking.platformCommissionGst,
          })
        }
        if ((booking.stripeBalanceFee || 0) > 0) {
          deductions.push({
            description: 'Platform Processing Fee (Payment Processing on 80% Balance)',
            basis: '1.65% + $0.30',
            amount: booking.stripeBalanceFee,
          })
        }
        if (ownDiscount > 0) {
          deductions.push({
            description: `Your promo code discount (${booking.promoCodeText || 'PROMO'})`,
            basis: 'Funded by you',
            amount: ownDiscount,
          })
        }
        if ((booking.stripeInitialFee || 0) > 0) {
          deductions.push({
            description: `Initial 20% Processing Fee ($${(booking.stripeInitialFee || 0).toFixed(2)} on Deposit)`,
            basis: 'Absorbed by Stunner Alert',
            amount: 0,
            isAbsorbed: true,
          })
        }

        if (booking.source === 'quote' && booking.advancePayment) {
          const advanceNet = round2(
            (booking.advancePayment.amount || 0) - (booking.stripeAdvanceFee || 0)
          )
          deductions.push({
            description: `Of the net payout, $${advanceNet.toFixed(2)} is the 30% advance paid when the balance was captured`,
            amount: 0,
            isNote: true,
          })
        }

        const totalDeductions = round2(
          (booking.platformCommissionAmount || 0) +
            (booking.platformCommissionGst || 0) +
            (booking.stripeBalanceFee || 0) +
            ownDiscount
        )

        const settlementSummary = {
          coreServiceNet: round2(
            (booking.servicePrice || 0) -
              ownDiscount -
              (booking.platformCommissionAmount || 0) -
              (booking.platformCommissionGst || 0)
          ),
          travelFeeReimbursement: booking.travelFee || 0,
          parkingFeeReimbursement: booking.parkingFee || 0,
          serviceGstAmount: totalServiceGst,
          balanceProcessingFee: booking.stripeBalanceFee || 0,
        }

        artistCustomPdfUrl = await generateAndUploadArtistRctiPdf({
          invoiceNumber: `RCTI-${booking.bookingNumber}`,
          issueDate: moment(booking.balancePayment?.paidAt || new Date()).format('DD MMM YYYY'),
          bookingNumber: booking.bookingNumber,
          payoutMethod: 'Stripe Connect',
          transferGroup: booking.bookingGroupId || `GRP-${booking.bookingNumber}`,
          recipient: {
            name: 'Stunner Alert Pty Ltd',
            abn: '88 701 443 129',
            email: 'support@stunneralert.com.au',
          },
          supplier: {
            name: artistProfile?.businessName || artistUser?.name || 'Independent Professional',
            businessName: artistProfile?.businessName || artistUser?.name || 'Independent Professional',
            abn: artistProfile?.abn || null,
            isGstRegistered: isGst,
            address: (artistProfile as any)?.address || null,
          },
          collections,
          totalGrossCollection,
          totalServiceGst,
          deductions,
          totalDeductions,
          netPayout: booking.artistNetPayout || 0,
          settlementSummary,
          payoutStatus: booking.completionDetails?.payoutTransferredAt ? 'TRANSFERRED' : 'PROCESSING',
          transferId: booking.completionDetails?.stripeTransferId || null,
        })
        booking.artistCustomPdf = artistCustomPdfUrl
      } catch (rctiErr: any) {
        logger.warn(`[Custom PDF] Artist RCTI PDF generation failed: ${rctiErr?.message}`)
      }

      await Booking.findByIdAndUpdate(booking._id, {
        artistStripeInvoiceId: finalized.id,
        artistStripeInvoiceUrl: finalized.hosted_invoice_url || null,
        artistStripeInvoicePdf: finalized.invoice_pdf || null,
        ...(artistCustomPdfUrl ? { artistCustomPdf: artistCustomPdfUrl } : {}),
      })

      return {
        artistStripeInvoiceId: finalized.id,
        artistStripeInvoiceUrl: finalized.hosted_invoice_url,
        artistStripeInvoicePdf: finalized.invoice_pdf,
        artistCustomPdf: artistCustomPdfUrl,
      }
    } catch (err: any) {
      logger.error(`[Stripe Invoice] Failed to issue Artist RCTI invoice: ${err?.message}`)
      return null
    }
  })()

  artistRctiLocks.set(lockKey, task)
  try {
    return await task
  } finally {
    if (artistRctiLocks.get(lockKey) === task) {
      artistRctiLocks.delete(lockKey)
    }
  }
}

/**
 * Get 80% Balance Payment Receipt for Customer
 */
const getBookingReceipt = async (user: IUser, bookingId: string) => {
  const booking = await Booking.findById(bookingId)
    .populate('service')
    .populate('services')
    .populate('artist', 'name email profilePicture phone')
    .populate('customer', 'name email profilePicture phone')

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isCustomer = booking.customer._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isCustomer && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to this payment receipt')
  }

  if (booking.balancePayment.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Balance payment is not yet captured. Final receipt is generated once the 80% balance is settled.'
    )
  }

  const artistProfile = await ArtistProfile.findOne({
    user: booking.artist._id || booking.artist,
  }).lean()
  ;(booking as any).artistProfile = artistProfile

  const receiptData = generateBalancePaymentReceipt(booking)

  // Lazy-generate custom manual PDF for receipt if not present
  if (!booking.customReceiptPdf) {
    try {
      const serviceName =
        Array.isArray(booking.services) && booking.services.length > 0
          ? booking.services.map((s: any) => s.name).filter(Boolean).join(', ')
          : (booking.service as any)?.name || 'Beauty Service'

      const customReceiptPdfUrl = await generateAndUploadBalanceReceiptPdf({
        receiptNumber: `RCT-${booking.bookingNumber}-B`,
        bookingNumber: booking.bookingNumber,
        receiptDate: moment(booking.balancePayment?.paidAt || new Date()).format('DD MMM YYYY, hh:mm A'),
        customerName: (booking.customer as any)?.name || 'Valued Client',
        customerEmail: (booking.customer as any)?.email || null,
        artistName: (artistProfile as any)?.businessName || (booking.artist as any)?.name || 'Professional Artist',
        artistAbn: (artistProfile as any)?.abn || null,
        serviceName,
        totalBookingPrice: round2(
          (booking.totalBookingPrice || 0) + (booking.platformCreditApplied || 0)
        ),
        platformCreditApplied: booking.platformCreditApplied || 0,
        priorDepositPaid: booking.initialPayment?.amount || 0,
        amountChargedToday: booking.balancePayment?.amount || 0,
        remainingBalance: 0,
        paymentMethodText: 'Credit Card / Online Tender (Stripe)',
        transactionRef: booking.balancePayment?.stripePaymentIntentId || `TXN-${booking.bookingNumber}-80`,
      })
      booking.customReceiptPdf = customReceiptPdfUrl
      await Booking.findByIdAndUpdate(booking._id, { customReceiptPdf: customReceiptPdfUrl })
    } catch (e: any) {
      logger.warn(`[Custom Receipt PDF] Generation failed: ${e?.message}`)
    }
  }

  return {
    ...receiptData,
    customReceiptPdf: booking.customReceiptPdf || null,
    finalDisplayedPdfUrl: booking.customReceiptPdf || receiptData.finalDisplayedPdfUrl,
  }
}

/**
 * Get official Recipient Created Tax Invoice (RCTI) for Artist
 */
const getArtistInvoice = async (user: IUser, bookingId: string) => {
  const booking = await Booking.findById(bookingId)
    .populate('service')
    .populate('services')
    .populate('artist', 'name email profilePicture phone')
    .populate('customer', 'name email profilePicture phone')

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isArtist = booking.artist._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to this professional invoice')
  }

  // Ensure Artist RCTI Stripe Invoice is issued and finalized if missing URL/PDF
  if (
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (!booking.artistStripeInvoiceId ||
      !booking.artistStripeInvoiceUrl ||
      !booking.artistStripeInvoicePdf ||
      !booking.artistCustomPdf)
  ) {
    await issueArtistRctiStripeInvoice(booking)
  }

  const artistProfile = await ArtistProfile.findOne({
    user: booking.artist._id || booking.artist,
  }).lean()
  ;(booking as any).artistProfile = artistProfile

  return generateArtistRctiInvoice(booking)
}

/**
 * Get single booking detailed ATO-compliant tax invoice
 */
const getBookingInvoice = async (user: IUser, bookingId: string) => {
  const booking = await Booking.findById(bookingId)
    .populate('service')
    .populate('services')
    .populate('artist', 'name email profilePicture phone')
    .populate('customer', 'name email profilePicture phone')
    .populate('address')
    .populate('promoCode', 'promotionName promoCode discountType discountValue')

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isCustomer = booking.customer._id.toString() === user._id.toString()
  const isArtist = booking.artist._id.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isCustomer && !isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to this booking invoice')
  }

  if (
    booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED &&
    (!booking.stripeInvoiceId || !booking.stripeInvoiceUrl || !booking.stripeInvoicePdf)
  ) {
    await issueCustomerStripeInvoice(booking)
  }

  // Ensure Customer Custom PDF exists
  if (!booking.customPdf) {
    try {
      const generated = await generateAndSaveBookingCustomPdf(booking._id.toString())
      if (generated) {
        booking.customPdf = generated
      }
    } catch {
      // safe fallback
    }
  }

  const artistProfile = await ArtistProfile.findOne({
    user: booking.artist._id || booking.artist,
  }).lean()
  ;(booking as any).artistProfile = artistProfile

  const platformSettings = await PlatformSettings.getSettings()
  return generateBookingTaxInvoice(
    booking,
    platformSettings?.gstPercentage ?? 10,
    isArtist || isAdmin
  )
}

/**
 * Ensures full payment (20% deposit + remaining 80% balance if > 0) is captured
 * before transitioning into service delivery, completion, or payout release.
 */
const assertFullPaymentCaptured = (booking: IBooking, action: string) => {
  if (booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot ${action}: Initial 20% deposit payment has not been captured (current status: '${booking.initialPayment?.status || 'pending'}').`
    )
  }

  const balanceAmount = booking.balancePayment?.amount || 0
  if (balanceAmount > 0 && booking.balancePayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot ${action}: Remaining 80% balance payment ($${balanceAmount} AUD) must be captured first (current status: '${booking.balancePayment?.status || 'pending'}').`
    )
  }
}

/**
 * Ensures booking does not have refunded payments or a failed balance payment
 * before allowing schedule modifications.
 */
const assertNotRefundedOrFailedPayment = (booking: IBooking, action: string) => {
  if (
    booking.initialPayment?.status === PAYMENT_STAGE_STATUS.REFUNDED ||
    booking.balancePayment?.status === PAYMENT_STAGE_STATUS.REFUNDED
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot ${action}: Payment for this booking has already been refunded.`
    )
  }

  if (booking.balancePayment?.status === PAYMENT_STAGE_STATUS.FAILED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot ${action}: Remaining balance payment has failed. Please settle the balance payment first.`
    )
  }
}

/**
 * Shared helper to execute initial deposit payment (20%) for a booking.
 * Used during auto-charge on artist acceptance and manual customer payment confirmation retry.
 */
interface IDepositInput {
  booking: any
  customerUser: IUser
  paymentMethodId?: string | undefined
  usePlatformCredit?: boolean | undefined
}

interface IDepositResult {
  success: boolean
  booking?: any
  clientSecret?: string | undefined
  breakdown?: any
  error?: string | undefined
  closed?: boolean
}

/** A promo use taken for a deposit that then fails is given back. */
const executeInitialDepositPayment = async (input: IDepositInput): Promise<IDepositResult> => {
  const promoHold: { promoId?: any } = {}
  let result: IDepositResult | undefined
  try {
    result = await chargeInitialDeposit(input, promoHold)
    return result
  } finally {
    if (promoHold.promoId && !result?.success) await returnPromoSlot(promoHold.promoId)
  }
}

const chargeInitialDeposit = async (
  { booking, customerUser, paymentMethodId, usePlatformCredit }: IDepositInput,
  promoHold: { promoId?: any }
): Promise<IDepositResult> => {
  if (!booking.populated('service')) {
    await booking.populate('service')
  }

  const artistId = (booking.artist as any)?._id || booking.artist
  const artistProfile = await ArtistProfile.findOne({ user: artistId })
  let promoDoc = booking.promoCode ? await PromoCode.findById(booking.promoCode) : null
  if (promoDoc && !isPromoForArtist(promoDoc, artistId)) promoDoc = null
  if (promoDoc) {
    // The client may have used the code on another booking since this one was requested
    const usage: any = await PromoCodeUsage.findOne({
      promoCode: promoDoc._id,
      user: customerUser._id,
    })
    if (usage?.booking && String(usage.booking) !== String(booking._id)) promoDoc = null
  }
  const wallet = await walletServices.getMyWallet(customerUser._id)
  const platformSettings = await PlatformSettings.getSettings()
  const platformCommissionPercent = platformSettings?.platformPercentage ?? 20
  const gstPercent = platformSettings?.gstPercentage ?? 10
  const stripeGstTaxRateId = booking.stripeGstTaxRateId || platformSettings?.stripeGstTaxRateId

  // Credit debited when the booking was requested is already this booking's money
  const reservedCredit = booking.platformCreditApplied || 0
  const useCredit =
    reservedCredit > 0 ||
    (usePlatformCredit !== undefined
      ? Boolean(usePlatformCredit)
      : Boolean(booking.usePlatformCredit))

  const breakdownWith = (promoCode: any) =>
    calculateBookingBreakdown({
      servicePrice: booking.servicePrice,
      travelFee: booking.travelFee,
      parkingFee: booking.parkingFee,
      isArtistGstRegistered: artistProfile?.isGstRegistered ?? false,
      promoCode,
      usePlatformCredit: useCredit,
      availableWalletCredit: reservedCredit > 0 ? reservedCredit : wallet.balance,
      platformCommissionPercent,
      gstPercent,
    })
  let breakdown = breakdownWith(promoDoc)
  if (promoDoc && breakdown.discountAmount > 0) {
    if (await takePromoSlot(promoDoc._id)) promoHold.promoId = promoDoc._id
    else breakdown = breakdownWith(null)
  }
  const creditDebitedNow = reservedCredit > 0 ? 0 : breakdown.platformCreditApplied

  // 1. Resolve Stripe Customer
  if (breakdown.initialDepositAmount > 0 && !customerUser.stripeCustomerId) {
    return {
      success: false,
      error: 'Stripe client profile not found. Please setup a payment method first.',
    }
  }
  const stripeCustomerId = customerUser.stripeCustomerId

  // 2. Resolve Payment Method
  let effectivePaymentMethodId: string | undefined
  if (paymentMethodId) {
    const existingCard = await PaymentMethod.findOne(
      mongoose.isValidObjectId(paymentMethodId)
        ? { _id: paymentMethodId }
        : { stripePaymentMethodId: paymentMethodId }
    )
    if (!existingCard) {
      return {
        success: false,
        error: 'Payment method is not listed in the database. Please provide a valid saved payment method.',
      }
    }
    if (existingCard.user.toString() !== customerUser._id.toString()) {
      return {
        success: false,
        error: 'Selected payment method is not listed under client account.',
      }
    }
    effectivePaymentMethodId = existingCard.stripePaymentMethodId
  } else if (booking.stripePaymentMethodId) {
    const bookedCard = await PaymentMethod.findOne({
      stripePaymentMethodId: booking.stripePaymentMethodId,
      user: customerUser._id,
    })
    if (bookedCard) {
      effectivePaymentMethodId = bookedCard.stripePaymentMethodId
    }
  }

  if (breakdown.initialDepositAmount > 0 && !effectivePaymentMethodId) {
    const defaultCard = await PaymentMethod.findOne({ user: customerUser._id, isDefault: true })
    if (defaultCard) {
      effectivePaymentMethodId = defaultCard.stripePaymentMethodId
    }
  }

  if (breakdown.initialDepositAmount > 0 && !effectivePaymentMethodId) {
    return {
      success: false,
      error: 'Payment method required to pay initial booking deposit.',
    }
  }

  // 3. Debit wallet credit if applied and not already debited at booking creation
  if (creditDebitedNow > 0) {
    await walletServices.debitUserWallet({
      userId: customerUser._id,
      amount: breakdown.platformCreditApplied,
      source: WALLET_SOURCE.BOOKING_PAYMENT,
      bookingId: booking._id,
      bookingGroupId: booking.bookingGroupId || undefined,
      description: `Platform credit applied to confirmed booking #${booking.bookingNumber}`,
    })
  }

  // 4. Charge 20% Deposit via Stripe
  let stripePaymentIntentId: string | undefined
  let clientSecret: string | undefined
  let initialStatus: 'pending' | 'captured' = 'pending'

  if (breakdown.initialDepositAmount > 0 && effectivePaymentMethodId) {
    try {
      const piParams: Stripe.PaymentIntentCreateParams = {
        amount: Math.round(breakdown.initialDepositAmount * 100),
        currency: 'aud',
        customer: stripeCustomerId!,
        payment_method: effectivePaymentMethodId,
        confirm: true,
        off_session: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        ...(booking.bookingGroupId ? { transfer_group: booking.bookingGroupId } : {}),
        metadata: {
          bookingNumber: booking.bookingNumber,
          bookingGroupId: booking.bookingGroupId || '',
          userId: customerUser._id.toString(),
          artistId: artistId.toString(),
          type: PAYMENT_TRANSACTION_TYPE.INITIAL_20,
          gstPercentage: gstPercent.toString(),
          gstAmount: breakdown.serviceGst.toString(),
          stripeGstTaxRateId: stripeGstTaxRateId || '',
        },
      }

      const paymentIntent = await stripe.paymentIntents.create(piParams)
      stripePaymentIntentId = paymentIntent.id
      clientSecret = paymentIntent.client_secret || undefined

      if (paymentIntent.status === 'succeeded') {
        initialStatus = 'captured'
      } else {
        if (creditDebitedNow > 0) {
          await walletServices.rollbackDebit(
            customerUser._id,
            creditDebitedNow,
            booking._id,
            'Initial deposit payment failed - credit reversed'
          )
        }
        return {
          success: false,
          error: `Payment requires authentication or additional action (status: ${paymentIntent.status})`,
        }
      }
    } catch (paymentErr: any) {
      if (creditDebitedNow > 0) {
        await walletServices.rollbackDebit(
          customerUser._id,
          creditDebitedNow,
          booking._id,
          'Initial deposit payment failed - credit reversed'
        )
      }
      return {
        success: false,
        error: paymentErr?.message || paymentErr?.raw?.message || 'Payment declined by card issuer',
      }
    }
  } else {
    // 100% covered by wallet / promo
    initialStatus = 'captured'
  }

  if (initialStatus !== 'captured') {
    if (creditDebitedNow > 0) {
      await walletServices.rollbackDebit(
        customerUser._id,
        creditDebitedNow,
        booking._id,
        'Initial deposit payment failed - credit reversed'
      )
    }
    return {
      success: false,
      error: 'Deposit payment could not be captured.',
    }
  }

  // The customer, admin or an expiry job may have closed the booking while Stripe was charging
  const stillOpen = await Booking.findOneAndUpdate(
    { _id: booking._id, status: booking.status },
    {
      $set: {
        status: BOOKING_STATUS.CONFIRMED,
        platformCreditApplied: breakdown.platformCreditApplied,
        discountAmount: breakdown.discountAmount,
        'initialPayment.status': PAYMENT_STAGE_STATUS.CAPTURED,
        'initialPayment.amount': breakdown.initialDepositAmount,
        'initialPayment.stripePaymentIntentId': stripePaymentIntentId || null,
        'initialPayment.paidAt': new Date(),
        'balancePayment.amount': breakdown.balanceDueAmount,
      },
    }
  )
  if (!stillOpen) {
    if (stripePaymentIntentId) {
      await stripe.refunds.create(
        { payment_intent: stripePaymentIntentId },
        { idempotencyKey: `closed-deposit-${stripePaymentIntentId}` }
      )
    }
    if (creditDebitedNow > 0) {
      await walletServices.rollbackDebit(
        customerUser._id,
        creditDebitedNow,
        booking._id,
        'Initial deposit payment failed - credit reversed'
      )
    }
    return {
      success: false,
      closed: true,
      error:
        'This booking was cancelled or expired while the payment was processing. Any charge has been refunded.',
    }
  }

  // 5. The deposit is taken: the promo use is now spent
  promoHold.promoId = undefined
  if (promoDoc && breakdown.discountAmount > 0) {
    await PromoCodeUsage.updateOne(
      { promoCode: promoDoc._id, user: customerUser._id },
      {
        $set: {
          booking: booking._id,
          discountAmount: breakdown.discountAmount,
        },
      },
      { upsert: true }
    )
  }

  // Less credit used than reserved (card minimum): give the difference back
  const unusedCredit = round2(reservedCredit - breakdown.platformCreditApplied)
  if (reservedCredit > 0 && unusedCredit > 0) {
    await walletServices.rollbackDebit(
      customerUser._id,
      unusedCredit,
      undefined,
      `Unused platform credit returned for booking #${booking.bookingNumber}`
    )
  }

  // The code no longer applies: drop it so a later cancel cannot give back a use it never took
  if (booking.promoCode && !(breakdown.discountAmount > 0)) {
    await PromoCodeUsage.deleteOne({
      promoCode: booking.promoCode,
      user: customerUser._id,
      booking: booking._id,
    })
    booking.promoCode = null
    booking.promoCodeText = null
  }

  // 6. Update Booking
  booking.status = BOOKING_STATUS.CONFIRMED
  booking.discountAmount = breakdown.discountAmount
  booking.platformCreditApplied = breakdown.platformCreditApplied
  booking.totalBookingPrice = breakdown.totalBookingPrice
  booking.initialPayment.amount = breakdown.initialDepositAmount
  booking.initialPayment.status = PAYMENT_STAGE_STATUS.CAPTURED
  booking.initialPayment.stripePaymentIntentId = stripePaymentIntentId || null
  booking.initialPayment.paidAt = new Date()
  booking.balancePayment.amount = breakdown.balanceDueAmount
  if (breakdown.balanceDueAmount === 0) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.CAPTURED
    booking.balancePayment.paidAt = new Date()
  }
  if (stripeCustomerId) {
    booking.stripeCustomerId = stripeCustomerId
  }
  if (effectivePaymentMethodId) {
    booking.stripePaymentMethodId = effectivePaymentMethodId
  }
  booking.platformCommissionPercentage = breakdown.platformCommissionPercentage
  booking.platformCommissionAmount = breakdown.platformCommissionAmount
  booking.platformCommissionGst = breakdown.platformCommissionGst
  booking.stripeInitialFee = breakdown.stripeInitialFee
  booking.stripeBalanceFee = breakdown.stripeBalanceFee
  booking.artistNetPayout = breakdown.artistNetPayout

  await booking.save()

  // 7. Issue Stripe Tax Invoice ONLY after payment succeeds
  await issueCustomerStripeInvoice(booking)

  // 7b. Generate or update Customer Custom PDF invoice
  try {
    const generatedPdfUrl = await generateAndSaveBookingCustomPdf(booking._id.toString())
    if (generatedPdfUrl) {
      booking.customPdf = generatedPdfUrl
    }
  } catch (pdfErr) {
    logger.warn('[Custom PDF] Failed to generate custom invoice PDF after booking acceptance:', pdfErr)
  }

  // 8. Create PaymentTransaction audit record
  const txnPayload: any = {
    transactionId: `TXN-${booking.bookingNumber}-01`,
    booking: booking._id,
    bookingGroupId: booking.bookingGroupId,
    user: customerUser._id,
    artist: artistId,
    type: PAYMENT_TRANSACTION_TYPE.INITIAL_20,
    gateway:
      breakdown.platformCreditApplied > 0 ? PAYMENT_GATEWAY.MIXED : PAYMENT_GATEWAY.STRIPE_CONNECT,
    status: PAYMENT_STATUS.SUCCEEDED,
    currency: 'AUD',
    amount: breakdown.initialDepositAmount,
    platformCreditUsed: breakdown.platformCreditApplied,
    marketplaceFee: breakdown.platformCommissionAmount,
    marketplaceFeeGst: breakdown.platformCommissionGst,
    stripeFeeBorne: breakdown.stripeInitialFee,
    artistNetShare: 0,
  }
  if (stripePaymentIntentId) {
    txnPayload.stripePaymentIntentId = stripePaymentIntentId
  }
  try {
    await PaymentTransaction.findOneAndUpdate(
      {
        $or: [
          ...(stripePaymentIntentId ? [{ stripePaymentIntentId }] : []),
          { transactionId: `TXN-${booking.bookingNumber}-01` },
          { booking: booking._id, type: PAYMENT_TRANSACTION_TYPE.INITIAL_20 },
        ],
      },
      { $set: txnPayload },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
  } catch (txnErr: any) {
    logger.warn(`[PaymentTransaction] Deposit audit record upsert notice: ${txnErr?.message}`)
  }

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.CONFIRMED,
    milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
    title: 'Deposit Paid',
    description: 'You paid 20% deposit',
    customerTitle: 'Deposit Paid',
    customerDescription: 'You paid 20% deposit',
    performedBy: customerUser._id,
    performedByRole: 'customer',
  })

  void sendBookingConfirmationEmail(booking)

  return {
    success: true,
    booking,
    clientSecret,
    breakdown,
  }
}

/**
 * Artist accepts a requested booking.
 * Automatically charges 20% deposit from the attached payment method (or customer default card).
 * If auto-payment succeeds: booking transitions directly to CONFIRMED.
 * If auto-payment fails: booking transitions to ACCEPTED with a 1-hour retry window for customer.
 */
const acceptBooking = async (user: IUser, bookingId: string) => {
  const lockKey = String(bookingId)
  if (acceptBookingLocks.has(lockKey)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Booking acceptance is already in progress. Please wait a moment.'
    )
  }

  const task = (async () => {
    const booking = await Booking.findById(bookingId).populate('service')
    if (!booking) {
      throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
    }

    const isArtist = booking.artist.toString() === user._id.toString()
    const isAdmin = user.role === 'admin' || user.role === 'super_admin'
    if (!isArtist && !isAdmin) {
      throw new AppError(httpStatus.FORBIDDEN, 'Only the assigned professional can accept this booking')
    }

    if (booking.source === 'quote') {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This is a quote request. Send a price with PATCH /quotes/:id/price instead of accepting it.'
      )
    }

    if (booking.status !== BOOKING_STATUS.REQUESTED) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Cannot accept booking with status '${booking.status}'`
      )
    }

    if (
      booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED ||
      booking.initialPayment?.status === PAYMENT_STAGE_STATUS.REFUNDED
    ) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Cannot accept booking with initial payment status '${booking.initialPayment.status}'`
      )
    }

    // 1. Edge Case: Validate that scheduled appointment time is in the future
    const appointmentDateTime = bookingStart(booking)
    const nowSydney = moment.tz('Australia/Sydney')
    if (appointmentDateTime.isSameOrBefore(nowSydney)) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Cannot accept a booking request whose scheduled appointment time has already arrived or passed'
      )
    }

    // 2. Edge Case: Check artist minNotice if configured
    const availability = await Availability.findOne({ user: booking.artist })
    const minNoticeHours = availability?.minNotice || 0
    if (
      minNoticeHours > 0 &&
      appointmentDateTime.isBefore(nowSydney.clone().add(minNoticeHours, 'hours'))
    ) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Cannot accept this booking as it is within your required advance notice window (${minNoticeHours} hours)`
      )
    }

    // 3. Edge Case: 24-Hour Acceptance Window Check
    const isPast24Hours = (booking as any).createdAt
      ? moment().diff(moment((booking as any).createdAt), 'hours', true) >= 24
      : false
    if (isPast24Hours) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This booking request has expired because it was not accepted within the 24-hour response window'
      )
    }

    // Edge Case: Schedule conflict & blocked dates check before accepting
    const conflict = await findArtistOverlap({
      artistId: booking.artist,
      start: bookingStart(booking),
      end: bookingStart(booking).add(booking.durationMinutes, 'minutes'),
      excludeId: booking._id,
      statuses: [BOOKING_STATUS.ACCEPTED, BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED],
    })
    if (conflict) {
      throw new AppError(
        httpStatus.CONFLICT,
        `You already have another confirmed booking (#${conflict.bookingNumber}) during this time slot (${conflict.startTime} - ${conflict.endTime})`
      )
    }

    await assertDateNotBlockedByArtist(
      booking.artist,
      bookingStart(booking)
        .tz(await getArtistTimezone(booking.artist))
        .format('YYYY-MM-DD'),
      'This time slot conflicts with your blocked schedule'
    )

    const customerId = (booking.customer as any)?._id || booking.customer
    const customerUser = await User.findById(customerId)
    if (!customerUser) {
      throw new AppError(httpStatus.NOT_FOUND, 'Client user not found')
    }

    // 1. Record professional acceptance in booking history
    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.ACCEPTED,
      milestone: BOOKING_TIMELINE_MILESTONE.ARTIST_ACCEPTED,
      title: 'Professional Accepted',
      description: 'Professional accepted the booking request.',
      performedBy: user._id,
      performedByRole: (user.role as any) || 'artist',
    })

    // 2. Attempt auto-charge 20% deposit
    const depositResult = await executeInitialDepositPayment({
      booking,
      customerUser,
      usePlatformCredit: Boolean(booking.usePlatformCredit),
    })

    if (depositResult.success) {
      // Payment succeeded! Booking is now CONFIRMED
      try {
        await Promise.all([
          notificationServices.sendNotification({
            recipient: booking.customer,
            sender: user._id,
            senderName: user.name,
            senderPicture: user.profileImage,
            title: 'Booking Confirmed',
            message: `${user.name} has accepted your booking #${booking.bookingNumber}. Your 20% deposit ($${depositResult.breakdown?.initialDepositAmount ?? booking.initialPayment.amount} AUD) was charged successfully and your appointment is confirmed.`,
            type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            actionUrl: `/bookings/${booking._id}`,
          }),
          notificationServices.sendNotification({
            recipient: (booking.artist as any)._id || booking.artist,
            title: 'Booking Confirmed',
            message: `Booking #${booking.bookingNumber} is confirmed! Client deposit ($${depositResult.breakdown?.initialDepositAmount ?? booking.initialPayment.amount} AUD) was charged successfully.`,
            type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
            bookingId: booking._id,
            bookingNumber: booking.bookingNumber,
            actionUrl: `/bookings/${booking._id}`,
          }),
        ])
      } catch (notifErr) {
        logger.warn('[Booking Notification] Failed to notify parties of confirmed booking:', notifErr)
      }

      emitBookingStatusUpdate(depositResult.booking)

      return depositResult.booking
    }

    if (depositResult.closed) {
      throw new AppError(httpStatus.CONFLICT, depositResult.error as string)
    }

    // 3. Fallback: Payment failed or no payment method available
    // Transition booking to ACCEPTED with 1-hour retry window
    const stillRequested = await Booking.findOneAndUpdate(
      { _id: booking._id, status: BOOKING_STATUS.REQUESTED },
      { $set: { status: BOOKING_STATUS.ACCEPTED } }
    )
    if (!stillRequested) {
      throw new AppError(
        httpStatus.CONFLICT,
        'This booking was cancelled or expired while it was being accepted.'
      )
    }
    booking.status = BOOKING_STATUS.ACCEPTED
    booking.initialPayment.status = PAYMENT_STAGE_STATUS.FAILED
    booking.initialPayment.dueDate = moment().add(1, 'hour').toDate()
    await booking.save()

    // Record timeline entry for failed auto-charge
    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.ACCEPTED,
      milestone: 'payment_failed',
      title: 'Deposit Auto-Payment Failed',
      description: `Auto-charge failed: ${depositResult.error || 'Payment declined'}. 1-hour retry window started.`,
      performedBy: user._id,
      performedByRole: 'system',
      customerTitle: 'Deposit Payment Failed',
      customerDescription: 'Automatic deposit charge failed. Please update payment method within 1 hour.',
      artistTitle: 'Deposit Auto-Payment Failed',
      artistDescription: 'Client deposit auto-charge failed. 1-hour payment window started.',
    })

    // Notify customer with action required and inform artist of payment wait
    try {
      await Promise.all([
        notificationServices.sendNotification({
          recipient: booking.customer,
          sender: user._id,
          senderName: user.name,
          senderPicture: user.profileImage,
          title: 'Action Required: Deposit Payment Failed',
          message: `${user.name} has accepted your booking #${booking.bookingNumber}, but the automatic deposit payment could not be processed (${depositResult.error || 'Payment declined'}). Please update your payment method and complete payment within 1 hour to secure your appointment.`,
          type: NOTIFICATION_TYPE.BOOKING_ACCEPTED,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
        notificationServices.sendNotification({
          recipient: (booking.artist as any)._id || booking.artist,
          title: 'Booking Accepted (Awaiting Payment)',
          message: `You accepted booking #${booking.bookingNumber}, but the client deposit auto-payment could not be captured. A 1-hour retry window was given to the client.`,
          type: NOTIFICATION_TYPE.BOOKING_ACCEPTED,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
      ])
    } catch (notifErr) {
      logger.warn('[Booking Notification] Failed to notify parties of payment failure:', notifErr)
    }

    emitBookingStatusUpdate(booking)

    return booking
  })()

  acceptBookingLocks.set(lockKey, task)
  try {
    return await task
  } finally {
    acceptBookingLocks.delete(lockKey)
  }
}

/**
 * Customer confirms booking payment (20% deposit) after artist has accepted the requested booking
 */
const depositPaymentLocks = new Set<string>()

const confirmBookingPayment = async (
  user: IUser,
  bookingId: string,
  input: { paymentMethodId?: string; usePlatformCredit?: boolean }
) => {
  if (depositPaymentLocks.has(bookingId)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This payment is already being processed')
  }
  depositPaymentLocks.add(bookingId)
  try {
    return await confirmBookingPaymentUnlocked(user, bookingId, input)
  } finally {
    depositPaymentLocks.delete(bookingId)
  }
}

const confirmBookingPaymentUnlocked = async (
  user: IUser,
  bookingId: string,
  input: { paymentMethodId?: string; usePlatformCredit?: boolean }
) => {
  const booking = await Booking.findById(bookingId).populate('service')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  if (booking.customer.toString() !== user._id.toString()) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not authorized to confirm this booking')
  }

  const isPayable =
    booking.status === BOOKING_STATUS.ACCEPTED ||
    (booking.status === BOOKING_STATUS.RESCHEDULED &&
      booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED)

  if (!isPayable) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot confirm payment for booking with status '${booking.status}'. Booking must be accepted by professional first.`
    )
  }

  if (booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Initial deposit has already been paid for this booking.'
    )
  }

  if (booking.initialPayment?.status === PAYMENT_STAGE_STATUS.REFUNDED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Cannot confirm payment for a booking whose deposit has already been refunded.'
    )
  }

  if (
    booking.status === BOOKING_STATUS.ACCEPTED &&
    booking.initialPayment?.dueDate &&
    moment().isAfter(moment(booking.initialPayment.dueDate))
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The 1-hour payment window for this booking has expired. Please submit a new booking request.'
    )
  }

  const depositResult = await executeInitialDepositPayment({
    booking,
    customerUser: user,
    paymentMethodId: input.paymentMethodId,
    usePlatformCredit: input.usePlatformCredit,
  })

  if (!depositResult.success) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Payment failed: ${depositResult.error || 'Card declined'}`
    )
  }

  try {
    await Promise.all([
      notificationServices.sendNotification({
        recipient: (booking.artist as any)._id || booking.artist,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Booking Confirmed',
        message: `${user.name} has paid the deposit for booking #${booking.bookingNumber}. The appointment is confirmed.`,
        type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notificationServices.sendNotification({
        recipient: (booking.customer as any)._id || booking.customer,
        title: 'Deposit Paid & Confirmed',
        message: `Your deposit payment for booking #${booking.bookingNumber} was successful. The appointment is confirmed!`,
        type: NOTIFICATION_TYPE.BOOKING_CONFIRMED,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of confirmed booking payment:', notifErr)
  }

  emitBookingStatusUpdate(depositResult.booking)

  return {
    booking: depositResult.booking,
    clientSecret: depositResult.clientSecret,
    breakdown: depositResult.breakdown,
  }
}



/**
 * Artist declines a booking request
 */
const declineBooking = async (user: IUser, bookingId: string, reason?: string) => {
  const booking = await Booking.findById(bookingId)
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isArtist = booking.artist.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the assigned professional can decline this booking')
  }

  if (booking.status !== BOOKING_STATUS.REQUESTED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot decline booking with status '${booking.status}'. Only requested bookings can be declined.`
    )
  }

  if (!reason || !reason.trim()) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'A valid decline reason is required to decline this booking request'
    )
  }

  // Only one of two taps, or the tap and the expiry job, may restore the credit
  const claimed = await Booking.findOneAndUpdate(
    { _id: booking._id, status: BOOKING_STATUS.REQUESTED },
    { $set: { status: BOOKING_STATUS.DECLINED } }
  )
  if (!claimed) {
    throw new AppError(httpStatus.CONFLICT, 'This booking request has already been handled')
  }

  const trimmedReason = reason.trim()
  closeUnacceptedQuote(booking, trimmedReason)
  booking.status = BOOKING_STATUS.DECLINED
  booking.cancellationReason = trimmedReason
  booking.cancelledAt = new Date()
  booking.cancelledBy = user._id as any
  booking.cancelledByRole = isAdmin && !isArtist ? 'admin' : 'artist'

  const wasInitialCaptured = booking.initialPayment.status === PAYMENT_STAGE_STATUS.CAPTURED

  // Full refund of customer initial deposit if captured
  if (wasInitialCaptured) {
    if (booking.initialPayment.stripePaymentIntentId) {
      try {
        await stripe.refunds.create({
          payment_intent: booking.initialPayment.stripePaymentIntentId,
          reason: 'requested_by_customer',
        })
      } catch (refundErr: any) {
        logger.error(`[Decline Booking] Stripe refund error: ${refundErr?.message}`)
      }
    }
    booking.initialPayment.status = PAYMENT_STAGE_STATUS.REFUNDED
  }

  // Restore customer platform credits if used
  if (booking.platformCreditApplied > 0) {
    await walletServices.creditUserWallet({
      userId: booking.customer as any,
      amount: booking.platformCreditApplied,
      source: WALLET_SOURCE.BOOKING_ROLLBACK,
      bookingId: booking._id,
      bookingGroupId: booking.bookingGroupId,
      description: `Booking #${booking.bookingNumber} declined by professional - platform credit restored`,
    })
  }

  // Restore promo code usage count only if it was incremented on deposit capture
  await releaseBookingPromo(booking, wasInitialCaptured)

  await booking.save()

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.DECLINED,
    milestone: BOOKING_TIMELINE_MILESTONE.DECLINED,
    title: 'Booking Declined',
    description: `Booking declined by ${isAdmin && !isArtist ? 'admin' : 'professional'}: ${trimmedReason}`,
    performedBy: user._id,
    performedByRole: (user.role as any) || 'artist',
    note: trimmedReason,
  })

  // Notify customer
  try {
    await notificationServices.sendNotification({
      recipient: booking.customer,
      sender: user._id,
      senderName: user.name,
      senderPicture: user.profileImage,
      title: 'Booking Declined',
      message: `${user.name} could not accept booking #${booking.bookingNumber}. Reason: ${trimmedReason}`,
      type: NOTIFICATION_TYPE.BOOKING_DECLINED,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      actionUrl: `/bookings/${booking._id}`,
    })
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify customer:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return booking
}

/**
 * Artist completes a service (proof photos, products used, working time, notes, signature)
 */
const completeBooking = async (
  user: IUser,
  bookingId: string,
  payload: any,
  files?: Express.Multer.File[]
) => {
  const booking = await Booking.findById(bookingId).populate('service').populate('services')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isArtist = booking.artist.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the assigned professional can complete this booking')
  }

  const canComplete =
    booking.status === BOOKING_STATUS.CONFIRMED ||
    booking.status === BOOKING_STATUS.RESCHEDULED

  if (!canComplete) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot complete booking with status '${booking.status}'. Service must be confirmed.`
    )
  }

  // Appointment date & time validation: Service cannot be completed before scheduled commencement
  if (booking.bookingDate && booking.startTime) {
    const appointmentDateStr = moment(booking.bookingDate).format('YYYY-MM-DD')
    const appointmentDateTime = bookingStart(booking)
    const nowSydney = moment.tz('Australia/Sydney')
    if (appointmentDateTime.isValid() && nowSydney.isBefore(appointmentDateTime)) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Cannot complete booking before scheduled appointment time (${appointmentDateStr} ${booking.startTime} ${appointmentDateTime.tz()?.split('/')[1]?.replace('_', ' ')} time).`
      )
    }
  }

  assertFullPaymentCaptured(booking, 'complete booking')

  let proofPhotoUrls: string[] = []
  if (files && files.length > 0) {
    const uploaded = await uploadMultipleFileToS3(files, AWS_FOLDER_NAMES.ProofPhotos)
    proofPhotoUrls = uploaded.map((u) => u.url).filter((url): url is string => Boolean(url))
  }

  let finalPayload = payload
  if (typeof payload?.data === 'string') {
    try {
      finalPayload = JSON.parse(payload.data)
    } catch (e) {
      // safe fallback
    }
  }

  const serviceName =
    Array.isArray((booking as any).services) && (booking as any).services.length > 0
      ? (booking as any).services.map((s: any) => s.name).join(', ')
      : (booking.service as any)?.name || 'Beauty Service'

  booking.completionDetails = {
    servicesPerformed: finalPayload.servicesPerformed || serviceName,
    productsUsed: finalPayload.productsUsed || null,
    totalWorkingTime: finalPayload.totalWorkingTime || `${booking.durationMinutes} mins`,
    specialNotes: finalPayload.specialNotes || null,
    proofPhotos:
      proofPhotoUrls.length > 0 ? proofPhotoUrls : booking.completionDetails?.proofPhotos || [],
    customerSignature:
      finalPayload.customerSignature || booking.completionDetails?.customerSignature || null,
    completedAt: new Date(),
    signedAt: booking.completionDetails?.signedAt || null,
  }

  booking.status = BOOKING_STATUS.COMPLETED
  closePendingReschedule(booking)
  await booking.save()

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: BOOKING_STATUS.COMPLETED,
    milestone: BOOKING_TIMELINE_MILESTONE.SERVICE_COMPLETED,
    title: 'Service Completed',
    description: 'Professional completed service and uploaded proof',
    performedBy: user._id,
    performedByRole: (user.role as any) || 'artist',
    metadata: {
      servicesPerformed: finalPayload.servicesPerformed,
      totalWorkingTime: finalPayload.totalWorkingTime,
      proofPhotosCount: proofPhotoUrls.length,
    },
  })

  // Notify customer with review prompt
  try {
    await notificationServices.sendNotification({
      recipient: booking.customer,
      sender: user._id,
      senderName: user.name,
      senderPicture: user.profileImage,
      title: 'Order complete',
      message: `Your order #${booking.bookingNumber} is complete. Give a short review!`,
      type: NOTIFICATION_TYPE.ORDER_COMPLETE,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      actionUrl: `/reviews/write?bookingId=${booking._id}`,
    })
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify customer:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  void sendProfessionalSummaryEmail(booking)

  return booking
}

/**
 * Customer signs for a booking service completion
 */
// Same lock as the advance release job, so both cannot send the advance
const customerSign = async (
  user: IUser,
  bookingId: string,
  payload: {
    customerSignature: string
  }
) => withQuoteLock(String(bookingId), () => customerSignUnlocked(user, bookingId, payload))

const customerSignUnlocked = async (
  user: IUser,
  bookingId: string,
  payload: {
    customerSignature: string
  }
) => {
  const booking = await Booking.findById(bookingId)
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isCustomer = booking.customer.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isCustomer && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the client can sign for this booking')
  }

  // Signing releases the payout, so the service must be marked completed first
  if (booking.status !== BOOKING_STATUS.COMPLETED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot sign a booking with status '${booking.status}'. The professional must complete the service first.`
    )
  }

  assertFullPaymentCaptured(booking, 'sign and release payout')

  if (!booking.completionDetails) {
    booking.completionDetails = {
      servicesPerformed: null,
      productsUsed: null,
      totalWorkingTime: null,
      specialNotes: null,
      proofPhotos: [],
      customerSignature: null,
      completedAt: null,
      signedAt: null,
    } as any
  }

  const wasAlreadySigned = Boolean(booking.completionDetails?.signedAt)
  booking.completionDetails!.customerSignature = payload.customerSignature
  booking.completionDetails!.signedAt = new Date()

  // Release held artist payout to Connected Account upon customer sign.
  // Quote bookings: the advance may already have been sent (release job), so pay only the rest.
  // If it has NOT been sent yet, this payout carries it and we mark it released so it is never paid twice.
  const advanceNet =
    booking.source === 'quote' && booking.advancePayment
      ? round2(Math.max(0, (booking.advancePayment.amount || 0) - (booking.stripeAdvanceFee || 0)))
      : 0
  const advanceAlreadySent = Boolean(booking.advancePayment?.releasedAt)
  const netPayout = round2(
    Math.max(0, (booking.artistNetPayout || 0) - (advanceAlreadySent ? advanceNet : 0))
  )
  if (booking.source === 'quote' && booking.advancePayment && !advanceAlreadySent) {
    booking.advancePayment.releasedAt = new Date()
  }
  const txnId = `TXN-${booking.bookingNumber}-SIGN-PAYOUT`
  const existingPayoutTxn = await PaymentTransaction.findOne({ transactionId: txnId })
  if (existingPayoutTxn?.status === PAYMENT_STATUS.SUCCEEDED || existingPayoutTxn?.stripeTransferId) {
    booking.completionDetails!.payoutTransferredAt =
      booking.completionDetails!.payoutTransferredAt || new Date()
  }

  if (!booking.completionDetails!.payoutTransferredAt && netPayout > 0) {
    let stripeTransferId: string | undefined
    let transferFailureReason: string | undefined
    const artistAccount = await Account.findOne({ user: booking.artist })
    if (artistAccount?.account) {
      try {
        const transfer = await transferArtistPayout({
          txnId: txnId,
          bookingId: booking._id.toString(),
          amount: netPayout,
          destination: artistAccount.account,
        })
        stripeTransferId = transfer.id
        booking.completionDetails!.payoutTransferredAt = new Date()
        logger.info(
          `[Customer Sign Payout] Released $${netPayout} AUD to artist ${booking.artist} for booking ${booking.bookingNumber}`
        )
      } catch (err: any) {
        if (err?.message?.includes('service agreement') && configs.nodeEnv !== 'production') {
          booking.completionDetails!.payoutTransferredAt = new Date()
          logger.warn(
            `[Customer Sign Payout Sandbox Bypass] Cross-border US->AU transfer skipped in ${configs.nodeEnv} mode (Platform is US, Artist is AU 'full' agreement). Recorded payout of $${netPayout} AUD for testing.`
          )
        } else {
          transferFailureReason = err?.message || 'Professional payout transfer pending available balance'
          logger.warn(
            `[Customer Sign Payout Queued] Transfer pending for booking ${booking.bookingNumber}: ${transferFailureReason}`
          )
        }
      }
    } else {
      transferFailureReason = 'Professional Stripe Connected Account not found'
    }

    const isTransferred = Boolean(booking.completionDetails!.payoutTransferredAt)
    await PaymentTransaction.findOneAndUpdate(
      { transactionId: txnId },
      {
        $set: {
          status: isTransferred ? PAYMENT_STATUS.SUCCEEDED : PAYMENT_STATUS.PENDING,
          ...(stripeTransferId ? { stripeTransferId } : {}),
          failureReason: isTransferred ? null : transferFailureReason,
          artistNetShare: netPayout,
        },
        $setOnInsert: {
          transactionId: txnId,
          booking: booking._id,
          bookingGroupId: `GRP-${booking.bookingNumber}`,
          user: booking.customer,
          artist: booking.artist,
          type: PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          currency: 'AUD',
          amount: booking.totalBookingPrice || booking.grossAmount || 0,
          marketplaceFee: booking.platformCommissionAmount || 0,
          marketplaceFeeGst: booking.platformCommissionGst || 0,
          stripeFeeBorne: booking.stripeBalanceFee || 0,
        },
      },
      { upsert: true, new: true }
    )
  }

  await booking.save()

  if (!wasAlreadySigned) {
    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      milestone: BOOKING_TIMELINE_MILESTONE.BOOKING_CLOSED,
      title: 'Booking Closed',
      description: 'Client verified and signed off on completed service',
      performedBy: user._id,
      performedByRole: 'customer',
    })

    try {
      await Promise.all([
        notificationServices.sendNotification({
          recipient: (booking.artist as any)._id || booking.artist,
          sender: user._id,
          senderName: user.name,
          senderPicture: user.profileImage,
          title: 'Client Signed Off',
          message: `Client verified and signed off on booking #${booking.bookingNumber}. ${
            booking.completionDetails!.payoutTransferredAt
              ? 'Your payout has been released.'
              : netPayout > 0
                ? `Your payout of $${netPayout} AUD is pending and will be sent automatically.`
                : 'No further payout is due for this booking.'
          }`,
          type: NOTIFICATION_TYPE.ORDER_COMPLETE,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
        notificationServices.sendNotification({
          recipient: (booking.customer as any)._id || booking.customer,
          title: 'Service Signed Off',
          message: `Thank you for verifying and signing off on booking #${booking.bookingNumber}. We hope you enjoyed your service!`,
          type: NOTIFICATION_TYPE.ORDER_COMPLETE,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
      ])
    } catch (notifErr) {
      logger.warn('[Booking Notification] Failed to notify parties of customer signature:', notifErr)
    }
  }

  emitBookingStatusUpdate(booking)

  return booking
}

/**
 * Customer or Artist requests to reschedule a booking
 */
const requestReschedule = async (
  user: IUser,
  bookingId: string,
  payload: {
    newDate: string
    newStartTime: string
    reason: string
    message?: string
  }
) => {
  const booking = await Booking.findById(bookingId)
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isCustomer = booking.customer.toString() === user._id.toString()
  const isArtist = booking.artist.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (!isCustomer && !isArtist && !isAdmin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to reschedule this booking')
  }

  const allowedRescheduleStatuses = [
    BOOKING_STATUS.REQUESTED,
    BOOKING_STATUS.ACCEPTED,
    BOOKING_STATUS.CONFIRMED,
    BOOKING_STATUS.RESCHEDULED,
  ]

  if (!allowedRescheduleStatuses.includes(booking.status as any)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot reschedule a booking that is '${booking.status}'. Rescheduling is only allowed before service starts.`
    )
  }

  if (booking.source === 'quote' && booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A quote can be rescheduled only after it is accepted')
  }
  assertNotRefundedOrFailedPayment(booking, 'reschedule booking')

  const timezone = booking.timezone || BUSINESS_TIMEZONE
  const currentApptDateTime = bookingStart(booking)
  if (moment().isAfter(currentApptDateTime)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Cannot reschedule an appointment that has already passed or started'
    )
  }

  if (booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Cannot request reschedule: Initial deposit payment must be confirmed first.'
    )
  }

  if (isCustomer && !isAdmin) {
    const hoursUntilAppointment = currentApptDateTime.diff(moment(), 'hours', true)
    if (hoursUntilAppointment < 2) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Clients cannot request a reschedule within 2 hours of the scheduled appointment time.'
      )
    }
  }

  const requestedDateMoment = moment(payload.newDate, 'YYYY-MM-DD').startOf('day')
  if (payload.newDate < moment().tz(timezone).format('YYYY-MM-DD')) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Rescheduled date cannot be in the past')
  }
  const requestedDate = toStoredDate(payload.newDate)

  const startMoment = moment(payload.newStartTime.trim(), [
    'HH:mm',
    'hh:mm A',
    'h:mm A',
    'hh:mma',
    'h:mma',
  ])
  if (!startMoment.isValid()) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Invalid newStartTime format. Use AM/PM format (e.g. 10:00 AM) or HH:mm'
    )
  }
  const normalizedNewStartTime = startMoment.format('HH:mm')
  const newEndTime = startMoment.clone().add(booking.durationMinutes, 'minutes').format('HH:mm')

  const newApptDateTime = parseInZone(payload.newDate, normalizedNewStartTime, timezone)
  if (newApptDateTime.isBefore(moment())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Rescheduled date and time cannot be in the past')
  }

  // 1. Cannot reschedule to the exact same appointment date and time as currently scheduled
  const currentScheduledDate = moment(booking.bookingDate).format('YYYY-MM-DD')
  if (currentScheduledDate === payload.newDate && booking.startTime === normalizedNewStartTime) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The requested reschedule date and time is identical to the current scheduled appointment.'
    )
  }

  // 2. Cannot send duplicate reschedule request if one is already pending for this same date and time
  if (booking.rescheduleRequest && booking.rescheduleRequest.status === 'pending') {
    const existingRescheduleDate = moment(booking.rescheduleRequest.newDate).format('YYYY-MM-DD')
    if (
      existingRescheduleDate === payload.newDate &&
      booking.rescheduleRequest.newStartTime === normalizedNewStartTime
    ) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'A reschedule request for this exact date and time is already pending response.'
      )
    }
  }

  // The new time in the artist's own zone, for blocked dates and working hours.
  const newApptEnd = newApptDateTime.clone().add(booking.durationMinutes, 'minutes')
  const artistTimezone = await getArtistTimezone(booking.artist)
  const artistStart = newApptDateTime.clone().tz(artistTimezone)
  const artistDate = artistStart.format('YYYY-MM-DD')
  const artistStartTime = artistStart.format('HH:mm')
  const artistEndTime = newApptEnd.clone().tz(artistTimezone).format('HH:mm')

  // 3. Artist Blocked Date check
  await assertDateNotBlockedByArtist(booking.artist, artistDate)

  // 4. Artist Weekly Working Hours, Breaks, Vacation & Limit checks
  const availability = await Availability.findOne({ user: booking.artist })
  if (availability) {
    // Vacation check
    if (
      availability.isVacationEnabled &&
      availability.vacationStartDate &&
      availability.vacationEndDate
    ) {
      const vStart = moment(availability.vacationStartDate).format('YYYY-MM-DD')
      const vEnd = moment(availability.vacationEndDate).format('YYYY-MM-DD')
      if (artistDate >= vStart && artistDate <= vEnd) {
        throw new AppError(
          httpStatus.CONFLICT,
          availability.vacationMessage || 'The professional is currently on vacation during this date.'
        )
      }
    }

    // Working day check
    const dayNameMapping: Record<number, string> = {
      0: 'sunday',
      1: 'monday',
      2: 'tuesday',
      3: 'wednesday',
      4: 'thursday',
      5: 'friday',
      6: 'saturday',
    }
    const dayName = dayNameMapping[artistStart.day()] as keyof typeof availability.weeklySchedule
    const daySchedule = availability.weeklySchedule?.[dayName]

    if (!daySchedule || !daySchedule.isWorkingDay || !daySchedule.startTime || !daySchedule.endTime) {
      throw new AppError(
        httpStatus.CONFLICT,
        'The professional does not have working hours scheduled on this day of the week.'
      )
    }

    // Working hours bounds check
    if (artistStartTime < daySchedule.startTime || artistEndTime > daySchedule.endTime) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Requested slot is outside the professional's working hours (${daySchedule.startTime} - ${daySchedule.endTime}).`
      )
    }

    // Break time overlap check
    if (daySchedule.breakTimes && daySchedule.breakTimes.length > 0) {
      for (const b of daySchedule.breakTimes) {
        if (b.startTime && b.endTime) {
          if (b.startTime < artistEndTime && b.endTime > artistStartTime) {
            throw new AppError(
              httpStatus.CONFLICT,
              `Requested slot overlaps with the professional's scheduled break (${b.startTime} - ${b.endTime}).`
            )
          }
        }
      }
    }

    // Daily maximum booking limit check
    if (availability.maxBookingPerDay) {
      const dailyCount = await countArtistBookingsOn({
        artistId: booking.artist,
        dateStr: artistDate,
        artistTimezone,
        excludeId: booking._id,
      })
      if (dailyCount >= availability.maxBookingPerDay) {
        throw new AppError(
          httpStatus.CONFLICT,
          `The professional has already reached the maximum booking limit (${availability.maxBookingPerDay} bookings) for this day.`
        )
      }
    }
  }

  // 5. Conflicting booking check (any active booking on the artist's schedule)
  const conflict = await findArtistOverlap({
    artistId: booking.artist,
    start: newApptDateTime,
    end: newApptEnd,
    excludeId: booking._id,
  })

  if (conflict) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The professional already has another booking during this requested time slot.'
    )
  }

  // 6. Conflicting pending reschedule request on another booking
  const pendingReschedules = await Booking.find({
    _id: { $ne: booking._id },
    artist: booking.artist,
    status: { $nin: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] },
    'rescheduleRequest.status': 'pending',
    'rescheduleRequest.newDate': {
      $gte: moment(requestedDate).subtract(1, 'day').toDate(),
      $lte: moment(requestedDate).add(1, 'day').toDate(),
    },
  })
  const pendingRescheduleConflict = pendingReschedules.some((other) => {
    const request = other.rescheduleRequest!
    const start = parseInZone(
      moment(request.newDate).format('YYYY-MM-DD'),
      request.newStartTime,
      other.timezone || BUSINESS_TIMEZONE
    )
    const end = start.clone().add(other.durationMinutes, 'minutes')
    return start.isBefore(newApptEnd) && end.isAfter(newApptDateTime)
  })

  if (pendingRescheduleConflict) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Another booking already has a pending reschedule request during this requested time slot.'
    )
  }

  const requestedByRole = isArtist ? 'artist' : 'customer'

  booking.rescheduleRequest = {
    requestedBy: user._id as any,
    requestedByRole,
    newDate: requestedDate,
    newStartTime: normalizedNewStartTime,
    newEndTime,
    reason: payload.reason,
    message: payload.message || null,
    status: 'pending',
    createdAt: new Date(),
    respondedAt: null,
    declineReason: null,
  }

  await booking.save()

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.RESCHEDULED,
    title: 'Reschedule Requested',
    description: `Reschedule requested to ${payload.newDate} at ${normalizedNewStartTime}`,
    performedBy: user._id,
    performedByRole: isArtist ? 'artist' : isCustomer ? 'customer' : 'admin',
    metadata: { newDate: payload.newDate, newStartTime: normalizedNewStartTime },
  })

  // Notify opponent
  try {
    const opponentId = isArtist ? booking.customer : booking.artist
    await notificationServices.sendNotification({
      recipient: opponentId,
      sender: user._id,
      senderName: user.name,
      senderPicture: user.profileImage,
      title: 'Reschedule Requested',
      message: `${user.name} requested to reschedule booking #${booking.bookingNumber} to ${payload.newDate} at ${normalizedNewStartTime}`,
      type: NOTIFICATION_TYPE.BOOKING_RESCHEDULED,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber,
      actionUrl: `/bookings/${booking._id}`,
    })
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify opponent of reschedule request:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return booking
}

/**
 * Opposite party responds to a reschedule request (accept or decline)
 */
const respondReschedule = async (
  user: IUser,
  bookingId: string,
  payload: {
    action: 'accept' | 'decline'
    declineReason?: string
  }
) => {
  const booking = await Booking.findById(bookingId)
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  if (!booking.rescheduleRequest || booking.rescheduleRequest.status !== 'pending') {
    throw new AppError(httpStatus.BAD_REQUEST, 'No pending reschedule request on this booking')
  }

  const allowedRescheduleStatuses = [
    BOOKING_STATUS.REQUESTED,
    BOOKING_STATUS.ACCEPTED,
    BOOKING_STATUS.CONFIRMED,
    BOOKING_STATUS.RESCHEDULED,
  ]
  if (!allowedRescheduleStatuses.includes(booking.status as any)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot respond to reschedule request for a booking with status '${booking.status}'`
    )
  }

  if (booking.source === 'quote' && booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A quote can be rescheduled only after it is accepted')
  }
  assertNotRefundedOrFailedPayment(booking, 'respond to reschedule')

  // Check if reschedule request has expired (24-hour response window or <= 2 hours before appointment)
  const nowSydney = moment.tz('Australia/Sydney')
  const requestCreatedAt = booking.rescheduleRequest.createdAt || (booking as any).updatedAt
  const isPast24Hours = requestCreatedAt
    ? moment().diff(moment(requestCreatedAt), 'hours', true) >= 24
    : false

  const apptDateTime = bookingStart(booking)
  const hoursUntilAppt = apptDateTime.diff(nowSydney, 'hours', true)
  const isWithin2Hours = hoursUntilAppt <= 2

  if (isPast24Hours || isWithin2Hours) {
    const expireReason = isWithin2Hours
      ? 'Expired: Reschedule window closed as appointment is within 2 hours'
      : 'Expired: Reschedule request was not accepted within the 24-hour response window'

    booking.rescheduleRequest.status = 'expired'
    booking.rescheduleRequest.respondedAt = new Date()
    booking.rescheduleRequest.declineReason = expireReason
    await booking.save()
    await recordBookingHistory({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      milestone: BOOKING_TIMELINE_MILESTONE.RESCHEDULED,
      title: 'Reschedule Request Expired',
      description: `${expireReason}. The original appointment remains in place.`,
      performedByRole: 'system',
    })

    throw new AppError(
      httpStatus.BAD_REQUEST,
      isWithin2Hours
        ? 'Cannot respond to reschedule request: The reschedule window has closed (less than 2 hours before the scheduled appointment).'
        : 'Cannot respond to reschedule request: This request has expired because it was not answered within the 24-hour response window.'
    )
  }

  const isCustomer = booking.customer.toString() === user._id.toString()
  const isArtist = booking.artist.toString() === user._id.toString()
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'

  if (booking.rescheduleRequest.requestedByRole === 'customer') {
    if (!isArtist && !isAdmin) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Only the professional can respond to a client reschedule request'
      )
    }
  } else if (booking.rescheduleRequest.requestedByRole === 'artist') {
    if (!isCustomer && !isAdmin) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Only the client can respond to a professional reschedule request'
      )
    }
  }

  if (payload.action === 'accept') {
    // Re-verify slot availability to prevent race conditions or intervening bookings
    const newStart = parseInZone(
      moment(booking.rescheduleRequest.newDate).format('YYYY-MM-DD'),
      booking.rescheduleRequest.newStartTime,
      booking.timezone || BUSINESS_TIMEZONE
    )
    const conflict = await findArtistOverlap({
      artistId: booking.artist,
      start: newStart,
      end: newStart.clone().add(booking.durationMinutes, 'minutes'),
      excludeId: booking._id,
    })

    if (conflict) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Cannot accept reschedule: The professional already has another booking during this time slot.'
      )
    }

    await assertDateNotBlockedByArtist(
      booking.artist,
      newStart.clone().tz(await getArtistTimezone(booking.artist)).format('YYYY-MM-DD'),
      'Cannot accept reschedule: This time slot conflicts with the professional blocked schedule.'
    )

    booking.bookingDate = booking.rescheduleRequest.newDate
    booking.startTime = booking.rescheduleRequest.newStartTime
    booking.endTime = booking.rescheduleRequest.newEndTime
    booking.status = BOOKING_STATUS.RESCHEDULED
    booking.isReminderSent = false
    booking.rescheduleRequest.status = 'accepted'
    booking.rescheduleRequest.respondedAt = new Date()

    // Recalculate 80% balance due date: 24 hours prior to rescheduled appointment
    const newAppointmentMoment = bookingStart(booking)
    booking.balancePayment.dueDate = newAppointmentMoment
      .clone()
      .subtract(booking.source === 'quote' ? QUOTE_BALANCE_DAYS_BEFORE * 24 : 24, 'hours')
      .toDate()
  } else {
    booking.rescheduleRequest.status = 'declined'
    booking.rescheduleRequest.respondedAt = new Date()
    booking.rescheduleRequest.declineReason = payload.declineReason || 'Reschedule request declined'
  }

  await booking.save()

  const accepted = payload.action === 'accept'
  const newDate = moment(booking.rescheduleRequest.newDate).format('YYYY-MM-DD')
  const newStartTime = booking.rescheduleRequest.newStartTime
  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.RESCHEDULED,
    title: accepted ? 'Reschedule Accepted' : 'Reschedule Declined',
    description: accepted
      ? `Reschedule accepted: the appointment is now ${newDate} at ${newStartTime}`
      : `Reschedule to ${newDate} at ${newStartTime} was declined`,
    performedBy: user._id,
    performedByRole: isArtist ? 'artist' : isCustomer ? 'customer' : 'admin',
    metadata: { newDate, newStartTime },
  })

  // Notify parties of reschedule decision
  try {
    const targetRecipients =
      isAdmin && !isCustomer && !isArtist
        ? [(booking.customer as any)._id || booking.customer, (booking.artist as any)._id || booking.artist]
        : [isCustomer ? (booking.artist as any)._id || booking.artist : (booking.customer as any)._id || booking.customer]

    await Promise.all(
      targetRecipients.map((recipientId) =>
        notificationServices.sendNotification({
          recipient: recipientId,
          sender: user._id,
          senderName: user.name,
          senderPicture: user.profileImage,
          title: payload.action === 'accept' ? 'Reschedule Accepted' : 'Reschedule Declined',
          message:
            payload.action === 'accept'
              ? `${user.name} accepted the reschedule request for booking #${booking.bookingNumber}`
              : `${user.name} declined the reschedule request for booking #${booking.bookingNumber}`,
          type: NOTIFICATION_TYPE.BOOKING_RESCHEDULED,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        })
      )
    )
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of reschedule decision:', notifErr)
  }

  emitBookingStatusUpdate(booking)

  return booking
}

/**
 * Artist inbox and daily summary metrics (Figma Artist/15.png)
 */
const getArtistInboxSummary = async (user: IUser) => {
  const artistId = new mongoose.Types.ObjectId(user._id.toString())
  const todayStart = moment().startOf('day').toDate()
  const todayEnd = moment().endOf('day').toDate()

  const [todayStats, pendingCount, acceptedCount, upcomingCount] = await Promise.all([
    Booking.aggregate([
      {
        $match: {
          artist: artistId,
          bookingDate: { $gte: todayStart, $lte: todayEnd },
        },
      },
      {
        $group: {
          _id: null,
          totalToday: { $sum: 1 },
          requestsCount: {
            $sum: {
              $cond: [{ $eq: ['$status', BOOKING_STATUS.REQUESTED] }, 1, 0],
            },
          },
          confirmedCount: {
            $sum: {
              $cond: [{ $eq: ['$status', BOOKING_STATUS.CONFIRMED] }, 1, 0],
            },
          },
          completedCount: {
            $sum: {
              $cond: [{ $eq: ['$status', BOOKING_STATUS.COMPLETED] }, 1, 0],
            },
          },
          earningsToday: {
            $sum: {
              $cond: [
                {
                  $in: ['$status', [BOOKING_STATUS.COMPLETED, BOOKING_STATUS.CONFIRMED]],
                },
                '$artistNetPayout',
                0,
              ],
            },
          },
        },
      },
    ]),
    Booking.countDocuments({
      artist: artistId,
      status: BOOKING_STATUS.REQUESTED,
    }),
    Booking.countDocuments({
      artist: artistId,
      status: BOOKING_STATUS.ACCEPTED,
    }),
    Booking.countDocuments({
      artist: artistId,
      bookingDate: { $gte: todayStart },
      status: {
        $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED],
      },
    }),
  ])

  const stats = todayStats[0] || {
    totalToday: 0,
    requestsCount: 0,
    confirmedCount: 0,
    completedCount: 0,
    earningsToday: 0,
  }

  return {
    today: {
      date: moment().format('YYYY-MM-DD'),
      totalBookings: stats.totalToday,
      requestsCount: stats.requestsCount,
      confirmedCount: stats.confirmedCount,
      completedCount: stats.completedCount,
      estimatedEarnings: Number((stats.earningsToday || 0).toFixed(2)),
    },
    allTime: {
      pendingRequestsCount: pendingCount,
      upcomingBookingsCount: upcomingCount,
    },
  }
}

/** The same records as any other balance capture: transaction, invoices, receipt, timeline. */
const recordNoShowBalanceCapture = async (booking: any) => {
  const intentId = booking.balancePayment.stripePaymentIntentId
  const transactionId = `TXN-${booking.bookingNumber}-02`
  const customerId = booking.customer?._id || booking.customer
  try {
    await PaymentTransaction.findOneAndUpdate(
      {
        $or: [
          ...(intentId ? [{ stripePaymentIntentId: intentId }] : []),
          { transactionId },
          { booking: booking._id, type: PAYMENT_TRANSACTION_TYPE.BALANCE_80 },
        ],
      },
      {
        $set: {
          transactionId,
          booking: booking._id,
          bookingGroupId: booking.bookingGroupId || `GRP-${booking.bookingNumber}`,
          user: customerId,
          artist: booking.artist?._id || booking.artist,
          type: PAYMENT_TRANSACTION_TYPE.BALANCE_80,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          status: PAYMENT_STATUS.SUCCEEDED,
          currency: 'AUD',
          amount: booking.balancePayment.amount,
          stripePaymentIntentId: intentId,
          marketplaceFee: 0,
          marketplaceFeeGst: 0,
          stripeFeeBorne: booking.stripeBalanceFee,
          artistNetShare: booking.artistNetPayout,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
  } catch (txnErr: any) {
    logger.warn(`[PaymentTransaction] No-show balance audit record notice: ${txnErr?.message}`)
  }

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
    title: 'Balance Payment Completed',
    description: `Remaining balance ($${booking.balancePayment.amount} AUD) charged with the no-show report`,
    performedByRole: 'system',
    metadata: { stripePaymentIntentId: intentId },
  })

  // The money is in: a failed document must not fail the report
  try {
    if (booking.stripeInvoiceId) {
      await stripe.invoices.pay(booking.stripeInvoiceId, { paid_out_of_band: true }).catch(() => null)
    }
    await issueArtistRctiStripeInvoice(booking)
    await generateAndSaveBookingCustomPdf(booking._id.toString())
    await generateAndSaveBalanceReceiptPdf(booking._id.toString())
  } catch (docErr: any) {
    logger.warn(`[No-Show] Balance documents for ${booking.bookingNumber} failed: ${docErr?.message}`)
  }
}

/**
 * Point 6 & 7: Artist reports Customer No-Show or Safety Refusal
 */
const reportCustomerNoShow = async (
  user: IUser,
  bookingId: string,
  payload: { reason?: string; isSafetyConcern?: boolean } = {}
) =>
  withBookingLock(bookingId, () => reportCustomerNoShowUnlocked(user, bookingId, payload))

const reportCustomerNoShowUnlocked = async (
  user: IUser,
  bookingId: string,
  payload: { reason?: string; isSafetyConcern?: boolean } = {}
) => {
  const booking = await Booking.findById(bookingId).populate('artist customer')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const isArtist = booking.artist._id.toString() === user._id.toString()
  if (!isArtist) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only the assigned professional can report a client no-show'
    )
  }

  const canReportNoShow =
    booking.status === BOOKING_STATUS.CONFIRMED ||
    booking.status === BOOKING_STATUS.RESCHEDULED

  if (!canReportNoShow) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot report no-show for a booking in '${booking.status}' status`
    )
  }

  if (booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Cannot report no-show: Initial deposit payment has not been captured.'
    )
  }

  const appointmentDateTime = bookingStart(booking)
  if (moment().isBefore(appointmentDateTime.clone().add(15, 'minutes'))) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Client no-show can only be reported after 15 minutes past the scheduled appointment start time'
    )
  }

  // Attempt to capture remaining 80% balance if still pending. The claim stops a second tap
  // or the auto charge from charging it again.
  const claimedBalance =
    booking.balancePayment.status === PAYMENT_STAGE_STATUS.PENDING &&
    booking.stripePaymentMethodId &&
    booking.balancePayment.amount > 0
      ? await Booking.findOneAndUpdate(
          { _id: booking._id, 'balancePayment.status': PAYMENT_STAGE_STATUS.PENDING },
          {
            $set: {
              'balancePayment.status': PAYMENT_STAGE_STATUS.PROCESSING,
              'balancePayment.paidAt': new Date(),
            },
          },
          { new: true }
        )
      : null

  if (claimedBalance) {
    booking.balancePayment.status = PAYMENT_STAGE_STATUS.PROCESSING
    booking.balancePayment.paidAt = claimedBalance.balancePayment?.paidAt
    try {
      const piParams: any = {
        amount: Math.round(booking.balancePayment.amount * 100),
        currency: 'aud',
        payment_method: booking.stripePaymentMethodId,
        off_session: true,
        confirm: true,
        transfer_group: `GRP-${booking.bookingNumber}`,
        metadata: {
          bookingNumber: booking.bookingNumber,
          bookingId: booking._id.toString(),
          type: 'NO_SHOW_BALANCE_CAPTURE',
        },
      }
      if (booking.stripeCustomerId) {
        piParams.customer = booking.stripeCustomerId
      }
      const pi = await chargeBalanceOnce(piParams)
      if (pi.status === 'succeeded') {
        booking.balancePayment.status = PAYMENT_STAGE_STATUS.CAPTURED
        booking.balancePayment.paidAt = new Date()
        booking.balancePayment.stripePaymentIntentId = pi.id
      }
    } catch (e: any) {
      logger.warn(`Failed to auto-charge balance for reported no-show: ${e?.message}`)
    }
    // Not collected: hand it back so it can still be paid
    if ((booking.balancePayment.status as string) === PAYMENT_STAGE_STATUS.PROCESSING) {
      booking.balancePayment.status = PAYMENT_STAGE_STATUS.PENDING
      booking.balancePayment.paidAt = null
    }
  }

  booking.status = BOOKING_STATUS.NO_SHOW_PENDING
  booking.noShowDetails = {
    reportedBy: user._id,
    reportedAt: new Date(),
    reason:
      payload.reason ||
      (payload.isSafetyConcern ? 'Unsafe premises / safety refusal' : 'Client failed to attend'),
    isSafetyConcern: Boolean(payload.isSafetyConcern),
    isApproved: false,
  }
  await booking.save()

  if (claimedBalance && booking.balancePayment.status === PAYMENT_STAGE_STATUS.CAPTURED) {
    await recordNoShowBalanceCapture(booking)
  }

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED,
    title: 'Client No-Show Reported',
    description: 'Professional reported that the client did not attend',
    performedBy: user._id,
    performedByRole: 'artist',
  })

  logger.info(
    `[No-Show Reported] Artist ${user._id} reported customer no-show for booking ${booking.bookingNumber}. Awaiting admin verification.`
  )

  try {
    await Promise.all([
      notificationServices.sendNotification({
        recipient: (booking.customer as any)._id || booking.customer,
        sender: user._id,
        senderName: user.name,
        senderPicture: user.profileImage,
        title: 'Client No-Show Reported',
        message: `${user.name} reported that you were not present for booking #${booking.bookingNumber}. This case is under admin review.`,
        type: NOTIFICATION_TYPE.GENERAL,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
      notificationServices.sendNotification({
        recipient: user._id,
        title: 'No-Show Report Submitted',
        message: `Your client no-show report for booking #${booking.bookingNumber} has been submitted for admin verification.`,
        type: NOTIFICATION_TYPE.GENERAL,
        bookingId: booking._id,
        bookingNumber: booking.bookingNumber,
        actionUrl: `/bookings/${booking._id}`,
      }),
    ])
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of reported no-show:', notifErr)
  }

  return {
    message:
      'Client no-show reported successfully. Admin verification is required before releasing the payout.',
    booking,
  }
}

/**
 * Point 6 & 7: Admin verifies Customer No-Show (Releases 100% protected payout to artist)
 */
const verifyCustomerNoShow = async (
  adminUser: IUser,
  bookingId: string,
  payload: { isApproved: boolean; adminNotes?: string }
) => {
  const booking = await Booking.findById(bookingId).populate('artist customer')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  if (booking.status !== BOOKING_STATUS.NO_SHOW_PENDING) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Booking is not pending no-show verification (current status: ${booking.status})`
    )
  }

  if (!booking.noShowDetails) {
    throw new AppError(httpStatus.BAD_REQUEST, 'No no-show details found for this booking')
  }

  if (booking.initialPayment?.status !== PAYMENT_STAGE_STATUS.CAPTURED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Cannot verify no-show: Initial deposit payment has not been captured.'
    )
  }

  if (
    String(booking.noShowDetails.reportedBy) === String((booking.customer as any)._id)
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This is a professional no-show report; use verify-artist-no-show'
    )
  }

  booking.noShowDetails.verifiedBy = adminUser._id
  booking.noShowDetails.verifiedAt = new Date()
  booking.noShowDetails.isApproved = payload.isApproved
  booking.noShowDetails.adminNotes = payload.adminNotes

  // What really happened to the money, so no message claims more than that
  let payoutStatus: 'released' | 'pending' | 'none' = 'none'
  let payoutText = 'No further payout is due for this booking.'

  if (payload.isApproved) {
    booking.status = BOOKING_STATUS.NO_SHOW

    // Release 100% protected net payout to artist Stripe Connected Account!
    const artistAccount = await Account.findOne({ user: booking.artist._id })
    // Quote bookings: the 30% advance may already be with the artist, pay only the rest
    const advanceNet =
      booking.source === 'quote' && booking.advancePayment?.releasedAt
        ? round2((booking.advancePayment.amount || 0) - (booking.stripeAdvanceFee || 0))
        : 0
    const netPayout = round2(Math.max(0, (booking.artistNetPayout || 0) - advanceNet))
    if (booking.source === 'quote' && booking.advancePayment && !booking.advancePayment.releasedAt) {
      booking.advancePayment.releasedAt = new Date() // this payout carries the advance
    }
    const isBalanceSettled =
      (booking.balancePayment?.amount || 0) === 0 ||
      booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED

    let isTransferSuccessful = false
    let stripeTransferId: string | undefined
    let transferFailureReason: string | undefined

    if (!isBalanceSettled && netPayout > 0) {
      transferFailureReason = 'Cannot release full payout: Remaining 80% balance payment has not been captured yet'
      logger.warn(
        `[No-Show Payout Blocked] Booking ${booking.bookingNumber} approved as no-show, but payout deferred until 80% balance is captured.`
      )
    } else if (artistAccount?.account && netPayout > 0) {
      try {
        const transfer = await transferArtistPayout({
          txnId: `TXN-${booking.bookingNumber}-NO-SHOW-PAYOUT`,
          bookingId: booking._id.toString(),
          amount: netPayout,
          destination: artistAccount.account,
        })
        isTransferSuccessful = true
        stripeTransferId = transfer.id
        logger.info(
          `[No-Show Verified] Released $${netPayout} AUD protected payout to artist ${booking.artist._id} for booking ${booking.bookingNumber}`
        )
      } catch (err: any) {
        if (err?.message?.includes('service agreement') && configs.nodeEnv !== 'production') {
          isTransferSuccessful = true
          logger.warn(
            `[No-Show Payout Sandbox Bypass] Cross-border US->AU transfer skipped in ${configs.nodeEnv} mode (${err.message}). Recorded payout of $${netPayout} AUD for testing.`
          )
        } else {
          transferFailureReason = err?.message || 'Professional payout transfer pending available balance'
          logger.warn(
            `[No-Show Payout Queued] Transfer pending for booking ${booking.bookingNumber}: ${transferFailureReason}`
          )
        }
      }
    } else if (netPayout > 0) {
      transferFailureReason = 'Professional Stripe Connected Account not found'
    }

    if (isTransferSuccessful) {
      payoutStatus = 'released'
      payoutText = `Protected payout of $${netPayout} AUD has been released.`
    } else if (netPayout > 0) {
      payoutStatus = 'pending'
      payoutText = isBalanceSettled
        ? `Protected payout of $${netPayout} AUD is pending and will be sent automatically.`
        : `Protected payout of $${netPayout} AUD will be sent once the client's remaining balance has been collected.`
    }

    const noShowTxnId = `TXN-${booking.bookingNumber}-NO-SHOW-PAYOUT`
    await PaymentTransaction.findOneAndUpdate(
      { transactionId: noShowTxnId },
      {
        $set: {
          status: isTransferSuccessful ? PAYMENT_STATUS.SUCCEEDED : PAYMENT_STATUS.PENDING,
          ...(stripeTransferId ? { stripeTransferId } : {}),
          failureReason: isTransferSuccessful ? null : transferFailureReason,
          artistNetShare: netPayout,
        },
        $setOnInsert: {
          transactionId: noShowTxnId,
          booking: booking._id,
          bookingGroupId: `GRP-${booking.bookingNumber}`,
          user: booking.customer._id,
          artist: booking.artist._id,
          type: PAYMENT_TRANSACTION_TYPE.FULL_100,
          gateway: PAYMENT_GATEWAY.STRIPE_CONNECT,
          currency: 'AUD',
          amount: booking.totalBookingPrice || booking.grossAmount || 0,
          marketplaceFee: booking.platformCommissionAmount || 0,
          marketplaceFeeGst: booking.platformCommissionGst || 0,
          stripeFeeBorne: booking.stripeBalanceFee || 0,
        },
      },
      { upsert: true, new: true }
    )
  } else {
    booking.status = BOOKING_STATUS.CONFIRMED
  }

  await booking.save()

  await recordBookingHistory({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED,
    title: payload.isApproved ? 'No-Show Claim Approved' : 'No-Show Claim Rejected',
    description: payload.isApproved
      ? 'Admin approved the client no-show report'
      : 'Admin rejected the client no-show report',
    performedBy: adminUser._id,
    performedByRole: 'admin',
    metadata: { reported: 'client', isApproved: payload.isApproved, payoutStatus },
  })

  try {
    const customerId = (booking.customer as any)._id || booking.customer
    const artistId = (booking.artist as any)._id || booking.artist
    if (payload.isApproved) {
      await Promise.all([
        notificationServices.sendNotification({
          recipient: customerId,
          sender: adminUser._id,
          senderName: 'Admin',
          title: 'No-Show Verified & Approved',
          message: `Your booking #${booking.bookingNumber} was verified as No-Show by admin. The payment has been forfeited according to policy.`,
          type: NOTIFICATION_TYPE.GENERAL,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
        notificationServices.sendNotification({
          recipient: artistId,
          sender: adminUser._id,
          senderName: 'Admin',
          title: 'No-Show Claim Approved',
          message: `Client no-show for booking #${booking.bookingNumber} was approved. ${payoutText}`,
          type: NOTIFICATION_TYPE.GENERAL,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
      ])
    } else {
      await Promise.all([
        notificationServices.sendNotification({
          recipient: artistId,
          sender: adminUser._id,
          senderName: 'Admin',
          title: 'No-Show Claim Rejected',
          message: `Your client no-show report for booking #${booking.bookingNumber} was rejected by admin.`,
          type: NOTIFICATION_TYPE.GENERAL,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
        notificationServices.sendNotification({
          recipient: customerId,
          sender: adminUser._id,
          senderName: 'Admin',
          title: 'No-Show Claim Dismissed',
          message: `The absence report for booking #${booking.bookingNumber} was reviewed and dismissed by admin. Your booking remains active.`,
          type: NOTIFICATION_TYPE.GENERAL,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          actionUrl: `/bookings/${booking._id}`,
        }),
      ])
    }
  } catch (notifErr) {
    logger.warn('[Booking Notification] Failed to notify parties of no-show verification:', notifErr)
  }

  return {
    message: payload.isApproved
      ? `Client no-show verified and approved. ${payoutText}`
      : 'Client no-show claim was rejected by admin.',
    booking,
  }
}

/**
 * Helper to compute perspective-aware messages for customer, professional, and admin
 */
const getTimelineRoleMessages = (params: {
  milestone: string
  status?: string | undefined
  title?: string | undefined
  description?: string | null | undefined
  performedByRole?: string | undefined
  customerName?: string | undefined
  artistName?: string | undefined
  metadata?: Record<string, any> | null | undefined
  note?: string | null | undefined
}): {
  customerTitle: string
  customerDescription: string
  artistTitle: string
  artistDescription: string
} => {
  const customerName = params.customerName || 'Customer'
  const artistName = params.artistName || 'Professional'
  const role = params.performedByRole || 'system'
  const desc = params.description || ''
  const t = params.title || ''

  switch (params.milestone) {
    case BOOKING_TIMELINE_MILESTONE.BOOKING_CREATED:
      if (t.toLowerCase() === 'quote requested') {
        return {
          customerTitle: 'Quote requested',
          customerDescription: 'You asked for a quote. The professional will reply with a price.',
          artistTitle: 'New Quote Request',
          artistDescription: `${customerName} asked you for a quote`,
        }
      }
      return {
        customerTitle: 'Booking request submitted',
        customerDescription: 'Booking request submitted',
        artistTitle: 'New Booking Request',
        artistDescription: `${customerName} sent you a booking request`,
      }

    case BOOKING_TIMELINE_MILESTONE.ARTIST_ACCEPTED:
      // Sending a price is not accepting: the client has not agreed to anything yet
      if (t.toLowerCase() === 'quote sent') {
        return {
          customerTitle: 'Quote received',
          customerDescription: `${artistName} sent you a quote`,
          artistTitle: 'Quote sent',
          artistDescription: desc.replace(/^Professional quoted/, 'You quoted'),
        }
      }
      return {
        customerTitle: 'Booking Accepted',
        customerDescription: `${artistName} accepted your booking request`,
        artistTitle: 'Booking Accepted',
        artistDescription: `You accepted ${customerName}'s booking request`,
      }

    case BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED: {
      if (t.toLowerCase().includes('advance released')) {
        return {
          customerTitle: 'Advance released to professional',
          customerDescription: 'Part of your payment was sent to your professional as an advance',
          artistTitle: 'Advance released',
          artistDescription: desc,
        }
      }
      if (t.toLowerCase().includes('quote accepted')) {
        const paid = desc.replace(/^Customer accepted the quote and /, '')
        return {
          customerTitle: 'Quote accepted',
          customerDescription: `You ${paid}`,
          artistTitle: 'Quote accepted',
          artistDescription: `${customerName} ${paid}`,
        }
      }

      const isBalance =
        desc.toLowerCase().includes('balance') ||
        desc.toLowerCase().includes('80%') ||
        t.toLowerCase().includes('balance')

      if (isBalance) {
        return {
          customerTitle: 'Balance Payment Paid',
          customerDescription: desc || 'You paid the remaining 80% balance payment',
          artistTitle: 'Balance Payment Received',
          artistDescription: `${customerName} paid the remaining 80% balance payment`,
        }
      }

      return {
        customerTitle: 'Deposit Paid',
        customerDescription: 'You paid 20% deposit',
        artistTitle: 'Deposit Received',
        artistDescription: `${customerName} paid the 20% deposit`,
      }
    }

    case BOOKING_TIMELINE_MILESTONE.SERVICE_COMPLETED:
      return {
        customerTitle: 'Service Completed',
        customerDescription: `${artistName} completed your service and uploaded proof`,
        artistTitle: 'Service Completed',
        artistDescription: 'You completed the service and uploaded proof',
      }

    case BOOKING_TIMELINE_MILESTONE.BOOKING_CLOSED: {
      const payout = params.metadata?.payoutStatus
      return {
        customerTitle: 'Service Signed Off',
        customerDescription: 'You verified and signed off on the completed service',
        artistTitle: 'Client Signed Off',
        artistDescription: `${customerName} verified and signed off on the service${
          payout === 'released' ? '; payout released' : payout === 'pending' ? '; payout pending' : ''
        }`,
      }
    }

    case BOOKING_TIMELINE_MILESTONE.CANCELLED: {
      if (role === 'customer') {
        const cleanDesc =
          desc && !desc.toLowerCase().startsWith('customer cancelled')
            ? desc
            : 'You cancelled this booking request'
        const isLate =
          t.toLowerCase().includes('late') ||
          desc.toLowerCase().includes('within 24 hours') ||
          desc.toLowerCase().includes('<24h')
        const artistCleanDesc = isLate
          ? `${customerName} cancelled this booking within 24 hours of appointment`
          : `${customerName} cancelled this booking (>24h policy)`
        return {
          customerTitle: 'You Cancelled Booking',
          customerDescription: cleanDesc,
          artistTitle: 'Booking Cancelled by Client',
          artistDescription: artistCleanDesc,
        }
      }
      if (role === 'artist') {
        const cleanDesc =
          desc && !desc.toLowerCase().startsWith('professional cancelled')
            ? desc
            : 'You cancelled this booking'
        const meta = params.metadata
        let customerCleanDesc = `${artistName} cancelled this booking.`
        if (meta && typeof meta.totalPaid === 'number') {
          customerCleanDesc =
            meta.totalPaid > 0
              ? `${artistName} cancelled this booking. You received $${meta.refundCreditAmount} Platform Credit (Total paid $${meta.totalPaid} - Platform processing fee $${meta.totalTransactionFee}).`
              : `${artistName} cancelled this booking. No payment was charged.`
        } else {
          customerCleanDesc = `${artistName} cancelled this booking. Platform credit has been issued to your wallet.`
        }
        return {
          customerTitle: 'Booking Cancelled by Professional',
          customerDescription: customerCleanDesc,
          artistTitle: 'You Cancelled Booking',
          artistDescription: cleanDesc,
        }
      }
      if (role === 'system') {
        const reason = `${t} ${desc}`.toLowerCase()
        if (reason.includes('balance')) {
          return {
            customerTitle: 'Booking Cancelled (Balance Not Paid)',
            customerDescription:
              'Booking was cancelled because the remaining balance could not be charged',
            artistTitle: 'Booking Cancelled (Balance Not Paid)',
            artistDescription: `The remaining balance could not be charged to ${customerName}`,
          }
        }
        if (!reason.includes('deposit')) {
          return {
            customerTitle: 'Booking Cancelled',
            customerDescription: desc || 'Booking was cancelled automatically',
            artistTitle: 'Booking Cancelled',
            artistDescription: desc || 'Booking was cancelled automatically',
          }
        }
        return {
          customerTitle: 'Booking Cancelled (Payment Expired)',
          customerDescription:
            'Booking was cancelled because deposit was not paid within the 1-hour window',
          artistTitle: 'Booking Cancelled (Payment Expired)',
          artistDescription: `${customerName} did not complete deposit payment within 1 hour`,
        }
      }
      // Admin cancel
      return {
        customerTitle: 'Booking Cancelled by Admin',
        customerDescription: desc || 'Booking was cancelled by platform administration',
        artistTitle: 'Booking Cancelled by Admin',
        artistDescription: desc || 'Booking was cancelled by platform administration',
      }
    }

    case BOOKING_TIMELINE_MILESTONE.DECLINED:
      // Nobody declined an expired request
      if (role === 'system') {
        if (t.toLowerCase().includes('quote')) {
          return {
            customerTitle: 'Quote Expired',
            customerDescription: desc || 'The quote expired',
            artistTitle: 'Quote Expired',
            artistDescription: desc || 'The quote expired',
          }
        }
        const timeArrived = desc.toLowerCase().includes('appointment time arrived')
        return {
          customerTitle: 'Booking Request Expired',
          customerDescription: timeArrived
            ? 'Your booking request expired because the appointment time arrived before it was confirmed'
            : 'Your booking request expired because the professional did not respond in time',
          artistTitle: 'Booking Request Expired',
          artistDescription: `The booking request from ${customerName} expired because it was not accepted in time`,
        }
      }
      return {
        customerTitle: 'Booking Request Declined',
        customerDescription: `${artistName} was unable to accept your booking request`,
        artistTitle: 'Booking Request Declined',
        artistDescription: `You declined ${customerName}'s booking request`,
      }

    case BOOKING_TIMELINE_MILESTONE.RESCHEDULED: {
      // Read the title only: the description may quote the reason a person typed
      const title = t.toLowerCase()

      if (title.includes('expired')) {
        const text = desc || 'The reschedule request expired. The original appointment remains in place.'
        return {
          customerTitle: 'Reschedule Request Expired',
          customerDescription: text,
          artistTitle: 'Reschedule Request Expired',
          artistDescription: text,
        }
      }

      const { newDate, newStartTime } = params.metadata || {}
      const when = newDate ? ` to ${newDate} at ${newStartTime}` : ''
      const actor =
        role === 'customer' ? customerName : role === 'artist' ? artistName : 'An administrator'

      if (title.includes('accept') || title.includes('decline')) {
        const verb = title.includes('accept') ? 'accepted' : 'declined'
        const heading = title.includes('accept') ? 'Reschedule Accepted' : 'Reschedule Declined'
        const what = `${verb} the reschedule${when}`
        return {
          customerTitle: heading,
          customerDescription: role === 'customer' ? `You ${what}` : `${actor} ${what}`,
          artistTitle: heading,
          artistDescription: role === 'artist' ? `You ${what}` : `${actor} ${what}`,
        }
      }

      const asked = `asked to move the appointment${when}`
      return {
        customerTitle:
          role === 'customer'
            ? 'You Requested Reschedule'
            : role === 'artist'
              ? 'Reschedule Requested by Professional'
              : 'Reschedule Requested',
        customerDescription: role === 'customer' ? `You ${asked}` : `${actor} ${asked}`,
        artistTitle:
          role === 'artist'
            ? 'You Requested Reschedule'
            : role === 'customer'
              ? 'Reschedule Requested by Client'
              : 'Reschedule Requested',
        artistDescription: role === 'artist' ? `You ${asked}` : `${actor} ${asked}`,
      }
    }

    case BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED:
      if (role === 'customer') {
        return {
          customerTitle: 'You Reported a No-Show',
          customerDescription: 'You reported that the professional did not arrive',
          artistTitle: 'No-Show Reported',
          artistDescription: `${customerName} reported that you did not arrive`,
        }
      }
      return {
        customerTitle: 'Appointment Issue Reported',
        customerDescription: `${artistName} reported client absence or access issue`,
        artistTitle: 'You Reported Client No-Show',
        artistDescription: 'You submitted a client no-show report for admin verification',
      }

    case BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED: {
      const { reported, isApproved, payoutStatus } = params.metadata || {}
      if (isApproved === false) {
        const ownByClient = reported === 'professional'
        return {
          customerTitle: 'No-Show Claim Rejected',
          customerDescription: `${ownByClient ? 'Your no-show report' : 'The absence report'} was reviewed and not upheld. Your booking remains active.`,
          artistTitle: 'No-Show Claim Rejected',
          artistDescription: `${ownByClient ? 'The no-show report against you' : 'Your client no-show report'} was reviewed and not upheld. The booking remains active.`,
        }
      }
      return {
        customerTitle: 'No-Show Claim Processed',
        customerDescription: 'Platform administration reviewed and processed the appointment attendance claim',
        artistTitle: 'No-Show Claim Approved',
        artistDescription: `Admin verified client no-show${
          payoutStatus === 'released'
            ? '; payout released'
            : payoutStatus === 'pending'
              ? '; payout pending'
              : ''
        }`,
      }
    }

    default:
      return {
        customerTitle: t || 'Booking Update',
        customerDescription: desc || '',
        artistTitle: t || 'Booking Update',
        artistDescription: desc || '',
      }
  }
}

/**
 * Record a milestone or status change in the BookingHistory collection
 */
const recordBookingHistory = async (payload: {
  booking: mongoose.Types.ObjectId | string
  bookingNumber: string
  status: any
  milestone: string
  title: string
  description?: string | null | undefined
  customerTitle?: string | null | undefined
  customerDescription?: string | null | undefined
  artistTitle?: string | null | undefined
  artistDescription?: string | null | undefined
  performedBy?: mongoose.Types.ObjectId | string | null | undefined
  performedByRole?: 'customer' | 'artist' | 'admin' | 'system' | undefined
  note?: string | null | undefined
  metadata?: Record<string, any> | null | undefined
}) => {
  try {
    const roleMessages = getTimelineRoleMessages({
      milestone: payload.milestone,
      status: payload.status,
      title: payload.title,
      description: payload.description,
      performedByRole: payload.performedByRole,
      metadata: payload.metadata,
      note: payload.note,
    })

    return await BookingHistory.create({
      booking: payload.booking,
      bookingNumber: payload.bookingNumber,
      status: payload.status,
      milestone: payload.milestone,
      title: payload.title,
      description: payload.description,
      customerTitle: payload.customerTitle || roleMessages.customerTitle,
      customerDescription: payload.customerDescription || roleMessages.customerDescription,
      artistTitle: payload.artistTitle || roleMessages.artistTitle,
      artistDescription: payload.artistDescription || roleMessages.artistDescription,
      performedBy: payload.performedBy || null,
      performedByRole: payload.performedByRole || 'system',
      note: payload.note,
      metadata: payload.metadata,
    })
  } catch (err: any) {
    logger.error(`[BookingHistory] Failed to record booking history: ${err?.message || err}`)
    return null
  }
}

/**
 * No-shows handled before they were written to the history: the entries are built from
 * `noShowDetails` when the timeline is read, and never saved.
 */
const withNoShowEntries = (booking: any, items: any[]): any[] => {
  const details = booking.noShowDetails
  if (!details?.reportedAt) return items
  const has = (milestone: string) => items.some((item) => item.milestone === milestone)
  const idOf = (value: any) => String(value?._id || value)
  const byClient = idOf(details.reportedBy) === idOf(booking.customer)
  const entry = (data: Record<string, unknown>) => ({
    _id: `${data.milestone}-${booking._id}`,
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    performedBy: null,
    ...data,
  })
  const added: any[] = []

  if (!has(BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED)) {
    const who = byClient ? 'Professional' : 'Client'
    added.push(
      entry({
        milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED,
        title: `${who} No-Show Reported`,
        description: `${who} no-show reported`,
        performedByRole: byClient ? 'customer' : 'artist',
        createdAt: details.reportedAt,
      })
    )
  }

  // A verified professional no-show already has its own cancellation entry
  const hasOwnEntry = items.some((item) => item.title === 'Professional No-Show Verified')
  if (details.verifiedAt && !hasOwnEntry && !has(BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED)) {
    const title = details.isApproved ? 'No-Show Claim Approved' : 'No-Show Claim Rejected'
    added.push(
      entry({
        milestone: BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED,
        title,
        description: title,
        performedByRole: 'admin',
        metadata: {
          reported: byClient ? 'professional' : 'client',
          isApproved: Boolean(details.isApproved),
        },
        createdAt: details.verifiedAt,
      })
    )
  }

  if (added.length === 0) return items
  const time = (item: any) => new Date(item.createdAt || 0).getTime()
  return [...items, ...added].sort((a, b) => time(a) - time(b))
}

/**
 * Retrieve booking timeline milestones and history log from BookingHistory table (Figma Admin/6.png)
 */
const getBookingTimelineFromHistory = async (booking: any, viewer?: any) => {
  let historyItems = await BookingHistory.find({ booking: booking._id })
    .sort({ createdAt: 1 })
    .populate('performedBy', 'name email role profileImage')
    .lean()

  // Graceful backfill for existing bookings created before BookingHistory table was added
  if (historyItems.length === 0) {
    const initialHistories: any[] = []

    initialHistories.push({
      booking: booking._id,
      bookingNumber: booking.bookingNumber,
      status: BOOKING_STATUS.REQUESTED,
      milestone: BOOKING_TIMELINE_MILESTONE.BOOKING_CREATED,
      title: 'Booking request submitted',
      description: 'Booking request submitted',
      customerTitle: 'Booking request submitted',
      customerDescription: 'Booking request submitted',
      performedBy: booking.customer,
      performedByRole: 'customer',
      createdAt: booking.createdAt,
    })

    if (
      [
        BOOKING_STATUS.ACCEPTED,
        BOOKING_STATUS.CONFIRMED,
        BOOKING_STATUS.COMPLETED,
        BOOKING_STATUS.RESCHEDULED,
      ].includes(booking.status)
    ) {
      initialHistories.push({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        status: BOOKING_STATUS.ACCEPTED,
        milestone: BOOKING_TIMELINE_MILESTONE.ARTIST_ACCEPTED,
        title: 'Professional Accepted',
        description: 'Professional accepted the booking request',
        performedBy: booking.artist,
        performedByRole: 'artist',
        createdAt: booking.initialPayment?.paidAt || booking.updatedAt,
      })
    }

    if (
      booking.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED ||
      booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED
    ) {
      const isBalanceCaptured = booking.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED
      initialHistories.push({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        status: booking.status,
        milestone: BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED,
        title: isBalanceCaptured ? 'Balance Payment Paid' : 'Deposit Paid',
        description: isBalanceCaptured
          ? 'Remaining 80% balance payment captured'
          : 'You paid 20% deposit',
        customerTitle: isBalanceCaptured ? 'Balance Payment Paid' : 'Deposit Paid',
        customerDescription: isBalanceCaptured
          ? 'You paid the remaining 80% balance payment'
          : 'You paid 20% deposit',
        performedBy: booking.customer,
        performedByRole: 'customer',
        createdAt:
          booking.balancePayment?.paidAt ||
          booking.initialPayment?.paidAt ||
          booking.updatedAt,
      })
    }

    if (booking.status === BOOKING_STATUS.COMPLETED) {
      initialHistories.push({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        status: BOOKING_STATUS.COMPLETED,
        milestone: BOOKING_TIMELINE_MILESTONE.SERVICE_COMPLETED,
        title: 'Service Completed',
        description: 'Service delivery completed',
        performedBy: booking.artist,
        performedByRole: 'artist',
        createdAt: booking.completionDetails?.completedAt || booking.updatedAt,
      })

      if (booking.completionDetails?.signedAt) {
        initialHistories.push({
          booking: booking._id,
          bookingNumber: booking.bookingNumber,
          status: BOOKING_STATUS.COMPLETED,
          milestone: BOOKING_TIMELINE_MILESTONE.BOOKING_CLOSED,
          title: 'Booking Closed',
          description: 'Client signed off and booking closed',
          performedBy: booking.customer,
          performedByRole: 'customer',
          createdAt: booking.completionDetails.signedAt,
        })
      }
    }

    if (booking.status === BOOKING_STATUS.CANCELLED || booking.status === BOOKING_STATUS.DECLINED) {
      initialHistories.push({
        booking: booking._id,
        bookingNumber: booking.bookingNumber,
        status: booking.status,
        milestone:
          booking.status === BOOKING_STATUS.DECLINED
            ? BOOKING_TIMELINE_MILESTONE.DECLINED
            : BOOKING_TIMELINE_MILESTONE.CANCELLED,
        title: booking.status === BOOKING_STATUS.DECLINED ? 'Booking Declined' : 'Booking Cancelled',
        description: booking.cancellationReason || `Cancelled by ${booking.cancelledByRole || 'user'}`,
        performedBy: booking.cancelledBy || null,
        performedByRole: booking.cancelledByRole || 'system',
        createdAt: booking.cancelledAt || booking.updatedAt,
      })
    }

    try {
      historyItems = (await BookingHistory.insertMany(initialHistories)) as any[]
    } catch {
      historyItems = initialHistories as any[]
    }
  }

  historyItems = withNoShowEntries(booking, historyItems)

  const customerName =
    booking.customer?.name || (typeof booking.customer === 'object' ? booking.customer?.name : null) || 'Client'
  const artistName =
    booking.artist?.name || (typeof booking.artist === 'object' ? booking.artist?.name : null) || 'Professional'

  const viewerRole = viewer?.role
  const viewerId = viewer?._id?.toString()
  const customerId = (booking.customer?._id || booking.customer)?.toString()
  const artistId = (booking.artist?._id || booking.artist)?.toString()

  const isCustomerViewer = viewerRole === 'customer' || (viewerId && viewerId === customerId)
  const isArtistViewer = viewerRole === 'artist' || (viewerId && viewerId === artistId)

  // Whether the sign-off payout has really left, as of now
  const signOffPayout = booking.completionDetails?.payoutTransferredAt
    ? 'released'
    : booking.completionDetails?.signedAt && booking.artistNetPayout > 0
      ? 'pending'
      : undefined

  const isAdminViewer = !viewer || viewerRole === 'admin' || viewerRole === 'super_admin'
  // Contact details of the other party and of admins stay with admins
  const publicActor = (actor: any) => {
    if (isAdminViewer || !actor?.name) return actor
    const { email: _email, ...rest } = actor
    return rest
  }

  return historyItems.map((item: any) => {
    const roleMsgs = getTimelineRoleMessages({
      milestone: item.milestone,
      status: item.status,
      title: item.title,
      description: item.description,
      performedByRole: item.performedByRole,
      customerName,
      artistName,
      metadata:
        item.milestone === BOOKING_TIMELINE_MILESTONE.BOOKING_CLOSED
          ? { payoutStatus: signOffPayout }
          : item.metadata,
      note: item.note,
    })

    let customerTitle = roleMsgs.customerTitle
    let customerDescription = roleMsgs.customerDescription
    const isQuoteEntry = /advance released|quote accepted/i.test(item.title || '')
    // Saved with the client's text only; the professional's saved text is the generic one
    const isQuoteAsk = /^quote (sent|requested)$/i.test(item.title || '')

    // Worked out again here: older rows were saved with wrong text (deposit for every automatic
    // cancellation, "you declined" for an expiry, "payout released" with nothing sent), and
    // newer ones without the names
    const bySystem = (item.performedByRole || 'system') === 'system'
    const isRecomputed =
      (bySystem &&
        (item.milestone === BOOKING_TIMELINE_MILESTONE.CANCELLED ||
          item.milestone === BOOKING_TIMELINE_MILESTONE.DECLINED)) ||
      (
        [
          BOOKING_TIMELINE_MILESTONE.RESCHEDULED,
          BOOKING_TIMELINE_MILESTONE.NO_SHOW_REPORTED,
          BOOKING_TIMELINE_MILESTONE.NO_SHOW_VERIFIED,
          BOOKING_TIMELINE_MILESTONE.BOOKING_CLOSED,
        ] as string[]
      ).includes(item.milestone)

    if (isRecomputed) {
      // Keeps the texts worked out above
    } else if (isQuoteAsk) {
      customerTitle = item.customerTitle || roleMsgs.customerTitle
      customerDescription = item.customerDescription || roleMsgs.customerDescription
    } else if (item.milestone === BOOKING_TIMELINE_MILESTONE.BOOKING_CREATED) {
      customerTitle = 'Booking request submitted'
      customerDescription = 'Booking request submitted'
    } else if (item.milestone === BOOKING_TIMELINE_MILESTONE.PAYMENT_COMPLETED) {
      const isBalance =
        (item.description || '').toLowerCase().includes('balance') ||
        (item.description || '').toLowerCase().includes('80%') ||
        (item.title || '').toLowerCase().includes('balance')

      if (isQuoteEntry) {
        // Keeps the texts worked out above
      } else if (!isBalance) {
        customerTitle = 'Deposit Paid'
        customerDescription = 'You paid 20% deposit'
      } else {
        customerTitle = item.customerTitle || roleMsgs.customerTitle
        customerDescription = item.customerDescription || roleMsgs.customerDescription
      }
    } else {
      customerTitle = item.customerTitle || roleMsgs.customerTitle
      customerDescription = item.customerDescription || roleMsgs.customerDescription
    }

    const useSaved = !isQuoteEntry && !isQuoteAsk && !isRecomputed
    const artistTitle = (useSaved && item.artistTitle) || roleMsgs.artistTitle
    const artistDescription = (useSaved && item.artistDescription) || roleMsgs.artistDescription
    const systemTitle =
      item.title === 'Booking Created' ? 'Booking request submitted' : item.title
    const systemDescription =
      item.description === 'Booking was submitted by the client'
        ? 'Booking request submitted'
        : item.description

    let displayTitle = systemTitle
    let displayDescription = systemDescription

    if (isCustomerViewer) {
      displayTitle = customerTitle
      displayDescription = customerDescription
    } else if (isArtistViewer) {
      displayTitle = artistTitle
      displayDescription = artistDescription
    }

    return {
      ...item,
      performedBy: publicActor(item.performedBy),
      title: displayTitle,
      description: displayDescription,
      customerTitle,
      customerDescription,
      artistTitle,
      artistDescription,
      systemTitle,
      systemDescription,
    }
  })
}


/**
 * Get all bookings with stats for Admin (Figma Admin/5.png)
 */
/** Payment label shown on the dashboard, same in the list and the recent widget. */
const adminPaymentStatus = (b: any): string => {
  const paid = (stage: any) =>
    stage?.status === PAYMENT_STAGE_STATUS.CAPTURED || stage?.status === PAYMENT_STAGE_STATUS.REFUNDED
  if (b.status === BOOKING_STATUS.CANCELLED || b.status === BOOKING_STATUS.DECLINED) {
    if (b.depositForfeited) return 'Partial Refund'
    return paid(b.initialPayment) || b.platformCreditIssued > 0 ? 'Refunded' : 'No Payment'
  }
  if (b.balancePayment?.status === PAYMENT_STAGE_STATUS.CAPTURED) return 'Paid'
  if (b.balancePayment?.status === PAYMENT_STAGE_STATUS.PROCESSING) return 'Processing Balance'
  if (b.initialPayment?.status === PAYMENT_STAGE_STATUS.CAPTURED) return 'Partial (20% Paid)'
  return 'Pending'
}

/** Lets the dashboard tell quote bookings apart. */
const adminQuoteFields = (b: any) => ({
  source: b.source,
  quote: b.source === 'quote' ? b.quote : null,
  advancePayment: b.source === 'quote' ? b.advancePayment : null,
})

const getAllBookingsAdmin = async (query: {
  page?: string | number
  limit?: string | number
  search?: string
  status?: string
  category?: string
  visitType?: string
  paymentStatus?: string
  startDate?: string
  endDate?: string
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}) => {
  const page = Math.max(1, Number(query.page || 1))
  const limit = Math.max(1, Math.min(100, Number(query.limit || 10)))
  const skip = (page - 1) * limit

  const filter: any = {}
  const and: any[] = []

  // Search by bookingNumber or customer/artist name/email
  if (query.search?.trim()) {
    const searchRegex = new RegExp(query.search.trim(), 'i')
    const matchingUsers = await User.find(
      { $or: [{ name: searchRegex }, { email: searchRegex }] },
      '_id'
    ).lean()
    const userIds = matchingUsers.map((u) => u._id)

    and.push({
      $or: [
        { bookingNumber: searchRegex },
        { customer: { $in: userIds } },
        { artist: { $in: userIds } },
      ],
    })
  }

  // Status Filter
  if (query.status && query.status.toLowerCase() !== 'all') {
    const st = query.status.toLowerCase()
    switch (st) {
      case 'accepted':
        filter.status = BOOKING_STATUS.ACCEPTED
        break
      case 'pending':
        filter.status = { $in: [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.ACCEPTED] }
        break
      case 'confirmed':
        filter.status = { $in: [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.RESCHEDULED] }
        break
      case 'in_progress':
      case 'in progress':
        filter.status = BOOKING_STATUS.IN_PROGRESS
        break
      case 'completed':
        filter.status = BOOKING_STATUS.COMPLETED
        break
      case 'cancelled':
      case 'canceled':
        filter.status = { $in: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] }
        break
      case 'disputed':
        filter.status = { $in: [BOOKING_STATUS.NO_SHOW, BOOKING_STATUS.NO_SHOW_PENDING] }
        break
      default:
        filter.status = query.status
        break
    }
  }

  // Category Filter
  if (query.category) {
    const matchingServices = await ArtistServices.find(
      { category: query.category },
      '_id'
    ).lean()
    const serviceIds = matchingServices.map((s) => s._id)
    and.push({ $or: [{ service: { $in: serviceIds } }, { services: { $in: serviceIds } }] })
  }

  // Visit Type Filter
  if (query.visitType) {
    filter.visitType = query.visitType
  }

  // Payment Status Filter
  if (query.paymentStatus) {
    const ps = query.paymentStatus.toLowerCase()
    if (ps === 'paid') {
      filter['balancePayment.status'] = PAYMENT_STAGE_STATUS.CAPTURED
    } else if (ps === 'pending') {
      filter['balancePayment.status'] = { $ne: PAYMENT_STAGE_STATUS.CAPTURED }
      and.push({ status: { $nin: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] } })
    } else if (ps === 'refunded') {
      and.push({
        $or: [
          { status: BOOKING_STATUS.CANCELLED },
          { 'balancePayment.status': PAYMENT_STAGE_STATUS.REFUNDED },
          { 'initialPayment.status': PAYMENT_STAGE_STATUS.REFUNDED },
        ],
      })
    }
  }

  // Date Range Filter
  if (query.startDate || query.endDate) {
    filter.bookingDate = {}
    if (query.startDate) {
      filter.bookingDate.$gte = moment(query.startDate).startOf('day').toDate()
    }
    if (query.endDate) {
      filter.bookingDate.$lte = moment(query.endDate).endOf('day').toDate()
    }
  }

  if (and.length) filter.$and = and

  // Sorting
  const sortField = query.sortBy || 'createdAt'
  const sortDirection = query.sortOrder === 'asc' ? 1 : -1
  const sortOrder: any = { [sortField]: sortDirection }

  // Query Data and Stats in parallel
  const todayStart = moment().startOf('day').toDate()
  const todayEnd = moment().endOf('day').toDate()

  const [bookings, total, totalAllTime, todayCount, pendingCount, completedCount, cancelledCount, platformSettings] =
    await Promise.all([
      Booking.find(filter)
        .sort(sortOrder)
        .skip(skip)
        .limit(limit)
        .populate('customer', 'name email phone profileImage')
        .populate('artist', 'name email phone profileImage')
        .populate({
          path: 'service',
          select: 'name durationMinutes price category',
          populate: { path: 'category', select: 'name icon' },
        })
        .populate({
          path: 'services',
          select: 'name durationMinutes price category',
          populate: { path: 'category', select: 'name icon' },
        })
        .populate('address')
        .lean(),
      Booking.countDocuments(filter),
      Booking.countDocuments(),
      Booking.countDocuments({ bookingDate: { $gte: todayStart, $lte: todayEnd } }),
      Booking.countDocuments({
        status: { $in: [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.ACCEPTED] },
      }),
      Booking.countDocuments({ status: BOOKING_STATUS.COMPLETED }),
      Booking.countDocuments({
        status: { $in: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] },
      }),
      PlatformSettings.getSettings(),
    ])

  const formattedBookings = bookings.map((b: any) => {
    const paymentStatus = adminPaymentStatus(b)

    const pdfInfo = resolveFinalDisplayedPdfUrl(b, 'admin')
    const cancellationNotices = resolveCancellationNoticeTexts(b, platformSettings)

    return {
      _id: b._id,
      bookingNumber: b.bookingNumber,
      bookingGroupId: b.bookingGroupId,
      customer: b.customer,
      artist: b.artist,
      ...adminQuoteFields(b),
      service: b.service,
      services: b.services,
      category:
        b.service?.category?.name ||
        (Array.isArray(b.services) && b.services[0]?.category?.name) ||
        'General',
      ...getBookingTimes(b),
      bookingDate: b.bookingDate,
      startTime: b.startTime,
      endTime: b.endTime,
      durationMinutes: b.durationMinutes,
      visitType: b.visitType,
      status: b.status,
      paymentStatus,
      amount: b.totalBookingPrice,
      grossAmount: b.grossAmount,
      travelFee: b.travelFee,
      parkingFee: b.parkingFee,
      gstAmount: b.gstAmount,
      initialPayment: b.initialPayment,
      balancePayment: b.balancePayment,
      invoices: {
        customerInvoiceId: b.stripeInvoiceId || null,
        customerInvoicePdf: b.stripeInvoicePdf || null,
        customPdf: b.customPdf || null,
        customReceiptPdf: b.customReceiptPdf || null,
        customCreditNotePdf: b.customCreditNotePdf || null,
        artistInvoiceId: b.artistStripeInvoiceId || null,
        artistInvoicePdf: b.artistStripeInvoicePdf || null,
        artistCustomPdf: b.artistCustomPdf || null,
      },
      finalDisplayedPdfUrl: pdfInfo.finalDisplayedPdfUrl,
      finalDisplayedPdfType: pdfInfo.pdfType,
      finalDisplayedPdfLabel: pdfInfo.label,
      displayTextForCustomerBeforeCancelling:
        cancellationNotices.displayTextForCustomerBeforeCancelling,
      displayTextForProfessionalBeforeCancelling:
        cancellationNotices.displayTextForProfessionalBeforeCancelling,
      createdAt: b.createdAt,
    }
  })

  return {
    bookings: formattedBookings,
    stats: {
      totalBookings: totalAllTime,
      todayBookings: todayCount,
      pending: pendingCount,
      completed: completedCount,
      cancelled: cancelledCount,
    },
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

/**
 * Get recent bookings for Admin Dashboard (Figma Admin/1.png)
 */
const getRecentBookingsAdmin = async (queryLimit = 6) => {
  const limit = Math.max(1, Math.min(50, Number(queryLimit || 6)))

  const bookings = await Booking.find()
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate('customer', 'name email profileImage')
    .populate('artist', 'name email profileImage')
    .populate({
      path: 'service',
      select: 'name durationMinutes price category',
      populate: { path: 'category', select: 'name' },
    })
    .populate({
      path: 'services',
      select: 'name durationMinutes price category',
      populate: { path: 'category', select: 'name' },
    })
    .lean()

  const formattedRecent = bookings.map((b: any) => {
    const paymentStatus = adminPaymentStatus(b)

    return {
      id: b.bookingNumber,
      bookingId: b._id,
      ...adminQuoteFields(b),
      customer: {
        _id: b.customer?._id,
        name: b.customer?.name || 'Client',
        email: b.customer?.email,
        profileImage: b.customer?.profileImage,
      },
      artist: {
        _id: b.artist?._id,
        name: b.artist?.name || 'Artist',
        email: b.artist?.email,
        profileImage: b.artist?.profileImage,
      },
      service: {
        _id: b.service?._id,
        name:
          Array.isArray(b.services) && b.services.length > 0
            ? b.services.map((s: any) => s.name).join(', ')
            : b.service?.name || 'Beauty Service',
        category: b.service?.category?.name || b.services?.[0]?.category?.name,
      },
      services: b.services,
      amount: b.totalBookingPrice,
      status: b.status,
      paymentStatus,
      ...getBookingTimes(b),
      bookingDate: b.bookingDate,
      startTime: b.startTime,
      date: b.bookingDate
        ? moment(b.bookingDate).format('MMM D, YYYY')
        : moment(b.createdAt).tz('Australia/Sydney').format('MMM D, YYYY'),
      createdAt: b.createdAt,
    }
  })

  return formattedRecent
}

/**
 * Get booking timeline and history log (perspective-formatted for viewer)
 */
const getBookingTimelineAdmin = async (bookingId: string, user?: IUser) => {
  const query = mongoose.Types.ObjectId.isValid(bookingId)
    ? { _id: bookingId }
    : { bookingNumber: bookingId }

  const booking = await Booking.findOne(query)
    .populate('customer', 'name email profileImage')
    .populate('artist', 'name email profileImage')
    .lean()
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const timeline = await getBookingTimelineFromHistory(booking, user)
  return {
    bookingId: booking._id,
    bookingNumber: booking.bookingNumber,
    currentStatus: booking.status,
    timeline,
  }
}

const getBookingTimeline = async (bookingId: string, user: IUser) => {
  const booking = await Booking.findOne(
    mongoose.Types.ObjectId.isValid(bookingId) ? { _id: bookingId } : { bookingNumber: bookingId }
  ).select('customer artist')
  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const viewer = String(user._id)
  const isAdmin = user.role === 'admin' || user.role === 'super_admin'
  if (!isAdmin && viewer !== String(booking.customer) && viewer !== String(booking.artist)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Access denied to this booking')
  }

  return getBookingTimelineAdmin(bookingId, user)
}

/**
 * Get comprehensive booking details for Admin (Figma Admin/6.png)
 */
const getBookingDetailsAdmin = async (bookingId: string) => {
  const query = mongoose.Types.ObjectId.isValid(bookingId)
    ? { _id: bookingId }
    : { bookingNumber: bookingId }

  const booking = await Booking.findOne(query)
    .populate('customer', 'name email phone profileImage role status')
    .populate('artist', 'name email phone profileImage role status')
    .populate({
      path: 'service',
      select: 'name durationMinutes price description category',
      populate: { path: 'category', select: 'name icon' },
    })
    .populate({
      path: 'services',
      select: 'name durationMinutes price description category',
      populate: { path: 'category', select: 'name icon' },
    })
    .populate('address')
    .populate('promoCode')
    .lean()

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  const [artistProfile, reviews, platformSettings] = await Promise.all([
    ArtistProfile.findOne({ user: (booking.artist as any)?._id }).lean(),
    Review.find({ artist: (booking.artist as any)?._id }).select('rating').lean(),
    PlatformSettings.getSettings(),
  ])

  const totalReviews = reviews.length
  const avgRating = totalReviews
    ? Number((reviews.reduce((acc, r) => acc + (r.rating || 0), 0) / totalReviews).toFixed(1))
    : 0

  const location =
    booking.serviceLocationSnapshot?.address ||
    (booking.address as any)?.address ||
    (booking.address as any)?.formattedAddress ||
    'Client location'

  const timeline = await getBookingTimelineFromHistory(booking)

  return {
    booking: {
      _id: booking._id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      visitType: booking.visitType,
      ...adminQuoteFields(booking),
      ...getBookingTimes(booking),
      bookingDate: booking.bookingDate,
      startTime: booking.startTime,
      endTime: booking.endTime,
      durationMinutes: booking.durationMinutes,
      guestCount: booking.guestCount,
      createdAt: booking.createdAt,
      updatedAt: booking.updatedAt,
    },
    bookingInformation: {
      bookingId: booking.bookingNumber,
      createdDate: booking.createdAt,
      visitType: booking.visitType === 'home_visit' ? 'Home Visit' : 'Salon Visit',
      transactionId:
        booking.balancePayment?.stripePaymentIntentId ||
        booking.initialPayment?.stripePaymentIntentId ||
        '—',
      location,
      travelFee: booking.travelFee || 0,
      parkingFee: booking.parkingFee || 0,
    },
    customerInformation: {
      _id: (booking.customer as any)?._id,
      name: (booking.customer as any)?.name || 'Client',
      email: (booking.customer as any)?.email,
      phone: (booking.customer as any)?.phone || '—',
      profileImage: (booking.customer as any)?.profileImage,
      location,
      badge:
        (booking.customer as any)?.role === 'customer'
          ? 'Client'
          : (booking.customer as any)?.role || 'Member',
    },
    artistInformation: {
      _id: (booking.artist as any)?._id,
      name: (booking.artist as any)?.name || 'Artist',
      email: (booking.artist as any)?.email,
      phone: (booking.artist as any)?.phone || '—',
      profileImage: (booking.artist as any)?.profileImage,
      businessName:
        artistProfile?.businessName ||
        (booking.service as any)?.category?.name ||
        'Beauty Specialist',
      abn: artistProfile?.abn,
      isGstRegistered: artistProfile?.isGstRegistered || false,
      rating: avgRating,
      reviewsCount: totalReviews,
    },
    serviceDetails: {
      _id: (booking.service as any)?._id,
      name:
        Array.isArray((booking as any).services) && (booking as any).services.length > 0
          ? (booking as any).services.map((s: any) => s.name).join(', ')
          : (booking.service as any)?.name,
      category:
        (booking.service as any)?.category?.name ||
        ((booking as any).services?.[0] as any)?.category?.name,
      durationMinutes: booking.durationMinutes,
      price: booking.servicePrice,
      totalAmount: booking.totalBookingPrice,
      specialNotes: booking.completionDetails?.specialNotes || booking.clientNotes || '',
      services: (booking as any).services || [],
    },
    paymentDetails: {
      transactionId:
        booking.balancePayment?.stripePaymentIntentId ||
        booking.initialPayment?.stripePaymentIntentId ||
        '—',
      paymentMethod: booking.stripePaymentMethodId ? 'Stripe Card (Vaulted)' : 'Stripe',
      grossAmount: booking.grossAmount,
      servicePrice: booking.servicePrice,
      discountAmount: booking.discountAmount,
      platformCreditApplied: booking.platformCreditApplied,
      gstAmount: booking.gstAmount,
      totalBookingPrice: booking.totalBookingPrice,
      platformCommissionPercentage: booking.platformCommissionPercentage || 20,
      platformCommissionAmount: booking.platformCommissionAmount,
      platformCommissionGst: booking.platformCommissionGst,
      artistPayout: booking.artistNetPayout,
      initialPayment: booking.initialPayment,
      balancePayment: booking.balancePayment,
    },
    invoices: {
      customerInvoiceId: booking.stripeInvoiceId,
      customerInvoiceUrl: booking.stripeInvoiceUrl,
      customerInvoicePdf: booking.stripeInvoicePdf,
      customPdf: booking.customPdf || null,
      customReceiptPdf: booking.customReceiptPdf || null,
      customCreditNotePdf: booking.customCreditNotePdf || null,
      artistInvoiceId: booking.artistStripeInvoiceId,
      artistInvoiceUrl: booking.artistStripeInvoiceUrl,
      artistInvoicePdf: booking.artistStripeInvoicePdf,
      artistCustomPdf: booking.artistCustomPdf || null,
    },
    completionDetails: booking.completionDetails,
    rescheduleRequest: booking.rescheduleRequest,
    noShowDetails: booking.noShowDetails,
    internalNotes: booking.adminNotes || '',
    timeline,
    displayTextForCustomerBeforeCancelling:
      resolveCancellationNoticeTexts(booking, platformSettings).displayTextForCustomerBeforeCancelling,
    displayTextForProfessionalBeforeCancelling:
      resolveCancellationNoticeTexts(booking, platformSettings).displayTextForProfessionalBeforeCancelling,
  }
}

/**
 * Update internal admin notes on a booking (Figma Admin/6.png)
 */
const updateAdminBookingNotes = async (bookingId: string, adminNotes: string) => {
  const query = mongoose.Types.ObjectId.isValid(bookingId)
    ? { _id: bookingId }
    : { bookingNumber: bookingId }

  const booking = await Booking.findOneAndUpdate(
    query,
    { $set: { adminNotes } },
    { new: true }
  )

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found')
  }

  return {
    message: 'Internal admin notes updated successfully!',
    adminNotes: booking.adminNotes,
  }
}

export const bookingServices = {
  checkoutPreview,
  publicCheckoutPreview,
  createBooking,
  cancelBooking,
  customerCancelBooking,
  artistCancelBooking,
  getMyBookings,
  getBookingById,
  getBookingInvoice,
  getBookingReceipt,
  getArtistInvoice,
  issueCustomerStripeInvoice,
  issueArtistRctiStripeInvoice,
  payBalance,
  acceptBooking,
  confirmBookingPayment,
  declineBooking,
  completeBooking,
  customerSign,
  requestReschedule,
  respondReschedule,
  getArtistInboxSummary,
  reportCustomerNoShow,
  verifyCustomerNoShow,
  voidOrCreditNoteInvoice,
  getAllBookingsAdmin,
  getRecentBookingsAdmin,
  getBookingTimelineAdmin,
  getBookingTimeline,
  getTimelineRoleMessages,
  getBookingDetailsAdmin,
  updateAdminBookingNotes,
  recordBookingHistory,
  getBookingTimelineFromHistory,
  generateAndSaveBookingCustomPdf,
  generateAndSaveBalanceReceiptPdf,
}
