import { bookingStart } from '@app/libs/timezone'
import moment from 'moment-timezone'
import { DISCOUNT_STATUS, DISCOUNT_TYPES, type IPromoCodeDoc } from '@repo/db'

export interface ICalculateBookingBreakdownParams {
  servicePrice: number
  travelFee?: number
  parkingFee?: number
  isArtistGstRegistered?: boolean
  promoCode?: IPromoCodeDoc | null
  usePlatformCredit?: boolean
  availableWalletCredit?: number
  platformCommissionPercent?: number // default 20
  gstPercent?: number // default 10
}

export interface IBookingFinancialBreakdown {
  servicePrice: number
  travelFee: number
  parkingFee: number
  grossAmount: number
  serviceGst: number
  subtotal: number
  discountAmount: number
  amountAfterDiscount: number
  platformCreditApplied: number
  totalBookingPrice: number // Total final payable by customer

  // 20% / 80% Stage Split:
  initialDepositAmount: number // 20%
  balanceDueAmount: number // 80%

  // Platform & Artist Shared Ledger:
  platformCommissionPercentage: number
  platformCommissionAmount: number
  platformCommissionGst: number
  totalPlatformEarnings: number
  platformNetEarnings: number // Platform net earnings after deducting absorbed initial Stripe fee

  // Stripe Fees:
  stripeInitialFee: number // Absorbed by platform
  stripeBalanceFee: number // Absorbed by artist
  artistNetPayout: number // Final payout transferred to artist
}

export const round2 = (num: number): number => {
  return Math.round((num + Number.EPSILON) * 100) / 100
}

/** Stripe refuses an AUD charge below this. */
export const STRIPE_MIN_CHARGE_AUD = 0.5

