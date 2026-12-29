import { ListObjectsV2Command, PutObjectAclCommand } from '@aws-sdk/client-s3'
import { s3Client } from '../../configs/aws.config'

/** Sets every object under a folder to private. Without `apply` it only lists them. */
export const setS3FolderPrivate = async (folder: string, apply: boolean) => {
  const Bucket = process.env.AWS_S3_BUCKET_NAME as string
  let found = 0
  let failed = 0
  let token: string | undefined

  do {
    const page = await s3Client.send(
      new ListObjectsV2Command({ Bucket, Prefix: `${folder}/`, ContinuationToken: token })
    )
    for (const { Key } of page.Contents ?? []) {
      found++
      if (!apply) {
        console.log(`would make private: ${Key}`)
        continue
      }
      try {
        await s3Client.send(new PutObjectAclCommand({ Bucket, Key, ACL: 'private' }))
        console.log(`private: ${Key}`)
      } catch (error) {
        failed++
        console.error(`failed: ${Key}: ${(error as Error).message}`)
      }
    }
    token = page.NextContinuationToken
  } while (token)

  return { found, failed }
}
