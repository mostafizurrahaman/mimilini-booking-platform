import { GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { s3Client } from '../../configs/aws.config'

export const getSignedUrlForS3 = async (key: string, expiresInSeconds: number) => {
  const command = new GetObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET_NAME!,
    Key: key,
  })

  return await getSignedUrl(s3Client, command, {
    expiresIn: expiresInSeconds,
  })
}

/**
 * The object key behind a stored value: a full URL of our bucket, or a bare key. Null for a link
 * to somewhere else. Stored URLs are `<bucket url>/<key>` unencoded, so the key is taken as it is.
 */
export const s3KeyFromStoredValue = (value: string): string | null => {
  if (!/^https?:\/\//i.test(value)) return value.replace(/^\/+/, '') || null

  const match = /^https?:\/\/([^/]+)\/(.+)$/i.exec(value)
  const bucket = process.env.AWS_S3_BUCKET_NAME?.toLowerCase()
  if (!match || !bucket || !match[1]!.toLowerCase().startsWith(`${bucket}.s3`)) return null
  return match[2]!
}
