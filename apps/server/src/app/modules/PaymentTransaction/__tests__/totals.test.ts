/** Money totals over PaymentTransaction rows. Everything is faked: no real database or Stripe. */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking, PaymentTransaction, PlatformSettings } from '@repo/db'
import { paymentTransactionServices } from '../payment-transaction.services'
import { adminOperationsServices } from '../../AdminOperations/admin-operations.services'

afterEach(() => mock.restoreAll())

/* Just enough of MongoDB to run the real filters and pipelines over rows in memory. */
const expr = (e: any, doc: any): any => {
  if (typeof e === 'string' && e.startsWith('$')) return doc[e.slice(1)]
  if (Array.isArray(e)) return e.map((x) => expr(x, doc))
  if (!e || typeof e !== 'object' || e instanceof RegExp) return e
  const [op, a] = Object.entries(e)[0] as [string, any]
  if (op === '$cond') return expr(a[0], doc) ? expr(a[1], doc) : expr(a[2], doc)
  if (op === '$and') return a.every((x: any) => expr(x, doc))
  if (op === '$or') return a.some((x: any) => expr(x, doc))
  if (op === '$eq') return expr(a[0], doc) === expr(a[1], doc)
  if (op === '$ne') return expr(a[0], doc) !== expr(a[1], doc)
  if (op === '$in') return expr(a[1], doc).includes(expr(a[0], doc))
  if (op === '$regexMatch') return a.regex.test(expr(a.input, doc))
  if (op === '$ifNull') return expr(a[0], doc) ?? expr(a[1], doc)
  throw new Error(`unsupported ${op}`)
}
const matches = (doc: any, filter: any): boolean =>
  Object.entries(filter).every(([key, want]: [string, any]) => {
    if (key === '$and') return want.every((f: any) => matches(doc, f))
    if (key === '$or') return want.some((f: any) => matches(doc, f))
    const value = doc[key]
    if (want instanceof RegExp) return want.test(value)
    if (want && Object.getPrototypeOf(want) === Object.prototype) {
      return Object.entries(want).every(([op, arg]: [string, any]) => {
        if (op === '$in') return arg.includes(value)
        if (op === '$nin') return !arg.includes(value)
        if (op === '$ne') return value !== arg
        if (op === '$gt') return value > arg
        if (op === '$not') return !arg.test(value)
        throw new Error(`unsupported ${op}`)
      })
    }
    return String(value) === String(want)
  })
const aggregate = (docs: any[], pipeline: any[]): any[] =>
  pipeline.reduce((input: any[], stage: any) => {
    const [op, a] = Object.entries(stage)[0] as [string, any]
    if (op === '$match') return input.filter((d) => matches(d, a))
    if (op === '$addFields')
      return input.map((d) => ({
        ...d,
        ...Object.fromEntries(Object.entries(a).map(([k, v]) => [k, expr(v, d)])),
      }))
    if (op === '$sort') {
      const [key, dir] = Object.entries(a)[0] as [string, number]
      return [...input].sort((x, y) => (x[key] - y[key]) * dir)
    }
    if (op === '$group') {
      const groups = new Map<any, any>()
      for (const d of input) {
        const id = expr(a._id, d)
        const g = groups.get(id) || { _id: id }
        for (const [k, v] of Object.entries(a) as [string, any][]) {
          if (k === '_id') continue
          if (v.$sum !== undefined) g[k] = (g[k] || 0) + expr(v.$sum, d)
          else if (v.$first === '$$ROOT') g[k] ??= d
          else throw new Error('unsupported accumulator')
        }
        groups.set(id, g)
      }
      return [...groups.values()]
    }
    if (op === '$replaceRoot') return input.map((d) => expr(a.newRoot, d))
    if (op === '$facet')
      return [
        Object.fromEntries(
          Object.entries(a).map(([k, p]: [string, any]) => [k, aggregate(input, p)])
        ),
      ]
    if (op === '$skip') return input.slice(a)
    if (op === '$limit') return input.slice(0, a)
    if (op === '$count') return input.length ? [{ [a]: input.length }] : []
    throw new Error(`unsupported stage ${op}`)
  }, docs)

const CUSTOMER = '64b000000000000000000001'
const ARTIST = '64b000000000000000000002'
let clock = 0
const row = (booking: string, suffix: string, type: string, extra: any = {}) => ({
  transactionId: `TXN-${booking}-${suffix}`,
  booking,
  user: CUSTOMER,
  artist: ARTIST,
  type,
  status: 'SUCCEEDED',
  amount: 0,
  artistNetShare: 0,
  marketplaceFee: 0,
  createdAt: ++clock,
  ...extra,
})

