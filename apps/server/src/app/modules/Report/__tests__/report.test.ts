/** Report numbers and CSV export. Everything is faked: no real database. */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { Booking } from '@repo/db'
import { reportServices } from '../report.services'
import { csvCell, growthText } from '../report.utils'

afterEach(() => mock.restoreAll())

describe('CSV cells', () => {
  it('neutralises formulas and doubles quotes', () => {
    assert.strictEqual(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
    assert.strictEqual(csvCell('@SUM(A1)'), `"'@SUM(A1)"`)
    assert.strictEqual(csvCell('Jo "JJ" Lee'), `"Jo ""JJ"" Lee"`)
  })
  it('leaves numbers and percentages readable', () => {
    assert.strictEqual(csvCell(-12.5), '-12.5')
    assert.strictEqual(csvCell('+12.5%'), '"+12.5%"')
  })
})

describe('report numbers', () => {
  it('has no growth without an earlier period', () => {
    assert.strictEqual(growthText(500, 0), '0%')
    assert.strictEqual(growthText(150, 100), '+50.0%')
  })
  it('subtracts only the platform card fee from profit', async () => {
    const aggregate = mock.method(Booking, 'aggregate', async () => [
      { _id: 1, grossRevenue: 1000, commission: 200, stripeFees: 3.6 },
    ])
    const { summary } = await reportServices.getRevenueAnalytics(2026)
    assert.strictEqual(summary.totalProfit, 196.4)
    const group = (aggregate.mock.calls[0]!.arguments as any)[0][1].$group
    assert.ok(!JSON.stringify(group.stripeFees).includes('stripeBalanceFee'))
  })
  it('returns no locations instead of invented cities', async () => {
    mock.method(Booking, 'aggregate', async () => [])
    assert.deepStrictEqual(await reportServices.getLocationAnalytics(), [])
  })
})
