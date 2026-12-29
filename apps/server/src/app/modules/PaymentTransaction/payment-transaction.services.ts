import {
  PaymentTransaction,
  PAYMENT_STATUS,
  PAYMENT_TRANSACTION_TYPE,
  type TPaymentStatus,
  type TPaymentTransactionType,
} from '@repo/db'
import { escapeRegex } from '@app/libs/escape-regex'
import moment from 'moment-timezone'
import { Types } from 'mongoose'
import {
  ADVANCE_REVERSAL_ID,
  CLIENT_ROWS,
  NO_SHOW_PAYOUT_ID,
  PAYOUT_TYPES,
} from './payment-transaction.utils'

export interface ITransactionQuery {
  page?: string | number
  limit?: string | number
  status?: TPaymentStatus
  type?: TPaymentTransactionType
  startDate?: string
  endDate?: string
  searchTerm?: string
}

/**
 * Get payment transactions for Customer (charges, 20% deposit, 80% balance, refunds)
 */
const getCustomerTransactions = async (
  userId: string | Types.ObjectId,
  query: ITransactionQuery
) => {
  const page = Math.max(1, Number(query.page || 1))
  const limit = Math.max(1, Math.min(100, Number(query.limit || 10)))
  const skip = (page - 1) * limit

  // Payout rows carry the client's id too, but that money is the professional's
  const own = { user: new Types.ObjectId(String(userId)), $and: [CLIENT_ROWS] }
  const filter: Record<string, unknown> = { ...own }

  if (query.status) {
    filter.status = query.status
  }

  if (query.type) {
    filter.type = query.type
  }

  if (query.startDate || query.endDate) {
    const dateFilter: Record<string, unknown> = {}
    if (query.startDate) {
      dateFilter.$gte = moment(query.startDate).startOf('day').toDate()
    }
    if (query.endDate) {
      dateFilter.$lte = moment(query.endDate).endOf('day').toDate()
    }
    filter.createdAt = dateFilter
  }

  if (query.searchTerm && query.searchTerm.trim()) {
    const term = escapeRegex(query.searchTerm.trim())
    filter.$or = [
      { transactionId: { $regex: term, $options: 'i' } },
      { stripePaymentIntentId: { $regex: term, $options: 'i' } },
      { bookingGroupId: { $regex: term, $options: 'i' } },
    ]
  }

  const [transactions, total, summaryAgg] = await Promise.all([
    PaymentTransaction.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('artist', 'name email phone profileImage profilePicture')
      .populate({
        path: 'booking',
        select:
          'bookingNumber bookingDate startTime endTime visitType status service services totalBookingPrice servicePrice travelFee parkingFee address',
        populate: {
          path: 'services',
          select: 'name durationMinutes price',
        },
      })
      .lean(),
    PaymentTransaction.countDocuments(filter),
    PaymentTransaction.aggregate([
      { $match: own },
      {
        $group: {
          _id: null,
          totalPaid: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$status', PAYMENT_STATUS.SUCCEEDED] },
                    { $ne: ['$type', PAYMENT_TRANSACTION_TYPE.REFUND] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
          totalRefunded: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$type', PAYMENT_TRANSACTION_TYPE.REFUND] },
                    { $eq: ['$status', PAYMENT_STATUS.REFUNDED] },
                  ],
                },
                '$amount',
                0,
              ],
            },
          },
        },
      },
    ]),
  ])

  const summary = {
    totalPaid: Math.round(((summaryAgg[0]?.totalPaid || 0) + Number.EPSILON) * 100) / 100,
    totalRefunded: Math.round(((summaryAgg[0]?.totalRefunded || 0) + Number.EPSILON) * 100) / 100,
    currency: 'AUD',
  }

  return {
    transactions,
    summary,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

/**
 * Get earnings & payout transactions for Artist (Stripe transfers, net share, platform deductions)
 */
const getArtistTransactions = async (
  artistId: string | Types.ObjectId,
  query: ITransactionQuery
) => {
  const page = Math.max(1, Number(query.page || 1))
  const limit = Math.max(1, Math.min(100, Number(query.limit || 10)))
  const skip = (page - 1) * limit

  const filter: Record<string, unknown> = {
    artist: new Types.ObjectId(String(artistId)),
  }

  if (query.status) {
    filter.status = query.status
  }

  if (query.type) {
    filter.type = query.type
  }

  if (query.startDate || query.endDate) {
    const dateFilter: Record<string, unknown> = {}
    if (query.startDate) {
      dateFilter.$gte = moment(query.startDate).startOf('day').toDate()
    }
    if (query.endDate) {
      dateFilter.$lte = moment(query.endDate).endOf('day').toDate()
    }
    filter.createdAt = dateFilter
  }

  if (query.searchTerm && query.searchTerm.trim()) {
    const term = escapeRegex(query.searchTerm.trim())
    filter.$or = [
      { transactionId: { $regex: term, $options: 'i' } },
      { stripeTransferId: { $regex: term, $options: 'i' } },
      { bookingGroupId: { $regex: term, $options: 'i' } },
    ]
  }

  const [transactions, total, summaryAgg] = await Promise.all([
    PaymentTransaction.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('user', 'name email phone profileImage profilePicture')
      .populate({
        path: 'booking',
        select:
          'bookingNumber bookingDate startTime endTime visitType status service services totalBookingPrice servicePrice travelFee parkingFee address artistNetPayout',
        populate: {
          path: 'services',
          select: 'name durationMinutes price',
        },
      })
      .lean(),
    PaymentTransaction.countDocuments(filter),
    PaymentTransaction.aggregate([
      { $match: { artist: new Types.ObjectId(String(artistId)) } },
      // Only payouts count: the client's balance row repeats the same artistNetShare
      {
        $addFields: {
          isPayout: {
            $or: [
              { $in: ['$type', PAYOUT_TYPES] },
              { $regexMatch: { input: '$transactionId', regex: NO_SHOW_PAYOUT_ID } },
            ],
          },
        },
      },
      {
        $group: {
          _id: null,
          paidOut: {
            $sum: {
              $cond: [
                { $and: ['$isPayout', { $eq: ['$status', PAYMENT_STATUS.SUCCEEDED] }] },
                '$artistNetShare',
                0,
              ],
            },
          },
          pendingPayout: {
            $sum: {
              $cond: [
                { $and: ['$isPayout', { $eq: ['$status', PAYMENT_STATUS.PENDING] }] },
                '$artistNetShare',
                0,
              ],
            },
          },
          transferred: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$type', PAYMENT_TRANSACTION_TYPE.STRIPE_TRANSFER] },
                    { $eq: ['$status', PAYMENT_STATUS.SUCCEEDED] },
                  ],
                },
                // What reached the professional; "amount" is the gross booking price
                '$artistNetShare',
                0,
              ],
            },
          },
          // Quote advances taken back again
          reversed: {
            $sum: {
              $cond: [
                { $regexMatch: { input: '$transactionId', regex: ADVANCE_REVERSAL_ID } },
                '$amount',
                0,
              ],
            },
          },
        },
      },
    ]),
  ])

  const money = (value = 0) => Math.round((Math.max(0, value) + Number.EPSILON) * 100) / 100
  const totals = summaryAgg[0] || {}
  const summary = {
    totalEarnings: money((totals.paidOut || 0) - (totals.reversed || 0)),
    pendingPayout: money(totals.pendingPayout),
    totalTransferred: money((totals.transferred || 0) - (totals.reversed || 0)),
    currency: 'AUD',
  }

  return {
    transactions,
    summary,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

export const paymentTransactionServices = {
  getCustomerTransactions,
  getArtistTransactions,
}

