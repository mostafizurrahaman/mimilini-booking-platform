import { PAYMENT_TRANSACTION_TYPE } from '@repo/db'

/*
 * Who a PaymentTransaction row belongs to. Every row names both the client and the professional,
 * so "user" or "artist" alone does not say whose money it is.
 */

/** Payout types written for money sent to (or taken back from) a professional. */
export const PAYOUT_TYPES: string[] = [
  PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER,
  PAYMENT_TRANSACTION_TYPE.CANCELLATION_FEE,
]

/** The no-show payout is saved as FULL_100, so only its id tells it apart from a client payment. */
export const NO_SHOW_PAYOUT_ID = /-NO-SHOW-PAYOUT$/

/** A quote advance taken back: "amount" is what was reversed. */
export const ADVANCE_REVERSAL_ID = /-ADVANCE-REVERSAL$/

/** Query filter leaving only rows that are not professional payouts or reversals. */
export const CLIENT_ROWS = {
  type: { $nin: PAYOUT_TYPES },
  transactionId: { $not: NO_SHOW_PAYOUT_ID },
}
