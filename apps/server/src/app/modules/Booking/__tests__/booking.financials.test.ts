import { describe, it } from 'node:test'
import assert from 'node:assert'
import {
  calculateBookingBreakdown,
  calculateArtistCancellationPenalty,
  resolveCancellationNoticeTexts,
  round2,
} from '../booking.utils'
import { DISCOUNT_STATUS, DISCOUNT_TYPES } from '@repo/db'

describe('Booking Financial Calculations (Ponytail Unit Tests)', () => {
  describe('round2 Helper', () => {
    it('accurately rounds floating numbers to 2 decimal places', () => {
      assert.strictEqual(round2(10.005), 10.01)
      assert.strictEqual(round2(10.004), 10.0)
      assert.strictEqual(round2(123.456), 123.46)
    })
  })

  describe('calculateBookingBreakdown', () => {
    it('calculates 20% deposit and 80% balance correctly without GST or discounts', () => {
      const breakdown = calculateBookingBreakdown({
        servicePrice: 100,
        travelFee: 20,
        parkingFee: 10,
        isArtistGstRegistered: false,
      })

      assert.strictEqual(breakdown.servicePrice, 100)
      assert.strictEqual(breakdown.travelFee, 20)
      assert.strictEqual(breakdown.parkingFee, 10)
      assert.strictEqual(breakdown.grossAmount, 130)
      assert.strictEqual(breakdown.serviceGst, 0)
      assert.strictEqual(breakdown.subtotal, 130)
      assert.strictEqual(breakdown.discountAmount, 0)
      assert.strictEqual(breakdown.totalBookingPrice, 130)

      // Deposit (20%) & Balance (80%)
      assert.strictEqual(breakdown.initialDepositAmount, 26) // 130 * 0.20
      assert.strictEqual(breakdown.balanceDueAmount, 104) // 130 - 26

      // Platform commission: 20% on servicePrice only ($100), not on travel/parking
      assert.strictEqual(breakdown.platformCommissionAmount, 20)
      assert.strictEqual(breakdown.platformCommissionGst, 2) // 10% GST on commission
      assert.strictEqual(breakdown.totalPlatformEarnings, 22)

      // Stripe Fees (1.65% + $0.30)
      // Deposit: 26 * 0.0165 + 0.30 = 0.429 + 0.30 = 0.729 -> 0.73
      assert.strictEqual(breakdown.stripeInitialFee, 0.73)
      assert.strictEqual(breakdown.platformNetEarnings, round2(22 - 0.73))

      // Balance: 104 * 0.0165 + 0.30 = 1.716 + 0.30 = 2.016 -> 2.02
      assert.strictEqual(breakdown.stripeBalanceFee, 2.02)

      // Artist Net Payout = subtotal (130) - totalPlatformEarnings (22) - stripeBalanceFee (2.02)
      // 130 - 22 - 2.02 = 105.98
      assert.strictEqual(breakdown.artistNetPayout, 105.98)
    })

    it('correctly applies 10% Australian GST when artist is GST-registered', () => {
      const breakdown = calculateBookingBreakdown({
        servicePrice: 200,
        travelFee: 0,
        parkingFee: 0,
        isArtistGstRegistered: true,
      })

      assert.strictEqual(breakdown.grossAmount, 200)
      assert.strictEqual(breakdown.serviceGst, 20) // 10% of 200
      assert.strictEqual(breakdown.subtotal, 220)
      assert.strictEqual(breakdown.totalBookingPrice, 220)

      assert.strictEqual(breakdown.initialDepositAmount, 44) // 220 * 0.20
      assert.strictEqual(breakdown.balanceDueAmount, 176) // 220 * 0.80

      // Commission is charged on base servicePrice ($200)
      assert.strictEqual(breakdown.platformCommissionAmount, 40)
      assert.strictEqual(breakdown.platformCommissionGst, 4)
      assert.strictEqual(breakdown.totalPlatformEarnings, 44)
    })

    it('applies percentage promo discounts within valid bounds and cap', () => {
      const promo: any = {
        status: DISCOUNT_STATUS.ACTIVE,
        startDate: new Date(Date.now() - 86400000),
        endDate: new Date(Date.now() + 86400000),
        minBookingValue: 50,
        usageLimit: 10,
        usageCount: 2,
        discountType: DISCOUNT_TYPES.PERCENTAGE,
        discountValue: 15, // 15%
        maxDiscountAmount: 25,
      }

      const breakdown = calculateBookingBreakdown({
        servicePrice: 200,
        isArtistGstRegistered: false,
        promoCode: promo,
      })

      // 15% of 200 = 30, but capped at maxDiscountAmount 25
      assert.strictEqual(breakdown.discountAmount, 25)
      assert.strictEqual(breakdown.amountAfterDiscount, 175)
      assert.strictEqual(breakdown.totalBookingPrice, 175)
      assert.strictEqual(breakdown.initialDepositAmount, 35) // 175 * 0.20
      assert.strictEqual(breakdown.balanceDueAmount, 140) // 175 * 0.80
    })

    it('applies wallet credit up to payable amount and handles full credit cover', () => {
      const breakdown = calculateBookingBreakdown({
        servicePrice: 100,
        usePlatformCredit: true,
        availableWalletCredit: 40,
      })

      assert.strictEqual(breakdown.subtotal, 100)
      assert.strictEqual(breakdown.platformCreditApplied, 40)
      assert.strictEqual(breakdown.totalBookingPrice, 60)
      assert.strictEqual(breakdown.initialDepositAmount, 12)
      assert.strictEqual(breakdown.balanceDueAmount, 48)
    })
  })

  describe('calculateArtistCancellationPenalty', () => {
    const penaltySettings = {
      lowMaxAmount: 300,
      mediumMaxAmount: 1500,
      low: { moreThan14Days: 20, sevenTo13Days: 30, within48Hours: 50 },
      medium: { moreThan14Days: 50, sevenTo13Days: 50, within48Hours: 100 },
      high: { moreThan14Days: 50, sevenTo13Days: 100, within48Hours: 250 },
    }

    it('assigns low tier ($100 - $300) penalties correctly across timeframes', () => {
      // > 14 days (14 * 24 = 336 hours)
      const res1 = calculateArtistCancellationPenalty(250, 350, penaltySettings)
      assert.strictEqual(res1.budgetTier, 'low')
      assert.strictEqual(res1.timeframeTier, 'moreThan14Days')
      assert.strictEqual(res1.penaltyAmount, 20)

      // 48 hours to 13 days (e.g. 72 hours)
      const res2 = calculateArtistCancellationPenalty(250, 72, penaltySettings)
      assert.strictEqual(res2.budgetTier, 'low')
      assert.strictEqual(res2.timeframeTier, 'sevenTo13Days')
      assert.strictEqual(res2.penaltyAmount, 30)

      // <= 48 hours (e.g. 24 hours)
      const res3 = calculateArtistCancellationPenalty(250, 24, penaltySettings)
      assert.strictEqual(res3.budgetTier, 'low')
      assert.strictEqual(res3.timeframeTier, 'within48Hours')
      assert.strictEqual(res3.penaltyAmount, 50)
    })

    it('assigns medium tier ($301 - $1500) penalties correctly across timeframes', () => {
      const res1 = calculateArtistCancellationPenalty(800, 360, penaltySettings)
      assert.strictEqual(res1.budgetTier, 'medium')
      assert.strictEqual(res1.timeframeTier, 'moreThan14Days')
      assert.strictEqual(res1.penaltyAmount, 50)

      const res2 = calculateArtistCancellationPenalty(800, 100, penaltySettings)
      assert.strictEqual(res2.budgetTier, 'medium')
      assert.strictEqual(res2.timeframeTier, 'sevenTo13Days')
      assert.strictEqual(res2.penaltyAmount, 50)

      const res3 = calculateArtistCancellationPenalty(800, 12, penaltySettings)
      assert.strictEqual(res3.budgetTier, 'medium')
      assert.strictEqual(res3.timeframeTier, 'within48Hours')
      assert.strictEqual(res3.penaltyAmount, 100)
    })

    it('assigns high tier (> $1500) penalties correctly across timeframes', () => {
      const res1 = calculateArtistCancellationPenalty(2000, 400, penaltySettings)
      assert.strictEqual(res1.budgetTier, 'high')
      assert.strictEqual(res1.timeframeTier, 'moreThan14Days')
      assert.strictEqual(res1.penaltyAmount, 50)

      const res2 = calculateArtistCancellationPenalty(2000, 96, penaltySettings)
      assert.strictEqual(res2.budgetTier, 'high')
      assert.strictEqual(res2.timeframeTier, 'sevenTo13Days')
      assert.strictEqual(res2.penaltyAmount, 100)

      const res3 = calculateArtistCancellationPenalty(2000, 2, penaltySettings)
      assert.strictEqual(res3.budgetTier, 'high')
      assert.strictEqual(res3.timeframeTier, 'within48Hours')
      assert.strictEqual(res3.penaltyAmount, 250)
    })
  })

  describe('resolveCancellationNoticeTexts', () => {
    it('informs customer and artist correctly before initial payment is made', () => {
      const booking = {
        status: 'pending',
        initialPayment: { status: 'pending' },
      }
      const notices = resolveCancellationNoticeTexts(booking)
      assert.match(notices.displayTextForCustomerBeforeCancelling, /not made any payment/)
      assert.match(notices.displayTextForProfessionalBeforeCancelling, /No payment has been charged/)
    })

    it('blocks cancellation when status is already terminal', () => {
      const booking = { status: 'completed' }
      const notices = resolveCancellationNoticeTexts(booking)
      assert.match(notices.displayTextForCustomerBeforeCancelling, /already completed/)
      assert.match(notices.displayTextForProfessionalBeforeCancelling, /already completed/)
    })
  })
})
