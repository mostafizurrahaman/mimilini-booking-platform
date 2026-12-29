import { escapeRegex } from '@app/libs/escape-regex'
import { BUSINESS_TIMEZONE } from '@app/libs/timezone'
import { Types, isValidObjectId } from 'mongoose'
import httpStatus from 'http-status'
import moment from 'moment-timezone'
import { AppError } from '@repo/shared'
import { reportServices } from '@app/modules/Report/report.services'
import {
  ADVANCE_REVERSAL_ID,
  NO_SHOW_PAYOUT_ID,
  PAYOUT_TYPES,
} from '@app/modules/PaymentTransaction/payment-transaction.utils'
import {
  ArtistProfile,
  ArtistServices,
  AuthRoles,
  AuthStatus,
  Booking,
  BOOKING_STATUS,
  BookingHistory,
  Category,
  PaymentMethod,
  PaymentTransaction,
  WalletLedger,
  WALLET_SOURCE,
  PAYMENT_STATUS,
  PlatformSettings,
  Review,
  User,
  verificationStatus,
  type IUser,
} from '@repo/db'

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

const calcPercentageChange = (current: number, previous: number): string => {
  if (previous === 0) {
    return current > 0 ? '+100%' : '0%'
  }
  const change = ((current - previous) / previous) * 100
  const sign = change >= 0 ? '+' : ''
  return `${sign}${change.toFixed(1)}%`
}

/**
 * 1. Admin Dashboard Overview (Figma Admin/1.png)
 */
