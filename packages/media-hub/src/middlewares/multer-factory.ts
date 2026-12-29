import multer from 'multer'
import type { Request, RequestHandler } from 'express'
import { AppError } from '@repo/shared'
import httpStatus from 'http-status'
import type { FileValidationConfig } from '../types'
import { multerFileFilter, verifyFileContent } from '../utils'

const uploadedFiles = (req: Request): Express.Multer.File[] => {
  if (req.file) return [req.file]
  if (Array.isArray(req.files)) return req.files
  return Object.values(req.files ?? {}).flat()
}

/**
 * Runs multer, then checks every file's bytes before the request goes any further, so a bad file
 * stops the request before anything is uploaded or saved. Every refusal is a 400.
 */
const withContentCheck =
  (upload: RequestHandler): RequestHandler =>
  (req, res, next) => {
    upload(req, res, (error?: unknown) => {
      if (error) {
        return next(
          error instanceof AppError
            ? error
            : new AppError(httpStatus.BAD_REQUEST, (error as Error).message)
        )
      }

      try {
        for (const file of uploadedFiles(req)) file.mimetype = verifyFileContent(file)
      } catch (err) {
        return next(err)
      }
      next()
    })
  }

interface UploadHandlers {
  single: (name: string) => RequestHandler
  array: (name: string, maxCount?: number) => RequestHandler
  fields: (fields: multer.Field[]) => RequestHandler
}

export const multerFactory = (config: FileValidationConfig): UploadHandlers => {
  const { maxSizeInMB = 10 } = config

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxSizeInMB * 1024 * 1024, // bytes
    },
    fileFilter: multerFileFilter(config),
  })

  return {
    single: (name: string) => withContentCheck(upload.single(name)),
    array: (name: string, maxCount?: number) => withContentCheck(upload.array(name, maxCount)),
    fields: (fields: multer.Field[]) => withContentCheck(upload.fields(fields)),
  }
}
