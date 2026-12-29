/**
 * Sets the driving licence and selfie objects already in S3 to private. New uploads are private.
 * Run from apps/server.
 * Dry run (lists only):  pnpm exec tsx src/scripts/make-identity-documents-private.ts
 * Change the objects:    pnpm exec tsx src/scripts/make-identity-documents-private.ts --apply
 * Deploy the signed-link code first: until then the stored links stop opening.
 */
import '../app/configs' // reads .env; must load before the S3 client is created
import { setS3FolderPrivate } from 'packages/media-hub/src'
import { AWS_FOLDER_NAMES } from '../app/libs/files_folder'

const main = async () => {
  const apply = process.argv.includes('--apply')
  const bucket = process.env.AWS_S3_BUCKET_NAME
  if (!bucket) throw new Error('AWS_S3_BUCKET_NAME is not set')

  for (const folder of [AWS_FOLDER_NAMES.Licenses, AWS_FOLDER_NAMES.Selfies]) {
    const { found, failed } = await setS3FolderPrivate(folder, apply)
    console.log(
      apply
        ? `${folder}: ${found - failed} of ${found} objects set to private in ${bucket}`
        : `${folder}: ${found} objects in ${bucket}. Nothing changed: run again with --apply.`
    )
    if (failed) process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error?.message || error)
  process.exit(1)
})