const getAdminDashboardOverview = async (timeframe: 'daily' | 'weekly' | 'monthly' | 'yearly' = 'monthly') => {
  const now = moment()
  const thirtyDaysAgo = moment().subtract(30, 'days').toDate()
  const sixtyDaysAgo = moment().subtract(60, 'days').toDate()

  // 1. Total Users (current vs prior 30 days)
  const [totalUsersCurrent, totalUsersPrior] = await Promise.all([
    User.countDocuments({ role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] } }),
    User.countDocuments({
      role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] },
      createdAt: { $lt: thirtyDaysAgo },
    }),
  ])
  const totalUsersPeriodDiff = totalUsersCurrent - totalUsersPrior
  const priorPeriodUsers = totalUsersPrior

  // 2. Total Artists
  const [totalArtistsCurrent, totalArtistsPrior] = await Promise.all([
    User.countDocuments({ role: AuthRoles.ARTIST }),
    User.countDocuments({ role: AuthRoles.ARTIST, createdAt: { $lt: thirtyDaysAgo } }),
  ])

  // 3. Pending Verifications
  const [pendingVerifsCurrent, pendingVerifsPrior] = await Promise.all([
    User.countDocuments({ role: AuthRoles.ARTIST, verificationStatus: verificationStatus.PENDING }),
    User.countDocuments({
      role: AuthRoles.ARTIST,
      verificationStatus: verificationStatus.PENDING,
      createdAt: { $lt: thirtyDaysAgo },
    }),
  ])

  // 4. Total Bookings
  const [totalBookingsCurrent, totalBookingsPrior] = await Promise.all([
    Booking.countDocuments(),
    Booking.countDocuments({ createdAt: { $lt: thirtyDaysAgo } }),
  ])

  // 5. Total Revenue (Completed bookings)
  const revenueAgg = await Booking.aggregate([
    {
      $facet: {
        currentTotal: [
          { $match: { status: BOOKING_STATUS.COMPLETED } },
          { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
        ],
        priorTotal: [
          { $match: { status: BOOKING_STATUS.COMPLETED, createdAt: { $lt: thirtyDaysAgo } } },
          { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
        ],
      },
    },
  ])
  const currentRev = revenueAgg[0]?.currentTotal[0]?.total || 0
  const priorRev = revenueAgg[0]?.priorTotal[0]?.total || 0

  // 6. Active Users
  const [activeUsersCurrent, activeUsersPrior] = await Promise.all([
    User.countDocuments({ status: AuthStatus.ACTIVE }),
    User.countDocuments({ status: AuthStatus.ACTIVE, createdAt: { $lt: thirtyDaysAgo } }),
  ])

  // Revenue Analytics Chart (Monthly trend for current year)
  const yearStart = moment().startOf('year').toDate()
  const monthlyRevenueDocs = await Booking.aggregate([
    {
      $match: {
        status: BOOKING_STATUS.COMPLETED,
        createdAt: { $gte: yearStart },
      },
    },
    {
      $group: {
        _id: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
        revenue: { $sum: '$totalBookingPrice' },
        commission: { $sum: '$platformCommissionAmount' },
      },
    },
  ])

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const monthlyRevMap = new Map(monthlyRevenueDocs.map((item) => [item._id, item]))
  const revenueChartData = monthNames.map((monthName, idx) => {
    const item = monthlyRevMap.get(idx + 1)
    return {
      label: monthName,
      revenue: item?.revenue || 0,
      commission: item?.commission || 0,
    }
  })

  // Booking Analytics (Weekly distribution by status)
  const startOfWeek = moment().startOf('week').toDate()
  const bookingStatusDocs = await Booking.aggregate([
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
      },
    },
  ])
  const statusCounts: Record<string, number> = {}
  bookingStatusDocs.forEach((s) => {
    statusCounts[s._id] = s.count
  })

  // Recent Bookings (Latest 6)
  const recentBookingsRaw = await Booking.find()
    .sort({ createdAt: -1 })
    .limit(6)
    .populate('customer', 'name profileImage email')
    .populate('artist', 'name profileImage')
    .populate('service', 'name')
    .lean()

  const recentBookings = recentBookingsRaw.map((b) => ({
    id: b._id,
    bookingNumber: b.bookingNumber,
    customer: {
      name: (b.customer as any)?.name || 'Client',
      email: (b.customer as any)?.email || '',
      profileImage: (b.customer as any)?.profileImage || null,
    },
    artist: {
      name: (b.artist as any)?.name || 'Artist',
      profileImage: (b.artist as any)?.profileImage || null,
    },
    serviceName: (b.service as any)?.name || 'Beauty Service',
    amount: b.totalBookingPrice || b.servicePrice || 0,
    status: b.status,
    date: moment(b.bookingDate || b.createdAt).format('MMM D, YYYY'),
  }))

  // Pending Verifications (Top 4)
  const pendingArtists = await User.find({
    role: AuthRoles.ARTIST,
    verificationStatus: verificationStatus.PENDING,
  })
    .sort({ createdAt: -1 })
    .limit(4)
    .select('name profileImage createdAt')
    .lean()

  const pendingArtistProfiles = await ArtistProfile.find({
    user: { $in: pendingArtists.map((a) => a._id) },
  }).lean()
  const profileMap = new Map(pendingArtistProfiles.map((p) => [String(p.user), p]))

  const pendingVerifications = pendingArtists.map((a) => {
    const prof = profileMap.get(String(a._id))
    return {
      artistId: a._id,
      name: a.name,
      profileImage: a.profileImage || null,
      businessName: prof?.businessName || a.name,
      category: 'Makeup Professional',
      submittedDate: moment(a.createdAt).format('MMM D'),
      status: 'pending',
    }
  })

  return {
    kpiCards: {
      totalUsers: {
        value: totalUsersCurrent,
        growth: calcPercentageChange(totalUsersCurrent, totalUsersPrior),
      },
      totalArtists: {
        value: totalArtistsCurrent,
        growth: calcPercentageChange(totalArtistsCurrent, totalArtistsPrior),
      },
      pendingVerifications: {
        value: pendingVerifsCurrent,
        growth: calcPercentageChange(pendingVerifsCurrent, pendingVerifsPrior),
      },
      totalBookings: {
        value: totalBookingsCurrent,
        growth: calcPercentageChange(totalBookingsCurrent, totalBookingsPrior),
      },
      totalRevenue: {
        value: currentRev,
        growth: calcPercentageChange(currentRev, priorRev),
      },
      activeUsers: {
        value: activeUsersCurrent,
        growth: calcPercentageChange(activeUsersCurrent, activeUsersPrior),
      },
    },
    revenueAnalytics: {
      timeframe,
      data: revenueChartData,
    },
    bookingAnalytics: {
      completed: statusCounts[BOOKING_STATUS.COMPLETED] || 0,
      pending:
        (statusCounts[BOOKING_STATUS.REQUESTED] || 0) +
        (statusCounts[BOOKING_STATUS.ACCEPTED] || 0) +
        (statusCounts[BOOKING_STATUS.CONFIRMED] || 0),
      cancelled: statusCounts[BOOKING_STATUS.CANCELLED] || 0,
      declined: statusCounts[BOOKING_STATUS.DECLINED] || 0,
    },
    recentBookings,
    pendingVerifications,
  }
}

