import { AppError } from '@repo/shared'
import httpStatus from 'http-status'

/**
 * What a file really is, read from its first bytes. The name and the Content-Type a client sends
 * prove nothing. Only raster images are uploaded through this API: anything else is refused.
 */
type DetectedFileType = { mime: string; extensions: readonly string[] }

const JPEG = { mime: 'image/jpeg', extensions: ['jpg', 'jpeg'] }
const PNG = { mime: 'image/png', extensions: ['png'] }
const GIF = { mime: 'image/gif', extensions: ['gif'] }
const WEBP = { mime: 'image/webp', extensions: ['webp'] }
const BMP = { mime: 'image/bmp', extensions: ['bmp'] }
const TIFF = { mime: 'image/tiff', extensions: ['tiff'] }
const AVIF = { mime: 'image/avif', extensions: ['avif'] }
const HEIC = { mime: 'image/heic', extensions: ['heic'] }
const HEIF = { mime: 'image/heif', extensions: ['heic'] }

const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']
const AVIF_BRANDS = ['avif', 'avis']

const startsWith = (buffer: Buffer, bytes: number[]) =>
  bytes.every((byte, index) => buffer[index] === byte)

/** HEIC and AVIF share one container: the brands in its `ftyp` box tell them apart. */
const detectIsoImage = (buffer: Buffer): DetectedFileType | null => {
  if (buffer.toString('latin1', 4, 8) !== 'ftyp') return null

  const boxSize = Math.min(buffer.readUInt32BE(0), buffer.length)
  const major = buffer.toString('latin1', 8, 12)
  const compatible: string[] = []
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    compatible.push(buffer.toString('latin1', offset, offset + 4))
  }

  if (AVIF_BRANDS.includes(major)) return AVIF
  if (HEIC_BRANDS.includes(major)) return HEIC
  if (major !== 'mif1' && major !== 'msf1') return null
  return compatible.some((brand) => AVIF_BRANDS.includes(brand)) ? AVIF : HEIF
}

export const detectFileType = (buffer: Buffer): DetectedFileType | null => {
  if (buffer.length < 12) return null
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return JPEG
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PNG

  const head = buffer.toString('latin1', 0, 6)
  if (head === 'GIF87a' || head === 'GIF89a') return GIF
  if (head.startsWith('RIFF') && buffer.toString('latin1', 8, 12) === 'WEBP') return WEBP
  if (head.startsWith('BM')) return BMP
  if (startsWith(buffer, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buffer, [0x4d, 0x4d, 0x00, 0x2a])) {
    return TIFF
  }
  return detectIsoImage(buffer)
}

/** The content type to store the file as. Throws a 400 when the bytes do not match the name. */
export const verifyFileContent = (file: Express.Multer.File): string => {
  const extension = file.originalname.split('.').pop()?.toLowerCase() ?? ''
  const detected = detectFileType(file.buffer)

  if (!detected || !detected.extensions.includes(extension)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `File content does not match an allowed file type: ${file.originalname}`
    )
  }

  return detected.mime
}