export const calculateBookingBreakdown = (
  params: ICalculateBookingBreakdownParams
): IBookingFinancialBreakdown => {
  const servicePrice = Math.max(0, params.servicePrice || 0)
  const travelFee = Math.max(0, params.travelFee || 0)
  const parkingFee = Math.max(0, params.parkingFee || 0)
  const grossAmount = round2(servicePrice + travelFee + parkingFee)

  const gstPercent = params.gstPercent ?? 10
  const platformCommissionPercent = params.platformCommissionPercent ?? 20

  // 1. Service GST (Only if artist is GST registered with Australian ABN)
  const isArtistGstRegistered = Boolean(params.isArtistGstRegistered)
  const serviceGst = isArtistGstRegistered ? round2(grossAmount * (gstPercent / 100)) : 0

  const subtotal = round2(grossAmount + serviceGst)

  // 2. Promo Code Calculation
  let discountAmount = 0
  const promo = params.promoCode
  if (promo && promo.status === DISCOUNT_STATUS.ACTIVE) {
    const now = new Date()
    const isDateValid = promo.startDate <= now && now <= promo.endDate
    const isMinMet = grossAmount >= (promo.minBookingValue || 0)
    const hasUsageLeft = promo.usageLimit > (promo.usageCount || 0)

    if (isDateValid && isMinMet && hasUsageLeft) {
      if (promo.discountType === DISCOUNT_TYPES.PERCENTAGE) {
        let disc = round2(grossAmount * (promo.discountValue / 100))
        if (promo.maxDiscountAmount && promo.maxDiscountAmount > 0) {
          disc = Math.min(disc, promo.maxDiscountAmount)
        }
        discountAmount = disc
      } else {
        // FIXED discount
        discountAmount = round2(promo.discountValue)
      }
      discountAmount = Math.min(discountAmount, subtotal)
    }
  }

  const amountAfterDiscount = round2(Math.max(0, subtotal - discountAmount))

  // 3. Platform Credit (Wallet) Application
  let platformCreditApplied = 0
  if (params.usePlatformCredit && (params.availableWalletCredit || 0) > 0) {
    platformCreditApplied = round2(Math.min(params.availableWalletCredit || 0, amountAfterDiscount))
  }

  // 4. Final Card Amount Payable
  let totalBookingPrice = round2(Math.max(0, amountAfterDiscount - platformCreditApplied))

  // Card part too small for Stripe: use a little less wallet credit
  if (totalBookingPrice > 0 && totalBookingPrice < STRIPE_MIN_CHARGE_AUD) {
    const shortfall = round2(STRIPE_MIN_CHARGE_AUD - totalBookingPrice)
    if (platformCreditApplied >= shortfall) {
      platformCreditApplied = round2(platformCreditApplied - shortfall)
      totalBookingPrice = STRIPE_MIN_CHARGE_AUD
    }
  }

  // 5. 20% Initial Deposit & 80% Balance Split
  let initialDepositAmount = 0
  let balanceDueAmount = 0
  if (totalBookingPrice > 0) {
    initialDepositAmount = Math.max(
      round2(totalBookingPrice * 0.2),
      Math.min(STRIPE_MIN_CHARGE_AUD, totalBookingPrice)
    )
    // A balance Stripe could not charge later is taken up front
    if (round2(totalBookingPrice - initialDepositAmount) < STRIPE_MIN_CHARGE_AUD) {
      initialDepositAmount = totalBookingPrice
    }
    balanceDueAmount = round2(totalBookingPrice - initialDepositAmount)
  }

  // 6. Platform Facilitation Commission & GST on Commission
  // Commission is charged strictly on servicePrice (Core Service Value).
  // Travel Fee and Parking Fee are 100% direct cost pass-through reimbursements to the artist.
  let platformCommissionAmount = round2(servicePrice * (platformCommissionPercent / 100))
  let platformCommissionGst = round2(platformCommissionAmount * (gstPercent / 100))

  // A professional's own code comes out of their payout; an admin offer is platform funded.
  const artistDiscount = promo?.isAdminOffer === false ? discountAmount : 0
  // The platform cannot take more commission than such a booking brings in
  const collectible = round2(subtotal - artistDiscount)
  if (artistDiscount > 0 && round2(platformCommissionAmount + platformCommissionGst) > collectible) {
    platformCommissionAmount = round2(collectible / (1 + gstPercent / 100))
    platformCommissionGst = round2(collectible - platformCommissionAmount)
  }
  const totalPlatformEarnings = round2(platformCommissionAmount + platformCommissionGst)

  // 7. Stripe Processing Fees (Australia: 1.65% + $0.30 AUD)
  // Initial 20% Fee -> Absorbed by Platform
  const stripeInitialFee =
    initialDepositAmount > 0 ? round2(initialDepositAmount * 0.0165 + 0.3) : 0

  // Platform Net Earnings after absorbing initial Stripe fee
  const platformNetEarnings = round2(Math.max(0, totalPlatformEarnings - stripeInitialFee))

  // Balance 80% Fee -> Absorbed by Artist
  const stripeBalanceFee = balanceDueAmount > 0 ? round2(balanceDueAmount * 0.0165 + 0.3) : 0

  // 8. Artist Net Payout
  // Artist Gross = subtotal (gross + service GST)
  // Deductions = own promo discount + platform total earnings + stripe balance fee
  const artistNetPayout = round2(
    Math.max(0, subtotal - artistDiscount - totalPlatformEarnings - stripeBalanceFee)
  )

  return {
    servicePrice,
    travelFee,
    parkingFee,
    grossAmount,
    serviceGst,
    subtotal,
    discountAmount,
    amountAfterDiscount,
    platformCreditApplied,
    totalBookingPrice,
    initialDepositAmount,
    balanceDueAmount,
    platformCommissionPercentage: platformCommissionPercent,
    platformCommissionAmount,
    platformCommissionGst,
    totalPlatformEarnings,
    platformNetEarnings,
    stripeInitialFee,
    stripeBalanceFee,
    artistNetPayout,
  }
}

/**
 * How much of a saved booking's discount came out of the professional's payout, read back
 * from the stored amounts (0 for admin offers and for bookings made before this rule).
 */
export const artistFundedDiscount = (booking: any): number => {
  if (!(booking.discountAmount > 0)) return 0
  const payoutWithoutIt = round2(
    (booking.grossAmount || 0) +
      (booking.gstAmount || 0) -
      (booking.platformCommissionAmount || 0) -
      (booking.platformCommissionGst || 0) -
      (booking.stripeBalanceFee || 0)
  )
  const gap = round2(payoutWithoutIt - (booking.artistNetPayout || 0))
  return gap > 0.01 ? Math.min(booking.discountAmount, gap) : 0
}