/** Money actually given back. The list, its filters and the detail view all use this. */
const isRefunded = (booking: any): boolean =>
  (booking.platformCreditIssued || 0) > 0 ||
  booking.initialPayment?.status === 'refunded' ||
  booking.balancePayment?.status === 'refunded'

/**
 * 2. Admin Cancellation & Refund Management (Figma Admin/7.png & Admin/8.png)
 */
const getAdminRefunds = async (query: {
  page?: number | string
  limit?: number | string
  status?: 'all' | 'pending' | 'approved' | 'rejected' | 'processing'
  dateRange?: 'last_7_days' | 'this_month' | 'custom'
  startDate?: string
  endDate?: string
  searchTerm?: string
}) => {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 10))
  const skip = (page - 1) * limit

  // Summary Metrics
  const [totalRefundAgg, cancellationCount] = await Promise.all([
    Booking.aggregate([
      {
        $match: {
          $or: [
            { status: BOOKING_STATUS.CANCELLED },
            { 'initialPayment.status': 'refunded' },
            { 'balancePayment.status': 'refunded' },
          ],
        },
      },
      // Only money actually given back (wallet credit)
      { $group: { _id: null, total: { $sum: { $ifNull: ['$platformCreditIssued', 0] } } } },
    ]),
    Booking.countDocuments({ status: BOOKING_STATUS.CANCELLED }),
  ])

  const totalRefundValue = totalRefundAgg[0]?.total || 0

  // Filter Query
  const filterCond: Record<string, unknown> = {
    $or: [
      { status: { $in: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED] } },
      { 'initialPayment.status': 'refunded' },
      { 'balancePayment.status': 'refunded' },
    ],
  }

  if (query.status === 'approved') {
    // Same rule as isRefunded()
    filterCond.$or = [
      { platformCreditIssued: { $gt: 0 } },
      { 'initialPayment.status': 'refunded' },
      { 'balancePayment.status': 'refunded' },
    ]
  } else if (query.status === 'rejected') {
    filterCond._id = {
      $in: await BookingHistory.distinct('booking', {
        milestone: 'admin_refund_action',
        title: 'Refund Rejected by Admin',
      }),
    }
  } else if (query.status === 'pending' || query.status === 'processing') {
    // Wallet refunds are instant, so nothing is ever waiting
    filterCond._id = { $in: [] }
  }

  if (query.dateRange === 'last_7_days') {
    filterCond.cancelledAt = { $gte: moment().subtract(7, 'days').toDate() }
  } else if (query.dateRange === 'this_month') {
    filterCond.cancelledAt = { $gte: moment().startOf('month').toDate() }
  } else if (query.startDate && query.endDate) {
    filterCond.cancelledAt = {
      $gte: moment(query.startDate).startOf('day').toDate(),
      $lte: moment(query.endDate).endOf('day').toDate(),
    }
  }

  if (query.searchTerm && query.searchTerm.trim()) {
    const term = escapeRegex(query.searchTerm.trim())
    filterCond.$and = [
      {
        $or: [
          { bookingNumber: { $regex: term, $options: 'i' } },
          { cancellationReason: { $regex: term, $options: 'i' } },
        ],
      },
    ]
  }

  const [bookings, total] = await Promise.all([
    Booking.find(filterCond)
      .populate('customer', 'name email profileImage phone')
      .populate('artist', 'name email profileImage')
      .populate('service', 'name')
      .sort({ cancelledAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Booking.countDocuments(filterCond),
  ])

  const refundRows = bookings.map((b, idx) => {
    const refundStatus = isRefunded(b) ? 'Approved' : 'No Refund'

    const refundAmount = b.platformCreditIssued || 0

    return {
      refundId: `RF-${moment(b.cancelledAt || b.createdAt).format('YYYY')}-${String(idx + 1).padStart(3, '0')}`,
      bookingId: b._id,
      bookingNumber: b.bookingNumber,
      customer: {
        name: (b.customer as any)?.name || 'Client',
        email: (b.customer as any)?.email || '',
        profileImage: (b.customer as any)?.profileImage || null,
      },
      artist: {
        name: (b.artist as any)?.name || 'Artist',
        email: (b.artist as any)?.email || '',
      },
      originalAmount: b.totalBookingPrice || b.servicePrice || 0,
      refundAmount,
      status: refundStatus,
      requestedDate: moment(b.cancelledAt || b.createdAt).format('MMM D, YYYY'),
    }
  })

  return {
    metrics: {
      totalRefundValue,
      pendingRefunds: 0,
      cancellationRequests: cancellationCount,
    },
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: refundRows,
  }
}

/**
 * 2.1 Single Refund Details (Figma Admin/8.png)
 */
const getAdminRefundDetails = async (id: string) => {
  const query = isValidObjectId(id) ? { _id: id } : { bookingNumber: id }
  const booking = await Booking.findOne(query)
    .populate('customer', 'name email phone profileImage')
    .populate('artist', 'name email profileImage phone')
    .populate('service', 'name category')
    .lean()

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found.')
  }

  const artistProfile = await ArtistProfile.findOne({ user: (booking.artist as any)?._id }).lean()
  const categoryDoc = (booking.service as any)?.category
    ? await Category.findById((booking.service as any).category).lean()
    : null

  const refundAmount = booking.platformCreditIssued || 0
  const card = booking.stripePaymentMethodId
    ? await PaymentMethod.findOne({ stripePaymentMethodId: booking.stripePaymentMethodId }).lean()
    : null
  const isFullRefund = refundAmount >= (booking.totalBookingPrice || booking.servicePrice || 0)

  // Timeline from BookingHistory
  const history = await BookingHistory.find({ booking: booking._id }).sort({ createdAt: 1 }).lean()

  const paymentTimeline = history.map((h) => ({
    title: h.title,
    date: moment(h.createdAt).format('MMM D, YYYY'),
    time: moment(h.createdAt).format('hh:mm A'),
    status: h.status,
    completed: true,
  }))

  return {
    refundId: `RF-${moment(booking.cancelledAt || booking.createdAt).format('YYYY')}-${String(booking.bookingNumber).slice(-3)}`,
    bookingId: booking._id,
    bookingNumber: booking.bookingNumber,
    refundStatus: isRefunded(booking) ? 'Paid' : 'No Refund',
    refundType: refundAmount <= 0 ? 'No Refund' : isFullRefund ? 'Full Refund' : 'Partial Refund',

    customerInformation: {
      name: (booking.customer as any)?.name || 'Client',
      email: (booking.customer as any)?.email || '',
      phoneNumber: (booking.customer as any)?.phone || 'N/A',
      bookingDate: booking.bookingDate
        ? moment(booking.bookingDate).format('MMMM D, YYYY')
        : moment(booking.createdAt).tz('Australia/Sydney').format('MMMM D, YYYY'),
      paymentMethod: card
        ? `${card.cardBrand || 'Card'} •••• ${card.last4 || ''}`
        : booking.stripePaymentMethodId
          ? 'Card'
          : 'Platform Credit',
      transactionId: booking.initialPayment?.stripePaymentIntentId || `txn_${booking.bookingNumber}`,
    },

    artistInformation: {
      name: (booking.artist as any)?.name || 'Artist',
      businessName: artistProfile?.businessName || (booking.artist as any)?.name || 'Studio',
      serviceCategory: categoryDoc?.name || 'Beauty & Wellness',
      serviceName: (booking.service as any)?.name || 'Beauty Service',
      appointmentDate: moment(booking.bookingDate).format('MMMM D, YYYY'),
      appointmentTime: `${booking.startTime} — ${booking.endTime}`,
    },

    bookingSummary: {
      advanceBookingAmount: booking.initialPayment?.amount || 0,
      travelFee: booking.travelFee || 0,
      finalRefundAmount: refundAmount,
      paymentStatus:
        booking.initialPayment?.status === 'captured' || booking.initialPayment?.status === 'refunded'
          ? 'Paid'
          : 'Not Paid',
    },

    cancellationDetails: {
      cancelledBy: booking.cancelledByRole || 'Client',
      cancellationDate: moment(booking.cancelledAt || booking.updatedAt).tz('Australia/Sydney').format('MMMM D, YYYY'),
      cancellationTime: moment(booking.cancelledAt || booking.updatedAt).tz('Australia/Sydney').format('h:mm A'),
      refundPolicyApplied:
        booking.source === 'quote' ? '7-Day Quote Cancellation Policy' : '24-Hour Cancellation Policy',
      reason: booking.cancellationReason || 'Requested by client',
    },

    paymentTimeline,
  }
}

