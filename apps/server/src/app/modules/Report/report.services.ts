import { BUSINESS_TIMEZONE } from '@app/libs/timezone'
import {
  Booking,
  User,
  ArtistProfile,
  ArtistServices,
  Review,
  AuthRoles,
  BOOKING_STATUS,
} from '@repo/db'
import moment from 'moment-timezone'
import { Types } from 'mongoose'
import type {
  TReportTimeframe,
  IUserGrowthPoint,
  IBookingStatusBreakdown,
  IRevenueAnalyticsPoint,
  ITopArtistReportItem,
  ICustomerRetentionReport,
  IPopularServiceReportItem,
  ILocationAnalyticsReportItem,
  IReportsAnalyticsResponse,
} from './report.interfaces'
import { csvRow, growthText } from './report.utils'

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A cancelled or declined booking earned nothing. */
const BOOKING_REVENUE = {
  $sum: {
    $cond: [
      { $in: ['$status', [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED]] },
      0,
      '$totalBookingPrice',
    ],
  },
}

/** Clients and professionals with at least one booking made in each period. */
const getActiveUsers = async (
  period: Record<string, unknown>,
  createdAt: Record<string, Date>
): Promise<Map<number, number>> => {
  const rows = await Booking.aggregate<{ _id: number; count: number }>([
    { $match: { createdAt } },
    { $project: { period, user: ['$customer', '$artist'] } },
    { $unwind: '$user' },
    { $group: { _id: { period: '$period', user: '$user' } } },
    { $group: { _id: '$_id.period', count: { $sum: 1 } } },
  ])
  return new Map(rows.map((r) => [r._id, r.count]))
}

/** Revenue of this year against last year for each artist or service on a leaderboard. */
const getYearGrowth = async (
  field: 'artist' | 'service',
  ids: Types.ObjectId[],
  year: number,
  match: Record<string, unknown>
): Promise<Map<string, string>> => {
  const revenueOf = async (y: number) => {
    const rows = await Booking.aggregate<{ _id: Types.ObjectId; revenue: number }>([
      {
        $match: {
          ...match,
          [field]: { $in: ids },
          createdAt: {
            $gte: moment().year(y).startOf('year').toDate(),
            $lte: moment().year(y).endOf('year').toDate(),
          },
        },
      },
      { $group: { _id: `$${field}`, revenue: BOOKING_REVENUE } },
    ])
    return new Map(rows.map((r) => [String(r._id), r.revenue]))
  }
  const [current, previous] = await Promise.all([revenueOf(year), revenueOf(year - 1)])
  return new Map(
    ids.map((id) => [
      String(id),
      growthText(current.get(String(id)) || 0, previous.get(String(id)) || 0),
    ])
  )
}

/**
 * 1. User Growth: New registrations vs Active users
 */
