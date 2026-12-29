import type { UploadedFile } from '../../types'
import { senitizeFileName } from '../sanitize-file-name'
import { verifyFileContent } from '../detect-file-type'
import { s3Client } from '../../configs/aws.config'
import { PutObjectCommand } from '@aws-sdk/client-s3'
import httpStatus from 'http-status'
import { AppError } from '@repo/shared'

export const uploadSingleFileToS3 = async (
  file: Express.Multer.File,
  folder: string,
  options: { isPrivate?: boolean } = {}
): Promise<UploadedFile> => {
  // Outside the try: a bad file is the client's mistake (400), not a failed upload (500)
  const contentType = verifyFileContent(file)

  try {
    const key = senitizeFileName(file, folder)

    const awsUrl = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`

    await s3Client.send(
      new PutObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME as string,
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
        ContentDisposition: 'inline',
        ACL: options.isPrivate ? 'private' : 'public-read',
      })
    )

    return {
      key,
      url: `${awsUrl}/${key}`,
      provider: 'aws',
    }
  } catch (error) {
    console.log(error)
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      `Failed to upload file to S3: ${(error as Error).message}`
    )
  }
}

export const uploadBufferToS3 = async (
  buffer: Buffer,
  folder: string,
  fileName: string,
  contentType: string = 'application/pdf'
): Promise<UploadedFile> => {
  try {
    const key = `${folder}/${Date.now()}-${fileName}`
    const awsUrl = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`

    await s3Client.send(
      new PutObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME as string,
        Key: key,
        Body: buffer,
        ContentType: contentType,
        ContentDisposition: 'inline',
        ACL: 'public-read',
      })
    )

    return {
      key,
      url: `${awsUrl}/${key}`,
      provider: 'aws',
    }
  } catch (error) {
    console.log(error)
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      `Failed to upload buffer to S3: ${(error as Error).message}`
    )
  }
}