/**
 * 2.2 Process Admin Refund Action (Approve / Reject)
 */
const processAdminRefundAction = async (
  adminUser: IUser,
  id: string,
  payload: { action: 'approve' | 'reject'; reason?: string; note?: string }
) => {
  const query = isValidObjectId(id) ? { _id: id } : { bookingNumber: id }
  const booking = await Booking.findOne(query)

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found.')
  }

  // Refunds are paid to the wallet automatically when a booking is cancelled. This action
  // only records the admin review; it must never mark money as returned.
  if (
    booking.status !== BOOKING_STATUS.CANCELLED &&
    booking.status !== BOOKING_STATUS.DECLINED
  ) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only a cancelled or declined booking can be reviewed.')
  }

  await BookingHistory.create({
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    milestone: 'admin_refund_action',
    title: `Refund ${payload.action === 'approve' ? 'Approved' : 'Rejected'} by Admin`,
    description: payload.note || payload.reason || `Admin processed refund action: ${payload.action}`,
    performedBy: adminUser._id,
    performedByRole: 'admin',
  })

  return {
    success: true,
    action: payload.action,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
  }
}

const TRANSACTION_LABELS: Record<string, string> = {
  INITIAL_20: 'Booking Deposit',
  BALANCE_80: 'Balance Payment',
  FULL_100: 'Booking Payment',
  STRIPE_TRANSFER: 'Professional Payout',
  CANCELLATION_FEE: 'Late Cancellation Share',
  PENALTY: 'Penalty Payment',
  REFUND: 'Refund',
}

