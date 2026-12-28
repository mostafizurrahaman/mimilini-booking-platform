// Quote tuning knobs. Move to PlatformSettings later so admin can change them without a deploy.
export const QUOTE_ARTIST_RESPOND_HOURS = 72 // artist must send a price within this
export const QUOTE_DEFAULT_VALID_DAYS = 7 // customer has this long to accept
export const QUOTE_MIN_HOURS_BEFORE_EVENT = 24 // latest time a quote can be accepted
export const QUOTE_CONSENT_TEXT_VERSION = 'quote-terms-v2'
export const QUOTE_CONSENT_TEXT =
  'I agree that a 20% deposit is charged now and the remaining 80% 7 days before the booking (or 100% now if the booking is within 7 days). If I cancel within 7 days the deposit is not refundable, and any refund is given as wallet credit.'

// Same minimum the app enforces
export const QUOTE_MIN_BUDGET_AUD = 1000