const getUserGrowth = async (
  timeframe: TReportTimeframe = 'monthly',
  year: number = moment().year(),
  month?: number
): Promise<IUserGrowthPoint[]> => {
  if (timeframe === 'daily') {
    const targetMonth = month ? month - 1 : moment().month()
    const startOfMonth = moment().year(year).month(targetMonth).startOf('month').toDate()
    const endOfMonth = moment().year(year).month(targetMonth).endOf('month').toDate()
    const daysInMonth = moment().year(year).month(targetMonth).daysInMonth()

    const dailyUsers = await User.aggregate<{ _id: number; count: number }>([
      {
        $match: {
          createdAt: { $gte: startOfMonth, $lte: endOfMonth },
          role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] },
        },
      },
      {
        $group: {
          _id: { $dayOfMonth: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
          count: { $sum: 1 },
        },
      },
    ])

    const dayMap = new Map(dailyUsers.map((d) => [d._id, d.count]))
    const activeMap = await getActiveUsers(
      { $dayOfMonth: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
      { $gte: startOfMonth, $lte: endOfMonth }
    )
    const points: IUserGrowthPoint[] = []

    for (let day = 1; day <= daysInMonth; day++) {
      const newCount = dayMap.get(day) || 0
      points.push({
        label: `${day} ${MONTH_NAMES[targetMonth]}`,
        newUsers: newCount,
        activeUsers: activeMap.get(day) || 0,
      })
    }
    return points
  }

  if (timeframe === 'weekly') {
    const startOfYear = moment().year(year).startOf('year').toDate()
    const endOfYear = moment().year(year).endOf('year').toDate()

    const weeklyUsers = await User.aggregate<{ _id: number; count: number }>([
      {
        $match: {
          createdAt: { $gte: startOfYear, $lte: endOfYear },
          role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] },
        },
      },
      {
        $group: {
          _id: { $isoWeek: '$createdAt' },
          count: { $sum: 1 },
        },
      },
    ])

    const weekMap = new Map(weeklyUsers.map((w) => [w._id, w.count]))
    const activeMap = await getActiveUsers(
      { $isoWeek: '$createdAt' },
      { $gte: startOfYear, $lte: endOfYear }
    )
    const currentWeek = year === moment().year() ? moment().isoWeek() : 52
    const points: IUserGrowthPoint[] = []

    for (let w = 1; w <= Math.min(currentWeek, 52); w++) {
      const count = weekMap.get(w) || 0
      points.push({
        label: `W${w}`,
        newUsers: count,
        activeUsers: activeMap.get(w) || 0,
      })
    }
    return points
  }

  if (timeframe === 'yearly') {
    const startYear = year - 4
    const startDate = moment().year(startYear).startOf('year').toDate()

    const yearlyUsers = await User.aggregate<{ _id: number; count: number }>([
      {
        $match: {
          createdAt: { $gte: startDate },
          role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] },
        },
      },
      {
        $group: {
          _id: { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
          count: { $sum: 1 },
        },
      },
    ])

    const yearMap = new Map(yearlyUsers.map((y) => [y._id, y.count]))
    const activeMap = await getActiveUsers(
      { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
      { $gte: startDate }
    )
    const points: IUserGrowthPoint[] = []

    for (let y = startYear; y <= year; y++) {
      const count = yearMap.get(y) || 0
      points.push({
        label: String(y),
        newUsers: count,
        activeUsers: activeMap.get(y) || 0,
      })
    }
    return points
  }

  // Default: monthly for selected year
  const yearStart = moment().year(year).startOf('year').toDate()
  const yearEnd = moment().year(year).endOf('year').toDate()

  const monthlyUsers = await User.aggregate<{ _id: number; count: number }>([
    {
      $match: {
        createdAt: { $gte: yearStart, $lte: yearEnd },
        role: { $in: [AuthRoles.CUSTOMER, AuthRoles.ARTIST] },
      },
    },
    {
      $group: {
        _id: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
        count: { $sum: 1 },
      },
    },
  ])

  const monthMap = new Map(monthlyUsers.map((m) => [m._id, m.count]))
  const activeMap = await getActiveUsers(
    { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
    { $gte: yearStart, $lte: yearEnd }
  )
  return MONTH_NAMES.map((name, idx) => {
    const newCount = monthMap.get(idx + 1) || 0
    return {
      label: name,
      newUsers: newCount,
      activeUsers: activeMap.get(idx + 1) || 0,
    }
  })
}

interface IStatusCounts {
  completed: number
  confirmed: number
  cancelled: number
  in_progress: number
  requested: number
  no_show: number
  other: number
}

/**
 * 2. Booking Analytics: Status breakdown over last N months (default 6)
 */
