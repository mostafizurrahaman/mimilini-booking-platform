import { renderOnboardingLinkExpired } from '../PaymentWeb/payment-web.controllers'
import { catchAsync, sendResponse } from '@repo/shared'
import httpStatus from 'http-status'
import { accountServices } from './account.services'
import { getUserFromRequest } from '@app/libs/get-user-from-request'

const connectStripeAccount = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await accountServices.connectStripeAccount(user)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'Stripe account connected successfully!',
    data: result,
  })
})

const getAccountById = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await accountServices.getAccountById(user)

  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Stripe account retrieved successfully!',
    data: result,
  })
})
const refreshAccount = catchAsync(async (req, res) => {
  let url: string
  try {
    url = await accountServices.refreshStripeConnect(req.query.token as string)
  } catch (error: any) {
    // Opened by Stripe in a browser, so a bad link gets a page, not JSON
    if (error?.statusCode === 401) return renderOnboardingLinkExpired(res)
    throw error
  }

  res.redirect(url)
})

export const accountControllers = {
  connectStripeAccount,
  getAccountById,
  refreshAccount,
}