/**
 * Refunds tab: card refunds are PaymentTransaction rows, wallet refunds only exist in the
 * wallet ledger (one row per booking here).
 */
const getRefundReportRows = async (
  searchTerm: string | undefined,
  skip: number,
  limit: number
): Promise<[any[], number]> => {
  const [result] = await PaymentTransaction.aggregate([
    // ADVANCE-REVERSAL is money taken back from a professional, not a client refund
    { $match: { status: PAYMENT_STATUS.REFUNDED, transactionId: { $not: ADVANCE_REVERSAL_ID } } },
    {
      $unionWith: {
        coll: WalletLedger.collection.name,
        pipeline: [
          {
            $match: {
              booking: { $ne: null },
              $or: [
                { source: WALLET_SOURCE.CANCELLATION_CREDIT },
                {
                  source: WALLET_SOURCE.BOOKING_ROLLBACK,
                  description: { $not: /payment failed|unused platform credit/i },
                },
              ],
            },
          },
          {
            $group: {
              _id: '$booking',
              amount: { $sum: '$amount' },
              createdAt: { $max: '$createdAt' },
              user: { $first: '$user' },
            },
          },
          {
            $lookup: {
              from: Booking.collection.name,
              localField: '_id',
              foreignField: '_id',
              as: 'booking',
            },
          },
          { $unwind: '$booking' },
          {
            $project: {
              transactionId: { $concat: ['TXN-', '$booking.bookingNumber', '-WALLET-REFUND'] },
              type: { $literal: 'REFUND' },
              status: { $literal: PAYMENT_STATUS.REFUNDED },
              currency: { $literal: 'AUD' },
              amount: { $round: ['$amount', 2] },
              createdAt: 1,
              user: 1,
              artist: '$booking.artist',
            },
          },
        ],
      },
    },
    ...(searchTerm ? [{ $match: { transactionId: { $regex: escapeRegex(searchTerm), $options: 'i' } } }] : []),
    {
      $facet: {
        rows: [{ $sort: { createdAt: -1 } }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ])

  const rows = await PaymentTransaction.populate(result?.rows || [], [
    { path: 'user', select: 'name' },
    { path: 'artist', select: 'name' },
  ])
  return [rows as unknown as any[], result?.total[0]?.count || 0]
}

/**
 * Commissions tab: the deposit and the payout rows both carry the booking's commission, so each
 * booking is listed once, from its first row.
 */
const getCommissionReportRows = async (
  filter: Record<string, unknown>,
  skip: number,
  limit: number
): Promise<[any[], number]> => {
  const [result] = await PaymentTransaction.aggregate([
    { $match: filter },
    { $sort: { createdAt: 1 } },
    { $group: { _id: { $ifNull: ['$booking', '$_id'] }, row: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$row' } },
    {
      $facet: {
        rows: [{ $sort: { createdAt: -1 } }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: 'count' }],
      },
    },
  ])

  const rows = await PaymentTransaction.populate(result?.rows || [], [
    { path: 'user', select: 'name' },
    { path: 'artist', select: 'name' },
  ])
  return [rows as unknown as any[], result?.total[0]?.count || 0]
}

/** How much of each quote advance on this page was later taken back, by release row id. */
const getReversedAdvances = async (rows: any[]) => {
  const ids = rows
    .map((t) => String(t.transactionId))
    .filter((id) => id.endsWith('-ADVANCE-RELEASE'))
    .map((id) => id.replace(/RELEASE$/, 'REVERSAL'))
  if (!ids.length) return new Map<string, number>()

  const reversals = await PaymentTransaction.find({ transactionId: { $in: ids } })
    .select('transactionId amount')
    .lean()
  return new Map(
    reversals.map((r: any) => [r.transactionId.replace(/REVERSAL$/, 'RELEASE'), r.amount || 0])
  )
}

/**
 * 3. Admin Financial Management (Figma Admin/9.png)
 */
const getAdminFinanceOverview = async (query: {
  timeframe?: 'daily' | 'weekly' | 'monthly' | 'yearly'
  tab?: 'booking_payments' | 'refunds' | 'commissions' | 'withdrawals' | 'failed'
  page?: number | string
  limit?: number | string
  searchTerm?: string
}) => {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 10))
  const skip = (page - 1) * limit

  const todayStart = moment().startOf('day').toDate()
  const monthStart = moment().startOf('month').toDate()

  const prevMonthStart = moment().subtract(1, 'month').startOf('month').toDate()
  const yesterdayStart = moment().subtract(1, 'day').startOf('day').toDate()
  const completedTotal = async (createdAt?: Record<string, Date>) => {
    const agg = await Booking.aggregate([
      { $match: { status: BOOKING_STATUS.COMPLETED, ...(createdAt ? { createdAt } : {}) } },
      { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
    ])
    return agg[0]?.total || 0
  }
  const [priorTotal, prevMonthRevenue, yesterdayRevenue] = await Promise.all([
    completedTotal({ $lt: moment().subtract(30, 'days').toDate() }),
    completedTotal({ $gte: prevMonthStart, $lt: monthStart }),
    completedTotal({ $gte: yesterdayStart, $lt: todayStart }),
  ])

  // Top Cards
  const [totalGrossAgg, monthlyGrossAgg, todayGrossAgg] = await Promise.all([
    Booking.aggregate([
      { $match: { status: BOOKING_STATUS.COMPLETED } },
      { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
    ]),
    Booking.aggregate([
      { $match: { status: BOOKING_STATUS.COMPLETED, createdAt: { $gte: monthStart } } },
      { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
    ]),
    Booking.aggregate([
      { $match: { status: BOOKING_STATUS.COMPLETED, createdAt: { $gte: todayStart } } },
      { $group: { _id: null, total: { $sum: '$totalBookingPrice' } } },
    ]),
  ])

  const totalRevenue = totalGrossAgg[0]?.total || 0
  const monthlyRevenue = monthlyGrossAgg[0]?.total || 0
  const todayRevenue = todayGrossAgg[0]?.total || 0

  // Revenue Overview Chart
  const yearStart = moment().startOf('year').toDate()
  const monthlyAgg = await Booking.aggregate([
    {
      $match: {
        status: BOOKING_STATUS.COMPLETED,
        createdAt: { $gte: yearStart },
      },
    },
    {
      $group: {
        _id: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
        revenue: { $sum: '$totalBookingPrice' },
        commission: { $sum: '$platformCommissionAmount' },
      },
    },
  ])

  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mapAgg = new Map(monthlyAgg.map((item) => [item._id, item]))
  const chartData = monthNames.map((name, idx) => {
    const item = mapAgg.get(idx + 1)
    return {
      label: name,
      revenue: item?.revenue || 0,
      commission: item?.commission || 0,
    }
  })

  // Commission Settings
  const settings = await PlatformSettings.getSettings()

  // Payment Reports Table (Tab-based)
  const filterCond: Record<string, unknown> = {}
  if (query.tab === 'failed') {
    filterCond.status = PAYMENT_STATUS.FAILED
  } else if (query.tab === 'booking_payments') {
    filterCond.type = { $in: ['INITIAL_20', 'BALANCE_80', 'FULL_100'] }
    filterCond.transactionId = { $not: /-NO-SHOW-PAYOUT$/ }
  } else if (query.tab === 'commissions') {
    filterCond.marketplaceFee = { $gt: 0 }
    // A penalty is not a commission
    filterCond.type = { $ne: 'PENALTY' }
  } else if (query.tab === 'withdrawals') {
    // Money sent to professionals
    filterCond.$or = [
      { type: { $in: PAYOUT_TYPES }, status: { $ne: PAYMENT_STATUS.REFUNDED } },
      { transactionId: NO_SHOW_PAYOUT_ID },
    ]
  }

  if (query.searchTerm && query.searchTerm.trim()) {
    filterCond.$and = [{ transactionId: { $regex: escapeRegex(query.searchTerm.trim()), $options: 'i' } }]
  }

  const [transactions, totalTxns] =
    query.tab === 'refunds'
      ? await getRefundReportRows(query.searchTerm?.trim(), skip, limit)
      : query.tab === 'commissions'
        ? await getCommissionReportRows(filterCond, skip, limit)
        : await Promise.all([
          PaymentTransaction.find(filterCond)
            .populate('user', 'name')
            .populate('artist', 'name')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
          PaymentTransaction.countDocuments(filterCond),
        ])

  const reversed =
    query.tab === 'withdrawals'
      ? await getReversedAdvances(transactions)
      : new Map<string, number>()

  const reportRows = transactions.map((t: any) => {
    let amount = t.amount
    let status = t.status === PAYMENT_STATUS.SUCCEEDED ? 'Completed' : t.status
    if (query.tab === 'commissions') amount = t.marketplaceFee
    if (query.tab === 'withdrawals') {
      // What the professional received and still holds, not the gross price stored in "amount"
      const takenBack = reversed.get(t.transactionId) || 0
      amount = takenBack ? round2(Math.max(0, t.artistNetShare - takenBack)) : t.artistNetShare
      if (takenBack && amount === 0) status = 'Reversed'
    }

    return {
      transactionId: t.transactionId,
      type: TRANSACTION_LABELS[t.type] || 'Booking Payment',
      customerArtist: `${(t.user as any)?.name || 'Client'} / ${(t.artist as any)?.name || 'Professional'}`,
      amount,
      currency: t.currency || 'AUD',
      date: moment(t.createdAt).format('MMM D, YYYY'),
      status,
    }
  })

  return {
    metrics: {
      totalRevenue: {
        amount: totalRevenue,
        growth: calcPercentageChange(totalRevenue, priorTotal),
      },
      monthlyRevenue: {
        amount: monthlyRevenue,
        growth: calcPercentageChange(monthlyRevenue, prevMonthRevenue),
      },
      todayRevenue: {
        amount: todayRevenue,
        growth: calcPercentageChange(todayRevenue, yesterdayRevenue),
      },
    },
    revenueOverview: {
      timeframe: query.timeframe || 'monthly',
      chart: chartData,
    },
    commissionSettings: {
      // One commission rate for every visit type; there are no withdrawal limits
      platformCommissionPercentage: settings?.platformPercentage ?? 20,
      homeVisitCommissionPercentage: settings?.platformPercentage ?? 20,
      salonVisitCommissionPercentage: settings?.platformPercentage ?? 20,
      minWithdrawal: null,
      maxWithdrawal: null,
    },
    paymentReports: {
      meta: {
        page,
        limit,
        total: totalTxns,
        totalPages: Math.ceil(totalTxns / limit),
      },
      data: reportRows,
    },
  }
}

/**
 * 4. Admin Reports & Business Intelligence Analytics (Figma Admin/13.png)
 */
const getAdminReportsAnalytics = async (query: { year?: number; timeframe?: any; month?: number } = {}) => {
  return await reportServices.getFullReportsAnalytics(query)
}

export const adminOperationsServices = {
  getAdminDashboardOverview,
  getAdminRefunds,
  getAdminRefundDetails,
  processAdminRefundAction,
  getAdminFinanceOverview,
  getAdminReportsAnalytics,
}
