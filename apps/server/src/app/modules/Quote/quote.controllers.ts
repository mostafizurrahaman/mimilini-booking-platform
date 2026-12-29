import { catchAsync, sendResponse } from '@repo/shared'
import httpStatus from 'http-status'
import { getUserFromRequest } from '@app/libs'
import { quoteServices } from './quote.services'
import { forViewer } from '../Booking/booking.utils'

const checkSlot = catchAsync(async (req, res) => {
  const q = req.query as Record<string, string>
  const result = await quoteServices.checkSlot({
    artist: q.artist as string,
    bookingDate: q.bookingDate as string,
    startTime: q.startTime as string,
    endTime: q.endTime as string,
    quoteId: q.quoteId,
    visitType: q.visitType,
    address: q.address,
  })
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.available ? 'Time slot is available' : 'Time slot is not available',
    data: result,
  })
})

const previewQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.previewQuote(user, req.body)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quote preview calculated successfully',
    data: forViewer(result, user),
  })
})

const createQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.createQuote(user, req.body)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'Quote request sent. The professional will reply with a price.',
    data: forViewer(result, user),
  })
})

const listQuotes = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.listQuotes(user, req.query)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quotes retrieved successfully',
    data: forViewer(result.data, user),
    meta: result.meta,
  })
})

const getQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.getQuote(user, req.params.id as string)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quote retrieved successfully',
    data: forViewer(result, user),
  })
})

const sendQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.sendQuote(user, req.params.id as string, req.body)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quote sent to the customer',
    data: forViewer(result, user),
  })
})

const acceptQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || null
  const result = await quoteServices.acceptQuote(user, req.params.id as string, req.body, ip)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quote accepted. Your booking is confirmed and the payment was taken.',
    data: forViewer(result, user),
  })
})

const closeQuote = catchAsync(async (req, res) => {
  const user = await getUserFromRequest(req)
  const result = await quoteServices.closeQuote(user, req.params.id as string, req.body.reason)
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Quote closed. The time slot is free again.',
    data: forViewer(result, user),
  })
})

export const quoteControllers = {
  previewQuote,
  checkSlot,
  createQuote,
  listQuotes,
  getQuote,
  sendQuote,
  acceptQuote,
  closeQuote,
}