/** What the platform takes and the professional gets, including the professional's own documents. */
const PROFESSIONAL_ONLY_FIELDS = [
  'artistNetPayout',
  'artistPayout',
  'artistNetShare',
  'platformCommissionPercentage',
  'platformCommissionAmount',
  'platformCommissionGst',
  'totalPlatformEarnings',
  'stripeInitialFee',
  'stripeBalanceFee',
  'stripeAdvanceFee',
  'stripeFeeBorne',
  'advanceNetToArtist',
  'marketplaceFee',
  'marketplaceFeeGst',
  'artistStripeInvoiceId',
  'artistStripeInvoiceUrl',
  'artistStripeInvoicePdf',
  'artistCustomPdf',
]

/**
 * A response as this viewer may see it: admin notes are for admins, money between the platform
 * and the professional is for that professional and admins. Returns a copy.
 */
export const forViewer = <T>(data: T, user?: { _id?: any; role?: string | undefined } | null): T => {
  if (data == null || user?.role === 'admin' || user?.role === 'super_admin') return data
  const viewerId = user?._id ? String(user._id) : null
  const strip = (node: any, isProfessional: boolean) => {
    if (!node || typeof node !== 'object') return
    // Whose booking this is decides it: a professional can also book someone else
    const owner = node.artist ?? node.booking?.artist
    const ownerId = typeof owner === 'string' ? owner : owner?._id || owner?.id
    const mayKeep = ownerId ? String(ownerId) === viewerId : isProfessional
    if (!mayKeep) for (const field of PROFESSIONAL_ONLY_FIELDS) delete node[field]
    for (const child of Object.values(node)) strip(child, mayKeep)
  }
  const copy = hideAdminNotes(data, user?.role)
  strip(copy, user?.role === 'artist')
  return copy
}

/**
 * What a cancelled booking still pays the professional: their part of a late cancellation
 * (`cancellationFeeCharged` is the kept deposit plus that part), otherwise nothing.
 */
export const cancelledArtistPayout = (booking: any): number =>
  booking.depositForfeited
    ? round2(
        Math.max(0, (booking.cancellationFeeCharged || 0) - (booking.initialPayment?.amount || 0))
      )
    : 0

/** Admin internal notes never leave the server for anyone but an admin. */
export const hideAdminNotes = <T>(data: T, role?: string): T => {
  if (data == null || role === 'admin' || role === 'super_admin') return data
  return JSON.parse(
    JSON.stringify(data, (key, value) => (key === 'adminNotes' ? undefined : value))
  )
}

/** A reschedule nobody answered dies with the booking. */
export const closePendingReschedule = (booking: any) => {
  if (booking.rescheduleRequest?.status !== 'pending') return
  booking.rescheduleRequest.status = 'declined'
  booking.rescheduleRequest.respondedAt = new Date()
  booking.rescheduleRequest.declineReason = 'Closed: the booking is no longer open'
}

/**
 * Late cancel (< 24h) of a fully paid normal booking. Wallet credit counts as money paid,
 * so it is not restored separately: the client gets 50% of the professional's payout,
 * never more than what was paid on top of the deposit.
 */
export const calculateLateCancelSplit = (booking: {
  initialPayment?: any
  balancePayment?: any
  platformCreditApplied?: number
  artistNetPayout?: number
}) => {
  // A 100% promo marks both stages 'captured' with nothing collected: nothing to split
  const collected =
    (booking.initialPayment?.amount || 0) +
    (booking.balancePayment?.amount || 0) +
    (booking.platformCreditApplied || 0)
  const isFullyPaid =
    booking.initialPayment?.status === 'captured' &&
    booking.balancePayment?.status === 'captured' &&
    collected > 0
  const paidBeyondDeposit = round2(
    (booking.balancePayment?.amount || 0) + (booking.platformCreditApplied || 0)
  )
  const payout = booking.artistNetPayout || 0
  const half = round2(payout * 0.5)

  return {
    isFullyPaid,
    customerCredit: Math.min(half, paidBeyondDeposit),
    artistShare: round2(payout - half),
  }
}

/**
 * What would reach the client's wallet if they cancelled late (the cancel rules in one number,
 * so the app does not need the professional's payout). Undefined when there is nothing to cancel.
 */
