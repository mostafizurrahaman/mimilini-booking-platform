/**
 * Upload checks and private identity documents. S3 is an in-memory fake; signing is local.
 *
 * Run from apps/server:
 *   pnpm exec tsx --test --test-force-exit src/app/modules/ArtistProfile/__tests__/uploads.test.ts
 */
// Must stay the first import: no real database, key or bucket may be reachable.
import './uploads.env'
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { ArtistProfile } from '@repo/db'
import {
  multerFactory,
  uploadMultipleFileToS3,
  uploadSingleFileToS3,
} from '../../../../../../../packages/media-hub/src'
import { s3Client } from '../../../../../../../packages/media-hub/src/configs/aws.config'
import globalErrorHandler from '@app/middlewares/global-error-handler'
import { notFound } from '@app/middlewares/not-found'
import { formatPhoneNumber } from '@app/libs/format-phone'
import { artistProfileServices } from '../artist-profile.services'
import { withSignedDocuments } from '../identity-documents'
import { artistProfileRoutes } from '../artist-profile.routes'
import { bannerRoutes } from '../../Banner/banner.routes'
import { beautyInspirationRoutes } from '../../BeautyInspiration/beauty-inspiration.routes'
import { authRoutes } from '../../Auth/user.routes'

afterEach(() => mock.restoreAll())

const BUCKET = 'https://test-bucket.s3.ap-southeast-2.amazonaws.com'
const bytes = (head: number[] | string) =>
  Buffer.concat([Buffer.from(head as any), Buffer.alloc(32)])
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0])
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const iso = (major: string, ...compatible: string[]) => {
  const box = Buffer.from(`\0\0\0\0ftyp${major}\0\0\0\0${compatible.join('')}`, 'latin1')
  box.writeUInt32BE(box.length, 0)
  return box
}

const send = async (files: [string, Buffer, string][], maxSizeInMB = 10) => {
  const app = express()
  app.post('/', multerFactory({ category: 'image', maxSizeInMB }).array('f', 5), (req, res) => {
    res.json((req.files as Express.Multer.File[]).map((file) => file.mimetype))
  })
  app.use(notFound)
  app.use(globalErrorHandler)
  const server = app.listen(0)
  const form = new FormData()
  for (const [name, buffer, type] of files) {
    form.append('f', new Blob([new Uint8Array(buffer)], { type }), name)
  }
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const res = await fetch(`${url}/`, { method: 'POST', body: form })
    const missing = await fetch(`${url}/nothing`)
    return { status: res.status, body: (await res.json()) as any, missing: await missing.json() }
  } finally {
    server.close()
  }
}

describe('upload content check', () => {
  it('keeps every image format and takes the type from the bytes', async () => {
    const accepted: [string, Buffer, string][] = [
      ['a.JPG', JPEG, 'image/jpg'],
      ['b.png', PNG, 'text/html'],
      ['c.heic', iso('heic', 'mif1', 'heic'), 'application/octet-stream'],
      ['d.heic', iso('mif1', 'mif1', 'heic'), 'image/heic'],
      ['e.avif', iso('mif1', 'mif1', 'avif'), 'image/avif'],
    ]
    const { status, body } = await send(accepted)
    assert.strictEqual(status, 200)
    assert.deepStrictEqual(body, [
      'image/jpeg',
      'image/png',
      'image/heic',
      'image/heif',
      'image/avif',
    ])
    for (const [name, head] of [
      ['a.gif', 'GIF89a'],
      ['a.webp', 'RIFF\0\0\0\0WEBP'],
      ['a.bmp', 'BM'],
      ['a.tiff', 'II*\0'],
    ] as const) {
      assert.strictEqual((await send([[name, bytes(head), '']])).status, 200, name)
    }
  })

  it('answers 400 to a disguised, mismatched, svg, mistyped or oversized file', async () => {
    const rejected: [string, Buffer, number?][] = [
      ['x.jpg', bytes('<html><script>alert(1)</script>')],
      ['x.png', JPEG],
      ['x.svg', bytes('<svg xmlns="http://www.w3.org/2000/svg">')],
      ['x.html', JPEG],
      ['x.mp4', iso('isom', 'isom')],
      ['x.jpg', Buffer.concat([JPEG, Buffer.alloc(2 * 1024 * 1024)]), 1],
    ]
    for (const [name, buffer, max] of rejected) {
      const { status, body } = await send([[name, buffer, 'image/jpeg']], max)
      assert.strictEqual(status, 400, name)
      assert.strictEqual(body.success, false)
    }
  })

  it('a 404 is not a success', async () => {
    assert.strictEqual(((await send([])).missing as any).success, false)
  })
})

const file = (originalname: string, buffer: Buffer) =>
  ({ originalname, buffer, mimetype: 'text/html' }) as Express.Multer.File

