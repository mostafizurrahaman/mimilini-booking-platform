import { stripe } from './stripe'

const PAYOUT_TYPES = {
  'SIGN-PAYOUT': 'CUSTOMER_SIGN_ARTIST_PAYOUT',
  'LATE-CANCEL': 'LATE_CANCELLATION_ARTIST_SHARE',
  'NO-SHOW-PAYOUT': 'NO_SHOW_ARTIST_PROTECTED_PAYOUT',
} as const

const inFlight = new Map<string, Promise<{ id: string }>>()

interface IArtistPayout {
  /** PaymentTransaction id, `TXN-<bookingNumber>-<kind>`: one payout per id */
  txnId: string
  bookingId: string
  amount: number
  destination: string
}

const send = async ({ txnId, bookingId, amount, destination }: IArtistPayout) => {
  const [, bookingNumber, kind] = /^TXN-(.+)-(SIGN-PAYOUT|LATE-CANCEL|NO-SHOW-PAYOUT)$/.exec(
    txnId
  )!
  const transferGroup = `GRP-${bookingNumber}`

  // Stripe may already hold this payout: sent, but our record of it was never saved
  const sent = await stripe.transfers.list({
    transfer_group: transferGroup,
    destination,
    limit: 100,
  })
  const existing = sent.data.find((t) => t.metadata?.payoutKey === txnId && !t.reversed)
  if (existing) return existing

  return stripe.transfers.create(
    {
      amount: Math.round(amount * 100),
      currency: 'aud',
      destination,
      transfer_group: transferGroup,
      metadata: {
        bookingId,
        payoutKey: txnId,
        type: PAYOUT_TYPES[kind as keyof typeof PAYOUT_TYPES],
      },
    },
    // Stripe replays a failed result for the same key, so the key changes every 10 minutes
    { idempotencyKey: `${txnId}-${new Date().toISOString().slice(0, 15)}` }
  )
}

/** Sends an artist payout once, however many callers ask for it. */
export const transferArtistPayout = (payout: IArtistPayout): Promise<{ id: string }> => {
  let task = inFlight.get(payout.txnId)
  if (!task) {
    task = send(payout).finally(() => inFlight.delete(payout.txnId))
    inFlight.set(payout.txnId, task)
  }
  return task
}
