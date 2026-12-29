/** The public payment pages must not run anything that came in the query. */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { renderPaymentCancel, renderPaymentSuccess } from '../payment-web.controllers'

const render = (page: typeof renderPaymentSuccess, query: any) => {
  let html = ''
  const res: any = {
    setHeader: () => res,
    status: () => res,
    send: (body: string) => (html = body),
  }
  page({ query } as any, res)
  return html
}

const attack = `"'><script>x</script>`

describe('payment pages', () => {
  for (const page of [renderPaymentSuccess, renderPaymentCancel]) {
    for (const key of ['bookingNumber', 'penaltyId', 'session_id']) {
      it(`${page.name} escapes ${key}`, () => {
        const html = render(page, { [key]: attack })
        assert.ok(!html.includes('<script>x'))
        assert.ok(!html.includes(`"'>`))
      })
    }
    it(`${page.name} ignores repeated parameters`, () => {
      assert.ok(!render(page, { bookingNumber: ['<b>1', '2'] }).includes('<b>1'))
    })
  }
  it('keeps a normal reference in the page and the deep link', () => {
    const html = render(renderPaymentSuccess, { bookingNumber: 'BK-2612-E01T' })
    assert.ok(html.includes('#BK-2612-E01T'))
    assert.ok(html.includes('status=success&ref=BK-2612-E01T"'))
  })
})