export const lateCancellationCredit = (booking: any): number | undefined => {
  if (!['requested', 'accepted', 'confirmed', 'rescheduled'].includes(booking.status)) return
  if (booking.initialPayment?.status !== 'captured') return
  const restored = booking.platformCreditApplied || 0

  if (booking.source === 'quote') {
    const balance = booking.balancePayment
    const { customerCredit } = calculateQuoteCancellation({
      by: 'customer',
      isLate: true,
      depositPaid: booking.initialPayment.amount || 0,
      balancePaid: balance?.status === 'captured' ? balance.amount || 0 : 0,
      depositFee: booking.stripeInitialFee || 0,
      balanceFee: booking.stripeBalanceFee || 0,
      advanceAmount: booking.advancePayment?.amount || 0,
    })
    return round2(customerCredit + restored)
  }

  const split = calculateLateCancelSplit(booking)
  return split.isFullyPaid ? split.customerCredit : restored
}

/**
 * A tiny card part leaves a zero balance that counts as 'captured' before anything is charged,
 * so the deposit must have gone through too (or there was nothing left to pay by card).
 */
export const isBookingPaidInFull = (booking: {
  initialPayment?: any
  balancePayment?: any
}): boolean =>
  booking.balancePayment?.status === 'captured' &&
  (booking.initialPayment?.status === 'captured' || !booking.initialPayment?.amount)

// ==================== QUOTE BOOKINGS (20% now, 80% seven days before) ====================

export const QUOTE_DEPOSIT_PERCENT = 20
export const QUOTE_ADVANCE_PERCENT = 30
export const QUOTE_BALANCE_DAYS_BEFORE = 7 // the 80% is charged this many days before; also the "late" window
export const QUOTE_CREDIT_MONTHS = 36

export const isQuoteLate = (hoursUntilAppointment: number): boolean =>
  hoursUntilAppointment <= QUOTE_BALANCE_DAYS_BEFORE * 24

export interface ICalculateQuoteBreakdownParams {
  quotedAmount: number // artist price, EXCLUDING GST
  travelFee?: number
  parkingFee?: number
  isArtistGstRegistered?: boolean
  platformCommissionPercent?: number // default 20
  gstPercent?: number // default 10
}

export interface IQuoteFinancialBreakdown {
  servicePrice: number
  travelFee: number
  parkingFee: number
  grossAmount: number
  serviceGst: number
  totalBookingPrice: number // what the customer pays in total (incl. GST)
  initialDepositAmount: number // 20%
  advanceAmount: number // 30%
  balanceDueAmount: number // remainder (80%)
  upfrontAmount: number // charged on accept: the deposit, or everything when booked late
  platformCommissionPercentage: number
  platformCommissionAmount: number
  platformCommissionGst: number
  totalPlatformEarnings: number
  stripeInitialFee: number // platform pays
  stripeAdvanceFee: number // the balance fee, taken out of the artist's 30%
  stripeBalanceFee: number // artist pays
  advanceNetToArtist: number // 30% - fee, sent as soon as the 80% is captured
  artistNetPayout: number // artist's TOTAL net (advance part included)
}

/**
 * Money maths for a quote booking. Promo codes and platform credit are not
 * supported for quotes in v1, so the customer total equals price + GST.
 * The balance is ALWAYS the remainder so cents never go missing.
 */
