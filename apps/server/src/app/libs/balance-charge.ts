import { PAYMENT_TRANSACTION_TYPE } from '@repo/db'
import type Stripe from 'stripe'
import { stripe } from './stripe'

const BALANCE_CHARGE_TYPES: string[] = [
  PAYMENT_TRANSACTION_TYPE.BALANCE_80,
  'NO_SHOW_BALANCE_CAPTURE',
]

/** A charge Stripe already holds for this booking's balance, if it was not refunded. */
export const findPaidBalance = async (customer: string, bookingNumber: string) => {
  const earlier = await stripe.paymentIntents.list({
    customer,
    limit: 100,
    expand: ['data.latest_charge'],
  })
  return earlier.data.find(
    (intent) =>
      intent.status === 'succeeded' &&
      !(intent.latest_charge as any)?.refunded &&
      intent.metadata?.bookingNumber === bookingNumber &&
      BALANCE_CHARGE_TYPES.includes(intent.metadata?.type || '')
  )
}

/**
 * Charges the balance unless Stripe already holds a successful charge for this booking
 * (taken, but never saved because the server stopped).
 */
export const chargeBalanceOnce = async (
  params: Stripe.PaymentIntentCreateParams,
  options?: Stripe.RequestOptions
): Promise<Stripe.PaymentIntent> => {
  if (params.customer) {
    const paid = await findPaidBalance(
      params.customer as string,
      (params.metadata as any)?.bookingNumber
    )
    if (paid) return paid
  }

  return stripe.paymentIntents.create(params, options)
}
