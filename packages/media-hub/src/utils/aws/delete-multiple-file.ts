import { DeleteObjectsCommand } from '@aws-sdk/client-s3'
import { s3Client } from '../../configs/aws.config'
import { extractS3KeyFromUrl } from './extract-s3-key'

export const deleteMultipleFilesFromS3 = async (urls: string[]) => {
  if (!urls.length) return
  const keys = urls.map(extractS3KeyFromUrl)

  // S3 deletes are strongly consistent: there is nothing to wait for afterwards
  const { Deleted, Errors } = await s3Client.send(
    new DeleteObjectsCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME as string,
      Delete: {
        Objects: keys.map((k) => ({ Key: k })),
      },
    })
  )

  if (Errors?.length) console.error('Failed to delete some objects from S3:', Errors)
  console.log(`Deleted ${Deleted?.length ?? 0} objects from the S3 bucket`)
}