export const calculateQuoteBreakdown = (
  params: ICalculateQuoteBreakdownParams & { chargeAllNow?: boolean }
): IQuoteFinancialBreakdown => {
  const servicePrice = Math.max(0, params.quotedAmount || 0)
  const travelFee = Math.max(0, params.travelFee || 0)
  const parkingFee = Math.max(0, params.parkingFee || 0)
  const grossAmount = round2(servicePrice + travelFee + parkingFee)

  const gstPercent = params.gstPercent ?? 10
  const platformCommissionPercent = params.platformCommissionPercent ?? 20

  const serviceGst = params.isArtistGstRegistered ? round2(grossAmount * (gstPercent / 100)) : 0
  const totalBookingPrice = round2(grossAmount + serviceGst)

  const initialDepositAmount = round2(totalBookingPrice * (QUOTE_DEPOSIT_PERCENT / 100))
  const advanceAmount = round2(totalBookingPrice * (QUOTE_ADVANCE_PERCENT / 100))
  // The 30% advance is the artist's share paid OUT of the 80%, not a separate customer charge.
  const balanceDueAmount = round2(totalBookingPrice - initialDepositAmount)
  const upfrontAmount = params.chargeAllNow ? totalBookingPrice : initialDepositAmount

  const platformCommissionAmount = round2(servicePrice * (platformCommissionPercent / 100))
  const platformCommissionGst = round2(platformCommissionAmount * (gstPercent / 100))
  const totalPlatformEarnings = round2(platformCommissionAmount + platformCommissionGst)

  const feeOn = (amount: number) => (amount > 0 ? round2(amount * 0.0165 + 0.3 + 1e-9) : 0)
  let stripeInitialFee = feeOn(initialDepositAmount)
  let stripeBalanceFee = feeOn(balanceDueAmount)
  if (params.chargeAllNow && totalBookingPrice > 0) {
    // One charge, one fee: split it by share.
    const fee = feeOn(totalBookingPrice)
    stripeInitialFee = round2((fee * initialDepositAmount) / totalBookingPrice)
    stripeBalanceFee = round2(fee - stripeInitialFee)
  }
  const stripeAdvanceFee = stripeBalanceFee

  const artistNetPayout = round2(
    Math.max(0, totalBookingPrice - totalPlatformEarnings - stripeBalanceFee)
  )
  const advanceNetToArtist = round2(Math.max(0, advanceAmount - stripeAdvanceFee))

  return {
    servicePrice,
    travelFee,
    parkingFee,
    grossAmount,
    serviceGst,
    totalBookingPrice,
    initialDepositAmount,
    advanceAmount,
    balanceDueAmount,
    upfrontAmount,
    platformCommissionPercentage: platformCommissionPercent,
    platformCommissionAmount,
    platformCommissionGst,
    totalPlatformEarnings,
    stripeInitialFee,
    stripeAdvanceFee,
    stripeBalanceFee,
    advanceNetToArtist,
    artistNetPayout,
  }
}

export type TQuoteCancelBy = 'customer' | 'artist' | 'artist_no_show'

export interface IQuoteCancellationInput {
  by: TQuoteCancelBy
  isLate: boolean
  depositPaid: number // 0 if not captured
  balancePaid: number // 0 if not captured
  depositFee: number
  balanceFee: number
  advanceAmount: number // artist's 30% (gross, before fee)
}

export interface IQuoteCancellationResult {
  customerCredit: number // wallet credit
  artistTotal: number // what the artist should end up holding
  platformKeeps: number
  processingFee: number // fee not given back to anyone
}

/** Who gets what when an accepted quote booking is cancelled. */
export const calculateQuoteCancellation = (
  input: IQuoteCancellationInput
): IQuoteCancellationResult => {
  const paid = round2(input.depositPaid + input.balancePaid)
  const fees = round2(
    (input.depositPaid > 0 ? input.depositFee : 0) + (input.balancePaid > 0 ? input.balanceFee : 0)
  )

  if (input.by === 'artist_no_show') {
    return { customerCredit: paid, artistTotal: 0, platformKeeps: 0, processingFee: 0 }
  }

  // Professional cancels, or the customer cancels early: everything back except Stripe fees.
  if (input.by === 'artist' || !input.isLate) {
    const customerCredit = round2(Math.max(0, paid - fees))
    return { customerCredit, artistTotal: 0, platformKeeps: 0, processingFee: round2(paid - customerCredit) }
  }

  // Late customer cancel: the platform keeps the deposit.
  if (input.balancePaid <= 0) {
    return { customerCredit: 0, artistTotal: 0, platformKeeps: input.depositPaid, processingFee: 0 }
  }

  // The artist keeps the 30%; what is left of the 80% after the fee is split in half.
  const advance = Math.min(input.advanceAmount, input.balancePaid)
  const processingFee = Math.min(input.balanceFee, round2(input.balancePaid - advance))
  const pool = round2(input.balancePaid - advance - processingFee)
  const customerCredit = round2(pool / 2)
  return {
    customerCredit,
    artistTotal: round2(advance + pool - customerCredit),
    platformKeeps: input.depositPaid,
    processingFee,
  }
}

export interface IArtistCancellationPenaltyResult {
  budgetTier: 'low' | 'medium' | 'high'
  timeframeTier: 'moreThan14Days' | 'sevenTo13Days' | 'within48Hours'
  penaltyAmount: number
  hoursUntilAppointment: number
}

