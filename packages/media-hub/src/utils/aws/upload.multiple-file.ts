import { uploadSingleFileToS3 } from './upload-single-file'
import { verifyFileContent } from '../detect-file-type'

export const uploadMultipleFileToS3 = async (files: Express.Multer.File[], folder: string) => {
  // All checked before any is stored, so one bad file leaves nothing behind
  files.forEach(verifyFileContent)
  return Promise.all(files.map((file) => uploadSingleFileToS3(file, folder)))
}
