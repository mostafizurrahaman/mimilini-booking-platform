export const senitizeFileName = (file: Express.Multer.File, folder: string) => {
  // '#', '?', '%' and the like would change what the stored URL points to
  const sanitized = file.originalname.replace(/\s+/g, '_').replace(/[^\p{L}\p{M}\p{N}._()-]/gu, '-')
  const key = `${folder}/${Date.now()}-${sanitized}`
  return key
}