export const calculateArtistCancellationPenalty = (
  bookingAmount: number,
  hoursUntilAppointment: number,
  settings: {
    lowMaxAmount: number
    mediumMaxAmount: number
    low: { moreThan14Days: number; sevenTo13Days: number; within48Hours: number }
    medium: { moreThan14Days: number; sevenTo13Days: number; within48Hours: number }
    high: { moreThan14Days: number; sevenTo13Days: number; within48Hours: number }
  }
): IArtistCancellationPenaltyResult => {
  const amount = Math.max(0, bookingAmount || 0)

  // 1. Determine Budget Tier
  let budgetTier: 'low' | 'medium' | 'high' = 'low'
  if (amount <= settings.lowMaxAmount) {
    budgetTier = 'low'
  } else if (amount <= settings.mediumMaxAmount) {
    budgetTier = 'medium'
  } else {
    budgetTier = 'high'
  }

  // 2. Determine Timeframe Tier
  let timeframeTier: 'moreThan14Days' | 'sevenTo13Days' | 'within48Hours' = 'within48Hours'
  if (hoursUntilAppointment >= 14 * 24) {
    timeframeTier = 'moreThan14Days'
  } else if (hoursUntilAppointment > 48) {
    // 13 days down to before 48 hours (covers 48 hours up to 14 days)
    timeframeTier = 'sevenTo13Days'
  } else {
    // Within 48 hours of scheduled commencement time
    timeframeTier = 'within48Hours'
  }

  const penaltyAmount = settings[budgetTier][timeframeTier] || 0

  return {
    budgetTier,
    timeframeTier,
    penaltyAmount,
    hoursUntilAppointment,
  }
}

/**
 * Calculate Great-Circle Distance between two [lng, lat] coordinates in kilometers using Haversine formula
 */
export const calculateDistanceKm = (
  coords1: [number, number],
  coords2: [number, number]
): number => {
  const [lng1, lat1] = coords1
  const [lng2, lat2] = coords2

  console.log({
    coords1,
    coords2,
  })

  const toRad = (deg: number) => (deg * Math.PI) / 180
  const R = 6371 // Earth radius in km

  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2)

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  return round2(R * c)
}

/**
 * Resolves the single primary PDF invoice URL that the UI should display to the user
 * based on the viewer's role, the booking status, and payment stages.
 */
export const resolveFinalDisplayedPdfUrl = (
  booking: any,
  role?: string,
  viewerId?: unknown
): {
  finalDisplayedPdfUrl: string | null
  pdfType: 'invoice' | 'rcti' | 'receipt' | 'credit_note' | null
  label: string
} => {
  // A professional who booked someone else is the customer of that booking
  const artistId = booking.artist?._id || booking.artist
  const isArtist =
    role === 'artist' && (!viewerId || !artistId || String(artistId) === String(viewerId))
  const isCancelled =
    booking.status === 'cancelled' ||
    booking.status === 'declined' ||
    booking.status === 'no_show'

  // 1. Cancelled / Declined bookings -> Show Credit Note (if exists) or customer invoice.
  // The professional never gets the client's documents: only their own (below).
  if (isCancelled && isArtist) {
    const ownUrl = booking.artistCustomPdf || booking.artistStripeInvoicePdf || null
    return {
      finalDisplayedPdfUrl: ownUrl,
      pdfType: ownUrl ? 'rcti' : null,
      label: ownUrl ? 'Professional Adjustment Note / RCTI' : 'No Document',
    }
  }
  if (isCancelled) {
    const creditNoteUrl =
      booking.customCreditNotePdf || booking.creditNotePdfUrl || null
    if (creditNoteUrl) {
      return {
        finalDisplayedPdfUrl: creditNoteUrl,
        pdfType: 'credit_note',
        label: 'Adjustment / Credit Note',
      }
    }
    const invUrl = booking.customPdf || booking.stripeInvoicePdf || null
    return {
      finalDisplayedPdfUrl: invUrl,
      pdfType: invUrl ? 'invoice' : null,
      label: invUrl ? 'Cancelled Booking Invoice' : 'No Document',
    }
  }

  // 2. Artist View -> Show RCTI (Artist Custom PDF or Stripe RCTI)
  if (isArtist) {
    const rctiUrl =
      booking.artistCustomPdf || booking.artistStripeInvoicePdf || null
    return {
      finalDisplayedPdfUrl: rctiUrl,
      pdfType: rctiUrl ? 'rcti' : null,
      label: rctiUrl ? 'Recipient Created Tax Invoice (RCTI)' : 'Pending Settlement',
    }
  }

  // 3. Client / Admin View
  // If 80% balance is captured -> Show Payment Receipt if requested or Final Master Invoice
  const isBalancePaid = booking.balancePayment?.status === 'captured'
  const isInitialPaid = booking.initialPayment?.status === 'captured'

  if (isBalancePaid) {
    const finalInvoiceUrl =
      booking.customPdf ||
      booking.stripeInvoicePdf ||
      booking.customReceiptPdf ||
      null
    return {
      finalDisplayedPdfUrl: finalInvoiceUrl,
      pdfType: finalInvoiceUrl ? 'invoice' : null,
      label: finalInvoiceUrl ? 'Tax Invoice (Paid in Full)' : 'Pending Invoice',
    }
  }

  if (isInitialPaid) {
    const depositInvoiceUrl =
      booking.customPdf || booking.stripeInvoicePdf || null
    return {
      finalDisplayedPdfUrl: depositInvoiceUrl,
      pdfType: depositInvoiceUrl ? 'invoice' : null,
      label: depositInvoiceUrl ? 'Tax Invoice (Deposit Paid)' : 'Pending Invoice',
    }
  }

  // Pending / Unpaid booking request
  const unpaidInvoiceUrl =
    booking.customPdf || booking.stripeInvoicePdf || null
  return {
    finalDisplayedPdfUrl: unpaidInvoiceUrl,
    pdfType: unpaidInvoiceUrl ? 'invoice' : null,
    label: unpaidInvoiceUrl ? 'Proforma Invoice (Unpaid)' : 'Payment Pending',
  }
}