const getBookingAnalytics = async (months: number = 6): Promise<IBookingStatusBreakdown[]> => {
  const startDate = moment().subtract(months - 1, 'months').startOf('month').toDate()

  const monthlyAgg = await Booking.aggregate<{
    _id: { year: number; month: number; status: string }
    count: number
  }>([
    { $match: { createdAt: { $gte: startDate } } },
    {
      $group: {
        _id: {
          year: { $year: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
          month: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
          status: '$status',
        },
        count: { $sum: 1 },
      },
    },
  ])

  // Build matrix for each of the last N months
  const result: IBookingStatusBreakdown[] = []

  for (let i = months - 1; i >= 0; i--) {
    const targetDate = moment().subtract(i, 'months')
    const targetYear = targetDate.year()
    const targetMonthNum = targetDate.month() + 1
    const monthName = MONTH_NAMES[targetMonthNum - 1] || 'Jan'

    const statusCounts: IStatusCounts = {
      completed: 0,
      confirmed: 0,
      cancelled: 0,
      in_progress: 0,
      requested: 0,
      no_show: 0,
      other: 0,
    }

    let total = 0

    monthlyAgg.forEach((item) => {
      if (item._id.year === targetYear && item._id.month === targetMonthNum) {
        total += item.count
        const st = item._id.status
        if (st === BOOKING_STATUS.COMPLETED) {
          statusCounts.completed += item.count
        } else if (st === BOOKING_STATUS.CONFIRMED) {
          statusCounts.confirmed += item.count
        } else if (st === BOOKING_STATUS.CANCELLED) {
          statusCounts.cancelled += item.count
        } else if (st === BOOKING_STATUS.IN_PROGRESS) {
          statusCounts.in_progress += item.count
        } else if (st === BOOKING_STATUS.REQUESTED) {
          statusCounts.requested += item.count
        } else if (st === BOOKING_STATUS.NO_SHOW || (st as any) === 'no_show_pending') {
          statusCounts.no_show += item.count
        } else {
          statusCounts.other += item.count
        }
      }
    })

    result.push({
      month: monthName,
      year: targetYear,
      totalBookings: total,
      statusBreakdown: {
        completed: statusCounts.completed,
        confirmed: statusCounts.confirmed,
        cancelled: statusCounts.cancelled,
        in_progress: statusCounts.in_progress,
        requested: statusCounts.requested,
        no_show: statusCounts.no_show,
        other: statusCounts.other,
      },
    })
  }

  return result
}

/**
 * 3. Revenue Analytics: Annual revenue, commission & profit performance
 */
const getRevenueAnalytics = async (year: number = moment().year()) => {
  const yearStart = moment().year(year).startOf('year').toDate()
  const yearEnd = moment().year(year).endOf('year').toDate()

  const revenueAgg = await Booking.aggregate<{
    _id: number
    grossRevenue: number
    commission: number
    stripeFees: number
  }>([
    {
      $match: {
        createdAt: { $gte: yearStart, $lte: yearEnd },
        status: {
          $in: [
            BOOKING_STATUS.COMPLETED,
            BOOKING_STATUS.CONFIRMED,
            BOOKING_STATUS.IN_PROGRESS,
          ],
        },
      },
    },
    {
      $group: {
        _id: { $month: { date: '$createdAt', timezone: BUSINESS_TIMEZONE } },
        grossRevenue: { $sum: '$totalBookingPrice' },
        commission: { $sum: '$platformCommissionAmount' },
        // Only the deposit fee is the platform's; the balance fee comes out of the artist's payout
        stripeFees: { $sum: { $ifNull: ['$stripeInitialFee', 0] } },
      },
    },
  ])

  const revMap = new Map(revenueAgg.map((r) => [r._id, r]))

  let totalRevenue = 0
  let totalCommission = 0
  let totalProfit = 0

  const monthly: IRevenueAnalyticsPoint[] = MONTH_NAMES.map((name, idx) => {
    const data = revMap.get(idx + 1)
    const rev = data?.grossRevenue || 0
    const comm = data?.commission || 0
    const fees = data?.stripeFees || 0
    const prof = Math.max(0, comm - fees)

    totalRevenue += rev
    totalCommission += comm
    totalProfit += prof

    return {
      month: name,
      revenue: rev,
      commission: comm,
      profit: prof,
    }
  })

  return {
    monthly,
    summary: {
      totalRevenue,
      totalCommission,
      totalProfit,
      netProfitMarginPercent: totalRevenue > 0 ? Number(((totalProfit / totalRevenue) * 100).toFixed(1)) : 0,
    },
  }
}

/**
 * 4. Top Artists Leaderboard (Performance ranking)
 */
const getTopArtists = async (query: { limit?: number; page?: number; year?: number } = {}): Promise<ITopArtistReportItem[]> => {
  const limit = query.limit || 7
  const page = query.page || 1
  const skip = (page - 1) * limit

  const matchFilter: Record<string, any> = { status: BOOKING_STATUS.COMPLETED }
  if (query.year) {
    matchFilter.createdAt = {
      $gte: moment().year(query.year).startOf('year').toDate(),
      $lte: moment().year(query.year).endOf('year').toDate(),
    }
  }

  const topArtistsAgg = await Booking.aggregate<{
    _id: Types.ObjectId
    bookingsCount: number
    revenue: number
  }>([
    { $match: matchFilter },
    {
      $group: {
        _id: '$artist',
        bookingsCount: { $sum: 1 },
        revenue: { $sum: '$totalBookingPrice' },
      },
    },
    { $sort: { revenue: -1 } },
    { $skip: skip },
    { $limit: limit },
  ])

  const artistUserIds = topArtistsAgg.map((a) => a._id)

  const [artists, services, reviews, growth] = await Promise.all([
    User.find({ _id: { $in: artistUserIds } }).select('name profileImage email').lean(),
    ArtistServices.find({ artist: { $in: artistUserIds }, isActive: true })
      .populate('category', 'name')
      .lean(),
    Review.aggregate<{ _id: Types.ObjectId; avgRating: number }>([
      { $match: { artist: { $in: artistUserIds }, isActive: true } },
      { $group: { _id: '$artist', avgRating: { $avg: '$rating' } } },
    ]),
    getYearGrowth('artist', artistUserIds, query.year || moment().year(), {
      status: BOOKING_STATUS.COMPLETED,
    }),
  ])

  const userMap = new Map(artists.map((u) => [String(u._id), u]))
  const categoryMap = new Map(
    services.map((s: any) => [String(s.artist), s.category?.name || ''])
  )
  const reviewMap = new Map(reviews.map((r) => [String(r._id), r.avgRating]))

  return topArtistsAgg.map((item, index) => {
    const artistUser = userMap.get(String(item._id))
    const rating = reviewMap.get(String(item._id)) || 0

    return {
      rank: skip + index + 1,
      artistId: String(item._id),
      name: artistUser?.name || 'Artist',
      profileImage: artistUser?.profileImage || null,
      category: categoryMap.get(String(item._id)) || '',
      bookings: item.bookingsCount,
      revenue: item.revenue,
      rating: Number(rating.toFixed(2)),
      growth: growth.get(String(item._id)) || '0%',
    }
  })
}

/**
 * 5. Customer Retention Breakdown
 */
const getCustomerRetention = async (year?: number): Promise<ICustomerRetentionReport> => {
  const matchFilter: Record<string, any> = {}
  if (year) {
    matchFilter.createdAt = {
      $gte: moment().year(year).startOf('year').toDate(),
      $lte: moment().year(year).endOf('year').toDate(),
    }
  }

  const [totalCustomers, customerBookingsAgg, completedRevenueAgg, activeArtistsCount] = await Promise.all([
    User.countDocuments({ role: AuthRoles.CUSTOMER }),
    Booking.aggregate<{ _id: Types.ObjectId; count: number }>([
      ...(Object.keys(matchFilter).length ? [{ $match: matchFilter }] : []),
      { $group: { _id: '$customer', count: { $sum: 1 } } },
    ]),
    Booking.aggregate<{ _id: null; totalRevenue: number }>([
      { $match: { status: BOOKING_STATUS.COMPLETED } },
      { $group: { _id: null, totalRevenue: { $sum: '$totalBookingPrice' } } },
    ]),
    User.countDocuments({ role: AuthRoles.ARTIST, status: 'active' }),
  ])

  let newCustomers = 0
  let returningCustomers = 0
  let repeatBookings = 0

  customerBookingsAgg.forEach((item) => {
    if (item.count === 1) {
      newCustomers += 1
    } else if (item.count > 1) {
      returningCustomers += 1
      repeatBookings += item.count
    }
  })

  const bookedCustomers = customerBookingsAgg.length
  const repeatRate = bookedCustomers > 0 ? Number(((returningCustomers / bookedCustomers) * 100).toFixed(1)) : 0

  const totalRev = completedRevenueAgg[0]?.totalRevenue || 0
  const avgIncomePerArtist = activeArtistsCount > 0 ? Math.round(totalRev / activeArtistsCount) : 0

  return {
    newCustomers: Math.max(newCustomers, totalCustomers - returningCustomers),
    returningCustomers,
    repeatBookings,
    repeatRatePercent: repeatRate,
    avgIncomePerArtist,
    totalCustomers,
  }
}

/**
 * 6. Popular Services Leaderboard
 */
const getPopularServices = async (query: { limit?: number; page?: number } = {}): Promise<IPopularServiceReportItem[]> => {
  const limit = query.limit || 5
  const page = query.page || 1
  const skip = (page - 1) * limit

  const popularServicesAgg = await Booking.aggregate<{
    _id: Types.ObjectId
    bookingsCount: number
    revenue: number
  }>([
    { $match: { service: { $ne: null } } },
    {
      $group: {
        _id: '$service',
        bookingsCount: { $sum: 1 },
        revenue: BOOKING_REVENUE,
      },
    },
    { $sort: { bookingsCount: -1 } },
    { $skip: skip },
    { $limit: limit },
  ])

  const serviceIds = popularServicesAgg.map((s) => s._id)
  const populatedServices = await ArtistServices.find({ _id: { $in: serviceIds } })
    .populate('category', 'name')
    .lean()

  const serviceMap = new Map(populatedServices.map((s) => [String(s._id), s]))
  const growth = await getYearGrowth('service', serviceIds, moment().year(), {})

  return popularServicesAgg.map((item, idx) => {
    const serviceDoc = serviceMap.get(String(item._id))
    return {
      rank: skip + idx + 1,
      serviceId: String(item._id),
      name: serviceDoc?.name || 'Beauty Service',
      bookingsCount: item.bookingsCount,
      revenue: item.revenue,
      category: (serviceDoc?.category as any)?.name || 'Beauty',
      growth: growth.get(String(item._id)) || '0%',
    }
  })
}

/**
 * 7. Location Analytics
 */
const getLocationAnalytics = async (query: { limit?: number } = {}): Promise<ILocationAnalyticsReportItem[]> => {
  const limit = query.limit || 6

  const locationAgg = await Booking.aggregate<{
    _id: { suburb?: string; state?: string }
    bookingsCount: number
    revenue: number
  }>([
    {
      $match: {
        'serviceLocationSnapshot.suburb': { $exists: true, $nin: [null, ''] },
      },
    },
    {
      $group: {
        _id: {
          suburb: '$serviceLocationSnapshot.suburb',
          state: '$serviceLocationSnapshot.state',
        },
        bookingsCount: { $sum: 1 },
        revenue: BOOKING_REVENUE,
      },
    },
    { $sort: { bookingsCount: -1 } },
    { $limit: limit },
  ])

  return locationAgg.map((loc) => ({
    city: [loc._id.suburb, loc._id.state].filter(Boolean).join(', '),
    state: loc._id.state || undefined,
    bookingsCount: loc.bookingsCount,
    revenue: loc.revenue,
  }))
}

/**
 * Master Reports & Analytics Aggregator (Figma Admin/13.png)
 */
const getFullReportsAnalytics = async (query: {
  year?: number
  timeframe?: TReportTimeframe
  month?: number
} = {}): Promise<IReportsAnalyticsResponse> => {
  const currentYear = query.year || moment().year()
  const timeframe: TReportTimeframe = query.timeframe || 'monthly'

  const [
    userGrowth,
    bookingAnalytics,
    revenueAnalytics,
    topArtists,
    customerRetention,
    popularServices,
    locationAnalytics,
  ] = await Promise.all([
    getUserGrowth(timeframe, currentYear, query.month),
    getBookingAnalytics(6),
    getRevenueAnalytics(currentYear),
    getTopArtists({ limit: 7, year: currentYear }),
    getCustomerRetention(currentYear),
    getPopularServices({ limit: 5 }),
    getLocationAnalytics({ limit: 6 }),
  ])

  return {
    period: {
      year: currentYear,
      timeframe,
      updatedAt: new Date().toISOString(),
    },
    userGrowth,
    bookingAnalytics,
    revenueAnalytics,
    topArtists,
    customerRetention,
    popularServices,
    locationAnalytics,
  }
}

/**
 * 8. Export Report Data (CSV or JSON)
 */
const exportReport = async (query: {
  type?: 'analytics' | 'revenue' | 'artists' | 'services'
  format?: 'json' | 'csv'
  year?: number
} = {}) => {
  const type = query.type || 'analytics'
  const format = query.format || 'json'
  const year = query.year || moment().year()

  if (type === 'revenue') {
    const data = await getRevenueAnalytics(year)
    if (format === 'csv') {
      const header = 'Month,Gross Revenue ($),Platform Commission ($),Net Profit ($)\n'
      const rows = data.monthly
        .map((m) => csvRow([m.month, m.revenue, m.commission, m.profit]))
        .join('\n')
      return { format: 'csv', filename: `revenue-report-${year}.csv`, data: header + rows }
    }
    return { format: 'json', data }
  }

  if (type === 'artists') {
    const data = await getTopArtists({ limit: 50, year })
    if (format === 'csv') {
      const header = 'Rank,Professional ID,Name,Category,Bookings,Revenue ($),Rating,Growth\n'
      const rows = data
        .map((a) =>
          csvRow([a.rank, a.artistId, a.name, a.category, a.bookings, a.revenue, a.rating, a.growth])
        )
        .join('\n')
      return { format: 'csv', filename: `top-artists-report-${year}.csv`, data: header + rows }
    }
    return { format: 'json', data }
  }

  if (type === 'services') {
    const data = await getPopularServices({ limit: 50 })
    if (format === 'csv') {
      const header = 'Rank,Service ID,Name,Category,Bookings,Revenue ($),Growth\n'
      const rows = data
        .map((s) =>
          csvRow([s.rank, s.serviceId, s.name, s.category, s.bookingsCount, s.revenue, s.growth])
        )
        .join('\n')
      return { format: 'csv', filename: `popular-services-report-${year}.csv`, data: header + rows }
    }
    return { format: 'json', data }
  }

  // Default: full analytics
  const fullData = await getFullReportsAnalytics({ year })
  if (format === 'csv') {
    const header = 'Metric,Value\n'
    const summaryRows = [
      `Total Annual Revenue,$${fullData.revenueAnalytics.summary.totalRevenue}`,
      `Total Commission,$${fullData.revenueAnalytics.summary.totalCommission}`,
      `Total Net Profit,$${fullData.revenueAnalytics.summary.totalProfit}`,
      `Repeat Rate,${fullData.customerRetention.repeatRatePercent}%`,
      `Avg Income Per Professional,${fullData.customerRetention.avgIncomePerArtist}`,
    ].join('\n')
    return { format: 'csv', filename: `platform-analytics-report-${year}.csv`, data: header + summaryRows }
  }

  return { format: 'json', data: fullData }
}

export const reportServices = {
  getUserGrowth,
  getBookingAnalytics,
  getRevenueAnalytics,
  getTopArtists,
  getCustomerRetention,
  getPopularServices,
  getLocationAnalytics,
  getFullReportsAnalytics,
  exportReport,
}
