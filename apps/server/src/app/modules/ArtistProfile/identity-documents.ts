import { getSignedUrlForS3, s3KeyFromStoredValue } from 'packages/media-hub/src'
import { logger } from '@app/libs/logger'

// Driving licence and selfie are private objects. The database keeps their plain URL; every
// response to an admin or the owning artist swaps it for a link that expires.
const DOCUMENT_FIELDS = ['drivingLicenseFrontSide', 'drivingLicenseBackSide', 'selfie'] as const
export const DOCUMENT_URL_TTL_SECONDS = 15 * 60

/** Never throws: callers use it after their data is already saved. */
const signDocument = async (value: string) => {
  try {
    const key = s3KeyFromStoredValue(value)
    return key ? await getSignedUrlForS3(key, DOCUMENT_URL_TTL_SECONDS) : value
  } catch (error) {
    logger.error(`[Identity documents] Could not sign a document link: ${(error as Error).message}`)
    return null
  }
}

/** A copy of the record (document or plain object) with its identity documents signed. */
export const withSignedDocuments = async <T>(record: T): Promise<T> => {
  if (!record) return record
  const source = record as any
  const copy: any = typeof source.toJSON === 'function' ? source.toJSON() : { ...source }

  await Promise.all(
    DOCUMENT_FIELDS.map(async (field) => {
      if (copy[field]) copy[field] = await signDocument(copy[field])
    })
  )
  return copy as T
}