// A: normal booking. B: no-show. C: quote advance taken back. D: advance kept (reversal failed).
const rows = [
  row('A', '01', 'INITIAL_20', { amount: 200, marketplaceFee: 200 }),
  row('A', '02', 'BALANCE_80', { amount: 800, artistNetShare: 766.5 }),
  row('A', 'SIGN-PAYOUT', 'STRIPE_TRANSFER', {
    amount: 1000,
    marketplaceFee: 200,
    artistNetShare: 766.5,
  }),
  row('B', 'NO-SHOW-PAYOUT', 'FULL_100', {
    amount: 110,
    marketplaceFee: 20,
    artistNetShare: 80,
  }),
  row('C', 'ADVANCE-RELEASE', 'STRIPE_TRANSFER', { amount: 300, artistNetShare: 286.5 }),
  row('C', 'ADVANCE-REVERSAL', 'STRIPE_TRANSFER', { status: 'REFUNDED', amount: 286.5 }),
  row('D', 'ADVANCE-RELEASE', 'STRIPE_TRANSFER', { amount: 300, artistNetShare: 286.5 }),
]

const chain = (result: any[]) => {
  const q: any = {
    then: (ok: any, fail: any) => Promise.resolve(result).then(ok, fail),
  }
  for (const m of ['sort', 'skip', 'limit', 'populate', 'select', 'lean']) q[m] = () => q
  return q
}
const fakeRows = () => {
  mock.method(PaymentTransaction, 'find', (filter: any) =>
    chain(rows.filter((r) => matches(r, filter)))
  )
  mock.method(PaymentTransaction, 'countDocuments', async (filter: any) =>
    rows.filter((r) => matches(r, filter)).length
  )
  mock.method(PaymentTransaction, 'aggregate', async (pipeline: any[]) => aggregate(rows, pipeline))
  mock.method(PaymentTransaction, 'populate', async (docs: any) => docs)
}

describe('professional totals', () => {
  it('counts each payout once and drops the retrieved advance', async () => {
    fakeRows()
    const { summary } = await paymentTransactionServices.getArtistTransactions(ARTIST, {})
    // 766.50 + 80 + 286.50 (D, still held); not the balance row, not C's returned advance
    assert.strictEqual(summary.totalEarnings, 1133)
    assert.strictEqual(summary.totalTransferred, 1133)
  })
})

describe('client totals and list', () => {
  it('leaves out payout and reversal rows', async () => {
    fakeRows()
    const result = await paymentTransactionServices.getCustomerTransactions(CUSTOMER, {})
    assert.strictEqual(result.summary.totalPaid, 1000)
    assert.strictEqual(result.summary.totalRefunded, 0)
    assert.deepStrictEqual(
      result.transactions.map((t: any) => t.transactionId),
      ['TXN-A-01', 'TXN-A-02']
    )
    assert.strictEqual(result.meta.total, 2)
  })
})

describe('admin finance tabs', () => {
  const overview = (query: any) => {
    fakeRows()
    mock.method(Booking, 'aggregate', async () => [])
    mock.method(PlatformSettings, 'getSettings', async () => ({ platformPercentage: 20 }))
    return adminOperationsServices.getAdminFinanceOverview(query)
  }

  it('shows nothing as sent for a retrieved advance', async () => {
    const { paymentReports } = await overview({ tab: 'withdrawals' })
    const amounts = Object.fromEntries(
      paymentReports.data.map((r) => [r.transactionId, [r.amount, r.status]])
    )
    assert.deepStrictEqual(amounts['TXN-C-ADVANCE-RELEASE'], [0, 'Reversed'])
    assert.deepStrictEqual(amounts['TXN-D-ADVANCE-RELEASE'], [286.5, 'Completed'])
    assert.strictEqual(amounts['TXN-C-ADVANCE-REVERSAL'], undefined)
  })

  it('lists the commission once per booking', async () => {
    const { paymentReports } = await overview({ tab: 'commissions', limit: 1 })
    assert.deepStrictEqual(paymentReports.meta, { page: 1, limit: 1, total: 2, totalPages: 2 })
    assert.strictEqual(paymentReports.data[0]!.amount, 20)

    mock.restoreAll()
    const second = await overview({ tab: 'commissions', limit: 1, page: 2 })
    assert.strictEqual(second.paymentReports.data[0]!.amount, 200)
    assert.strictEqual(second.paymentReports.data[0]!.transactionId, 'TXN-A-01')
  })
})