/**
 * Calculates pre-cancellation policy notice messages for both Customer and Professional.
 * Directly informs each party in second-person ("you") of exact financial and account consequences
 * according to current booking status, payment status, tier budget, timeframe, and platform policies.
 */
export const resolveCancellationNoticeTexts = (
  booking: any,
  platformSettings?: any
): {
  displayTextForCustomerBeforeCancelling: string
  displayTextForProfessionalBeforeCancelling: string
} => {
  const status = booking.status

  // Terminal / non-cancellable statuses
  if (
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'declined' ||
    status === 'no_show'
  ) {
    return {
      displayTextForCustomerBeforeCancelling: `This booking is already ${status} and cannot be cancelled.`,
      displayTextForProfessionalBeforeCancelling: `This booking is already ${status} and cannot be cancelled.`,
    }
  }

  if (status === 'in_progress') {
    return {
      displayTextForCustomerBeforeCancelling:
        'The appointment is currently in progress. You cannot cancel once service delivery has begun.',
      displayTextForProfessionalBeforeCancelling:
        'The appointment is currently in progress. You cannot cancel once service delivery has begun.',
    }
  }

  const isInitialPaid = booking.initialPayment?.status === 'captured'
  const isBalancePaid =
    booking.balancePayment?.status === 'captured' &&
    (booking.balancePayment?.amount || 0) > 0

  // Accepted quote bookings have their own money rules (7-day late window)
  if (booking.source === 'quote' && isInitialPaid) {
    const start = bookingStart(booking)
    const hours = start.diff(moment(), 'hours', true)
    const base = {
      isLate: isQuoteLate(hours),
      depositPaid: booking.initialPayment?.amount || 0,
      balancePaid: isBalancePaid ? booking.balancePayment?.amount || 0 : 0,
      depositFee: booking.stripeInitialFee || 0,
      balanceFee: booking.stripeBalanceFee || 0,
      advanceAmount: booking.advancePayment?.amount || 0,
    }
    const mine = calculateQuoteCancellation({ ...base, by: 'customer' })
    const theirs = calculateQuoteCancellation({ ...base, by: 'artist' })
    const penalty = platformSettings
      ? calculateArtistCancellationPenalty(booking.totalBookingPrice || 0, hours, platformSettings)
          .penaltyAmount
      : 0
    return {
      displayTextForCustomerBeforeCancelling: `If you cancel now you will receive $${mine.customerCredit} AUD as Platform Credit (valid ${QUOTE_CREDIT_MONTHS} months)${mine.platformKeeps > 0 ? `. The $${mine.platformKeeps} AUD deposit is not refundable within ${QUOTE_BALANCE_DAYS_BEFORE} days of the booking` : ''}.`,
      displayTextForProfessionalBeforeCancelling: `If you cancel now the client gets $${theirs.customerCredit} AUD back, any advance paid to you is taken back${penalty > 0 ? `, and a $${penalty} AUD penalty applies` : ''}.`,
    }
  }

  // 1. Pre-payment / Requested status (before customer pays deposit)
  if (!isInitialPaid) {
    return {
      displayTextForCustomerBeforeCancelling:
        'You have not made any payment for this booking yet. If you cancel now, your booking request will be withdrawn immediately without any charges or penalties.',
      displayTextForProfessionalBeforeCancelling:
        'No payment has been charged for this booking yet. If you cancel or decline now, the booking request will be dismissed with no fee or penalty applied to your account.',
    }
  }

  // Calculate hours until appointment
  const appointmentDateTime = bookingStart(booking)
  const hoursUntilAppointment = appointmentDateTime.diff(moment(), 'hours', true)

  // 2. Customer side cancellation notice
  let customerNotice = ''
  const depositAmount = booking.initialPayment?.amount || 0
  const totalPaid = round2(depositAmount + (isBalancePaid ? (booking.balancePayment?.amount || 0) : 0))
  const initialStripeFee = booking.stripeInitialFee || 0
  const balanceStripeFee = booking.stripeBalanceFee || 0
  const totalStripeFee = round2(initialStripeFee + (isBalancePaid ? balanceStripeFee : 0))

  if (hoursUntilAppointment >= 24) {
    const refundCredit = round2(Math.max(0, totalPaid - totalStripeFee))
    customerNotice = `You are cancelling more than 24 hours before your appointment. In accordance with our cancellation policy, you will receive $${refundCredit} AUD as Platform Credit (your total paid $${totalPaid} AUD minus $${totalStripeFee} AUD payment processing fee), valid for 12 months.`
  } else {
    // Late cancellation (< 24h)
    const lateSplit = calculateLateCancelSplit(booking)
    if (lateSplit.isFullyPaid) {
      const customerCreditAmount = lateSplit.customerCredit
      customerNotice = `You are cancelling within 24 hours of your appointment. Under our late cancellation policy, your initial 20% deposit ($${depositAmount} AUD) is forfeited, and you will receive 50% of the professional service share ($${customerCreditAmount} AUD) as Platform Credit in your wallet.`
    } else {
      customerNotice = `You are cancelling within 24 hours of your appointment. Under our late cancellation policy, your initial 20% deposit payment ($${depositAmount} AUD) is non-refundable and will be forfeited.`
    }
  }

  // 3. Professional side cancellation notice
  let professionalNotice = ''
  if (platformSettings) {
    const bookingAmount = booking.totalBookingPrice || booking.grossAmount || 0
    const penaltyCalc = calculateArtistCancellationPenalty(
      bookingAmount,
      hoursUntilAppointment,
      platformSettings
    )

    let timeframeLabel = 'within 48 hours of the scheduled commencement time'
    if (penaltyCalc.timeframeTier === 'moreThan14Days') {
      timeframeLabel = '14 or more days before the scheduled appointment'
    } else if (penaltyCalc.timeframeTier === 'sevenTo13Days') {
      timeframeLabel = 'between 48 hours and 13 days before the scheduled appointment'
    }

    if (hoursUntilAppointment <= 48) {
      professionalNotice = `You are cancelling within 48 hours of the confirmed appointment (${penaltyCalc.budgetTier.toUpperCase()} ticket booking of $${bookingAmount} AUD). If you cancel now, you will incur a cancellation fee of $${penaltyCalc.penaltyAmount} AUD and your account will be immediately suspended for review under our reliability terms.`
    } else {
      professionalNotice = `You are cancelling ${timeframeLabel} for a confirmed ${penaltyCalc.budgetTier.toUpperCase()} ticket booking of $${bookingAmount} AUD. If you proceed with cancellation, a professional cancellation fee of $${penaltyCalc.penaltyAmount} AUD will be charged to your account, and your profile will be temporarily hidden from customer discovery until resolved.`
    }
  } else {
    // Fallback if settings not provided
    professionalNotice =
      'If you cancel this confirmed booking, professional cancellation fees will apply based on your booking ticket size and notice timeframe, and your account may face temporary restrictions or suspension.'
  }

  return {
    displayTextForCustomerBeforeCancelling: customerNotice,
    displayTextForProfessionalBeforeCancelling: professionalNotice,
  }
}

