import express, { Router } from 'express'
import { auth } from '@app/middlewares/auth'
import { validateRequest } from '@app/middlewares'
import { AuthRoles } from '@repo/db'
import { quoteControllers } from './quote.controllers'
import { quoteValidations } from './quote.validations'

const router: Router = express.Router()

// Is this time window free on the artist's schedule? (used by the request form)
router.get(
  '/slot-check',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST),
  validateRequest(quoteValidations.slotCheckQuerySchema),
  quoteControllers.checkSlot
)

// Address / travel radius check (and the price split if quotedAmount is given). Quotes have no travel fee.
router.post(
  '/preview',
  auth(AuthRoles.CUSTOMER),
  validateRequest(quoteValidations.previewQuoteSchema),
  quoteControllers.previewQuote
)

router.post(
  '/',
  auth(AuthRoles.CUSTOMER),
  validateRequest(quoteValidations.createQuoteSchema),
  quoteControllers.createQuote
)

router.get(
  '/',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  validateRequest(quoteValidations.listQuotesQuerySchema),
  quoteControllers.listQuotes
)

router.get(
  '/:id',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST, AuthRoles.ADMIN, AuthRoles.SUPER_ADMIN),
  quoteControllers.getQuote
)

router.patch(
  '/:id/price',
  auth(AuthRoles.ARTIST),
  validateRequest(quoteValidations.sendQuoteSchema),
  quoteControllers.sendQuote
)

router.post(
  '/:id/accept',
  auth(AuthRoles.CUSTOMER),
  validateRequest(quoteValidations.acceptQuoteSchema),
  quoteControllers.acceptQuote
)

router.post(
  '/:id/close',
  auth(AuthRoles.CUSTOMER, AuthRoles.ARTIST),
  validateRequest(quoteValidations.closeQuoteSchema),
  quoteControllers.closeQuote
)

export const quoteRoutes = router
