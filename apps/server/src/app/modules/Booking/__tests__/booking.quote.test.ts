import { describe, it } from 'node:test'
import assert from 'node:assert'
import { calculateQuoteBreakdown, calculateQuoteCancellation, isQuoteLate } from '../booking.utils'

describe('calculateQuoteBreakdown (20% now, 80% later, 30% advance out of the 80%)', () => {
  it('matches the rules doc example: $1,000', () => {
    const b = calculateQuoteBreakdown({ quotedAmount: 1000, isArtistGstRegistered: false })
    assert.strictEqual(b.initialDepositAmount, 200)
    assert.strictEqual(b.balanceDueAmount, 800)
    assert.strictEqual(b.advanceAmount, 300)
    assert.strictEqual(b.upfrontAmount, 200)
    assert.strictEqual(b.stripeInitialFee, 3.6)
    assert.strictEqual(b.stripeBalanceFee, 13.5)
    assert.strictEqual(b.advanceNetToArtist, 286.5)
    assert.strictEqual(b.artistNetPayout, 766.5) // 1000 - 220 platform (incl. GST) - 13.50 fee
    assert.strictEqual(b.travelFee, 0)
  })

  it('charges everything at once when booked late, with one Stripe fee', () => {
    const b = calculateQuoteBreakdown({ quotedAmount: 1000, chargeAllNow: true })
    assert.strictEqual(b.upfrontAmount, 1000)
    assert.strictEqual(Math.round((b.stripeInitialFee + b.stripeBalanceFee) * 100), 1680)
  })

  it('always makes deposit + balance equal the total (no lost cents)', () => {
    for (const amount of [33.33, 99.99, 1234.57, 0.07, 5000]) {
      const b = calculateQuoteBreakdown({ quotedAmount: amount, isArtistGstRegistered: true })
      assert.strictEqual(
        Math.round((b.initialDepositAmount + b.balanceDueAmount) * 100),
        Math.round(b.totalBookingPrice * 100)
      )
    }
  })

  it('returns zeros for a zero quote', () => {
    const b = calculateQuoteBreakdown({ quotedAmount: 0 })
    assert.strictEqual(b.totalBookingPrice, 0)
    assert.strictEqual(b.stripeBalanceFee, 0)
    assert.strictEqual(b.artistNetPayout, 0)
  })
})

describe('calculateQuoteCancellation (docs/Quote-Cancellation-Rules.md)', () => {
  const base = { depositPaid: 200, depositFee: 3.6, balanceFee: 13.5, advanceAmount: 300 }
  const run = (by: 'customer' | 'artist' | 'artist_no_show', isLate: boolean, balancePaid: number) => {
    const r = calculateQuoteCancellation({ ...base, by, isLate, balancePaid })
    return [r.customerCredit, r.artistTotal, r.platformKeeps]
  }

  it('late means 7 days or less', () => {
    assert.strictEqual(isQuoteLate(7 * 24), true)
    assert.strictEqual(isQuoteLate(7 * 24 + 1), false)
  })

  it('customer cancels', () => {
    assert.deepStrictEqual(run('customer', false, 0), [196.4, 0, 0])
    assert.deepStrictEqual(run('customer', true, 800), [243.25, 543.25, 200])
    assert.deepStrictEqual(run('customer', true, 0), [0, 0, 200])
  })

  it('professional cancels: customer gets everything back except Stripe fees', () => {
    assert.deepStrictEqual(run('artist', false, 0), [196.4, 0, 0])
    assert.deepStrictEqual(run('artist', true, 800), [982.9, 0, 0])
    assert.deepStrictEqual(run('artist', true, 0), [196.4, 0, 0])
  })

  it('professional no-show: customer gets the full amount', () => {
    assert.deepStrictEqual(run('artist_no_show', true, 800), [1000, 0, 0])
  })
})
