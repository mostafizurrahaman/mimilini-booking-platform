/** Promo codes as used by a booking: which code applies, and holding a use of it. */
import { PromoCode, PromoCodeUsage } from '@repo/db'
import { AppError } from '@repo/shared'
import httpStatus from 'http-status'

const idOf = (v: any): string => String(v?._id || v)

/** An admin offer works everywhere; a professional's own code only on their bookings. */
export const isPromoForArtist = (promo: any, artistId: any): boolean =>
  Boolean(promo?.isAdminOffer) || idOf(promo?.author) === idOf(artistId)

/** The professional's own code first, then an admin offer of the same name. */
export const findBookingPromo = async (code: string, artistId: any) => {
  const promoCode = code.toUpperCase().trim()
  return (
    (await PromoCode.findOne({ promoCode, author: artistId, isAdminOffer: false })) ||
    (await PromoCode.findOne({ promoCode, isAdminOffer: true }))
  )
}

/** Atomic: false once the usage limit is reached. */
export const takePromoSlot = async (promoId: any): Promise<boolean> =>
  Boolean(
    await PromoCode.findOneAndUpdate(
      { _id: promoId, $expr: { $lt: ['$usageCount', '$usageLimit'] } },
      { $inc: { usageCount: 1 } }
    )
  )

export const returnPromoSlot = async (promoId: any) => {
  await PromoCode.updateOne({ _id: promoId, usageCount: { $gt: 0 } }, { $inc: { usageCount: -1 } })
}

/** One use per client, enforced by the unique index before any money moves. */
export const holdPromoForClient = async (data: {
  promoId: any
  userId: any
  discountAmount: number
}) => {
  try {
    await PromoCodeUsage.create({
      promoCode: data.promoId,
      user: data.userId,
      discountAmount: data.discountAmount,
    })
  } catch (err: any) {
    if (err?.code !== 11000) throw err
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You have already used this promo code. Promo codes can only be used once per client.'
    )
  }
}

/**
 * Gives a cancelled booking's promo use back. `counted` = the deposit had been taken,
 * which is when the use was added to the code's usage count.
 */
export const releaseBookingPromo = async (booking: any, counted: boolean) => {
  // A code that gave no discount never used anything up
  if (!booking.promoCode || !(booking.discountAmount > 0)) return
  const promoId = booking.promoCode?._id || booking.promoCode
  if (counted) await returnPromoSlot(promoId)
  await PromoCodeUsage.deleteOne({ promoCode: promoId, user: booking.customer?._id || booking.customer })
}