describe('S3 upload', () => {
  it('stores the detected type, private only when asked', async () => {
    const calls = mock.method(s3Client, 'send', async () => ({}))
    await uploadSingleFileToS3(file('me #1?.jpg', JPEG), 'selfies', { isPrivate: true })
    const saved = await uploadSingleFileToS3(file('p.png', PNG), 'profileImages')
    const [first, second] = calls.mock.calls.map((call: any) => call.arguments[0].input)
    assert.strictEqual(first.ContentType, 'image/jpeg')
    assert.strictEqual(first.ACL, 'private')
    assert.ok(first.Key.endsWith('-me_-1-.jpg'), first.Key)
    assert.strictEqual(second.ACL, 'public-read')
    assert.strictEqual(saved.url, `${BUCKET}/${saved.key}`)
  })

  it('one bad file stops the batch before anything is stored', async () => {
    const calls = mock.method(s3Client, 'send', async () => ({}))
    await assert.rejects(
      uploadMultipleFileToS3([file('a.jpg', JPEG), file('b.jpg', PNG)], 'chatImages'),
      (error: any) => error.statusCode === 400
    )
    assert.strictEqual(calls.mock.callCount(), 0)
  })
})

describe('identity documents', () => {
  const assertSigned = (url: string, key: string) => {
    const parsed = new URL(url)
    assert.strictEqual(decodeURIComponent(parsed.pathname.slice(1)), key)
    assert.strictEqual(parsed.searchParams.get('x-id'), 'GetObject')
    assert.strictEqual(parsed.searchParams.get('X-Amz-Expires'), '900')
    assert.ok(parsed.searchParams.get('X-Amz-Signature'))
  }

  it('signs stored URLs, old names included, and leaves the rest alone', async () => {
    const record = {
      _id: 'p1',
      drivingLicenseFrontSide: `${BUCKET}/licenses/1-old licence #2?.jpg`,
      drivingLicenseBackSide: 'https://elsewhere.example/back.jpg',
      selfie: null,
    }
    const signed: any = await withSignedDocuments(record)
    assertSigned(signed.drivingLicenseFrontSide, 'licenses/1-old licence #2?.jpg')
    assert.strictEqual(signed.drivingLicenseBackSide, record.drivingLicenseBackSide)
    assert.strictEqual(signed.selfie, null)
    assert.ok(record.drivingLicenseFrontSide.startsWith(BUCKET), 'stored value is untouched')
    assert.ok(!('selfie' in ((await withSignedDocuments({})) as any)))
  })

  it('the artist gets signed links from verification status', async () => {
    mock.method(ArtistProfile, 'findOne', async () => ({
      _id: 'p1',
      selfie: `${BUCKET}/selfies/1-me.jpg`,
    }))
    const result: any = await artistProfileServices.getVerificationStatus({
      _id: 'u1',
      isProfileCompleted: true,
    } as any)
    assertSigned(result.selfie, 'selfies/1-me.jpg')
  })
})

describe('auth runs before the upload is read', () => {
  const routes: [any, string, string][] = [
    [artistProfileRoutes, 'post', '/'],
    [artistProfileRoutes, 'patch', '/'],
    [artistProfileRoutes, 'patch', '/resubmit'],
    [artistProfileRoutes, 'patch', '/add-portfolio'],
    [artistProfileRoutes, 'patch', '/add-certification'],
    [bannerRoutes, 'post', '/'],
    [bannerRoutes, 'patch', '/:bannerId'],
    [beautyInspirationRoutes, 'post', '/'],
    [beautyInspirationRoutes, 'patch', '/:id'],
    [authRoutes, 'patch', '/profile'],
    [authRoutes, 'patch', '/change-profile'],
  ]

  it('every protected upload route rejects a request without a token first', async () => {
    for (const [router, method, path] of routes) {
      const layer = (router.stack ?? router.router.stack).find((l: any) => l.route?.path === path && l.route.methods[method])
      const error: any = await new Promise((done) =>
        layer.route.stack[0].handle({ headers: {} }, {}, done)
      )
      assert.strictEqual(error?.statusCode, 401, `${method} ${path}`)
    }
  })
})

describe('phone for Stripe', () => {
  it('returns E.164, or nothing when it cannot', () => {
    for (const phone of ['0412 345 678', '412345678', '61412345678', '+61 412 345 678']) {
      assert.strictEqual(formatPhoneNumber(phone), '+61412345678', phone)
    }
    assert.strictEqual(formatPhoneNumber('+8801712345678'), '+8801712345678')
    for (const phone of ['', '01712345678', 'abc', undefined as any]) {
      assert.strictEqual(formatPhoneNumber(phone), undefined, String(phone))
    }
  })
})
