import '../../Booking/__tests__/money-bugs.env'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { google } from 'googleapis'
import configs from '@app/configs'
import { waitlistServices } from '../waitlist.services'
import { waitlistValidations } from '../waitlist.validations'

// No real credentials or network: the Sheets client is replaced
const appended: any[] = []
const rows = Array.from({ length: 30 }, (_, i) => [`u${i}@x.com`, 'customer', 'Sydney'])
Object.assign(configs.googleSheets, { sheetName: 'Sheet1', privateKey: 'fake' })
;(google as any).sheets = () => ({
  spreadsheets: {
    values: {
      get: async ({ range }: any) => ({ data: { values: range.includes('A2:D') ? rows : [['Email']] } }),
      append: async (args: any) => appended.push(args),
    },
  },
})

test('form input is stored as RAW text, never as a formula', async () => {
  await waitlistServices.createWaitlist({
    email: 'new@x.com',
    role: '=HYPERLINK("http://evil")',
    address: '+61 400 000 000',
  })
  assert.equal(appended[0].valueInputOption, 'RAW')
  assert.equal(appended[0].requestBody.values[0][2], '+61 400 000 000')
})

test('over-long values are rejected, ordinary ones are not', () => {
  const schema = waitlistValidations.createWaitlistSchema
  const body = { email: 'a@x.com', role: 'Beauty Professional', address: '1 George St\nSydney' }
  assert.equal(schema.safeParse({ body }).success, true)
  assert.equal(schema.safeParse({ body: { ...body, role: 'r'.repeat(101) } }).success, false)
  assert.equal(schema.safeParse({ body: { ...body, address: 'a'.repeat(501) } }).success, false)
})

test('page 2 with string query values returns one page', async () => {
  const result = await waitlistServices.getAllWaitlist({ page: '2', limit: '10' } as any)
  assert.equal(result.data.length, 10)
  assert.equal(result.data[0]!.email, 'u10@x.com')
  assert.equal(result.meta.page, 2)
})
