import { z } from 'zod'
import { requiredString, optionalString, optionalNumber } from '@repo/shared'
import { VISIT_TYPE_VALUES, QUOTE_STATUS_VALUES } from '@repo/db'
import { QUOTE_MIN_BUDGET_AUD } from './quote.constants'

const hhmm = (fieldName: string) =>
  requiredString(fieldName).regex(
    /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/,
    `${fieldName} must be in HH:mm (24h) format`
  )

const dateOnly = (fieldName: string) =>
  requiredString(fieldName).regex(/^\d{4}-\d{2}-\d{2}$/, `${fieldName} must be YYYY-MM-DD`)

const slotCheckQuerySchema = z.object({
  query: z.object({
    artist: requiredString('Professional ID'),
    bookingDate: dateOnly('Booking Date'),
    startTime: hhmm('Start Time'),
    endTime: hhmm('End Time'),
    quoteId: optionalString('Quote ID'),
    // Home visit: send both, so the times are read in the address's timezone.
    visitType: z.enum(VISIT_TYPE_VALUES as [string, ...string[]]).optional(),
    address: optionalString('Address ID'),
  }),
})

const previewQuoteSchema = z.object({
  body: z.object({
    artist: requiredString('Professional ID'),
    visitType: z.enum(VISIT_TYPE_VALUES as [string, ...string[]]),
    address: optionalString('Address ID'),
    quotedAmount: z.coerce.number().positive().optional(), // only to preview a price
  }),
})

const quoteBudget = z.coerce
  .number()
  .min(QUOTE_MIN_BUDGET_AUD, `Quote budget must be at least $${QUOTE_MIN_BUDGET_AUD}`)
  .optional()

const createQuoteSchema = z.object({
  body: z.object({
    artist: requiredString('Professional ID'),
    bookingDate: dateOnly('Booking Date'),
    startTime: hhmm('Start Time'),
    endTime: hhmm('End Time'),
    visitType: z.enum(VISIT_TYPE_VALUES as [string, ...string[]]),
    address: optionalString('Address ID'),
    guestCount: z.coerce.number().int().min(1, 'Guest count must be at least 1'),
    eventType: optionalString('Event type'),
    requirements: requiredString('Requirements'),
    budgetMin: quoteBudget,
    budgetMax: quoteBudget,
  }),
})

const sendQuoteSchema = z.object({
  body: z.object({
    quotedAmount: z.coerce.number().positive('Quote amount must be greater than 0'), // service price only, AUD, ex GST. Quotes have no travel fee
    note: optionalString('Note'),
    validUntil: z.coerce.date().optional(), // defaults to 7 days, capped at 24h before the event
  }),
})

const acceptQuoteSchema = z.object({
  body: z.object({
    advanceConsent: z.literal(true, {
      message: 'You must agree to the payment and cancellation terms to accept this quote',
    }),
    paymentMethodId: optionalString('Payment Method ID'),
  }),
})

const closeQuoteSchema = z.object({
  body: z.object({
    reason: requiredString('Reason'),
  }),
})

const listQuotesQuerySchema = z.object({
  query: z.object({
    status: z.enum(QUOTE_STATUS_VALUES as [string, ...string[]]).optional(),
    page: optionalNumber('Page'),
    limit: optionalNumber('Limit'),
  }),
})

export const quoteValidations = {
  slotCheckQuerySchema,
  previewQuoteSchema,
  createQuoteSchema,
  sendQuoteSchema,
  acceptQuoteSchema,
  closeQuoteSchema,
  listQuotesQuerySchema,
}
