import { Types, type ClientSession } from 'mongoose'
import {
  Otp,
  OTP_ATTEMPT_WINDOW_MS,
  OTP_MAX_ATTEMPTS,
  type IOtpDocument,
  type IOtpType,
} from '@repo/db'
import { addTime, AppError, generateOtp } from '@repo/shared'
import httpStatus from 'http-status'
import configs from '@app/configs'

interface IGetOrCreateOtpOptions {
  userId: Types.ObjectId | string
  type: IOtpType
  session?: ClientSession
  checkCooldown?: boolean
  cooldownSeconds?: number
}

export const getNewOtp = async ({
  userId,
  type,
  session,
  checkCooldown = false,
  cooldownSeconds = configs.otpSettings.cooldownSeconds || 60,
}: IGetOrCreateOtpOptions): Promise<IOtpDocument> => {
  const normalizedUserId = userId.toString()

  const existingOtp = await Otp.findOne({
    user: normalizedUserId,
    type,
  })

  const now = Date.now()
  const lastSentAt = existingOtp
    ? new Date(existingOtp.updatedAt || existingOtp.createdAt).getTime()
    : 0

  // A new code does not give new guesses until the window has passed
  const keepsAttempts = Boolean(existingOtp) && now - lastSentAt < OTP_ATTEMPT_WINDOW_MS

  if (keepsAttempts && (existingOtp!.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
    throw new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      'Too many wrong codes. Please wait 15 minutes before requesting another one.'
    )
  }

  if (checkCooldown) {
    if (existingOtp) {
      const cooldownMs = cooldownSeconds * 1000
      const elapsed = now - lastSentAt

      if (elapsed < cooldownMs) {
        const remainingSeconds = Math.ceil((cooldownMs - elapsed) / 1000)
        throw new AppError(
          httpStatus.TOO_MANY_REQUESTS,
          `An OTP was already sent. Please wait ${remainingSeconds} seconds before requesting another one.`
        )
      }
    }
  }

  const otp = generateOtp({
    length: configs.otpSettings.digits,
  })

  const expiresInMinutes = configs.otpSettings.expiresIn || 5
  const expiresAt = addTime(expiresInMinutes, 'minutes', true)

  /*
   * Replace the previous OTP for this user and type,
   * or create one when it does not exist.
   */
  const savedOtp = await Otp.findOneAndUpdate(
    {
      user: normalizedUserId,
      type,
    },
    {
      $set: {
        user: normalizedUserId,
        type,
        otp,
        expiresAt,
        ...(keepsAttempts ? {} : { attempts: 0 }),
        updatedAt: new Date(),
      },
    },
    {
      new: true,
      upsert: true,
      setDefaultsOnInsert: true,
      ...(session && { session }),
    }
  )

  if (!savedOtp) {
    throw new Error('Failed to generate OTP')
  }

  return savedOtp
}
