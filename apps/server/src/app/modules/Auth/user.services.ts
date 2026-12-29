import { notificationServices } from '../Notification/notification.services'
import { disconnectUserSockets } from '../Chat/chat.socket'
/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from 'crypto'
import {
  Account,
  accountStatus,
  AuthPermission,
  AuthRoles,
  AuthStatus,
  Booking,
  BOOKING_STATUS,
  Otp,
  otpTypes,
  RefreshToken,
  REVIEW_MODERATION_STATUS,
  User,
  verificationStatus,
  type IUser,
} from '@repo/db'
import type {
  IChangedPasswordType,
  IDeleteAccountType,
  IForgotPasswordType,
  ILoginType,
  IResendSignupType,
  IResetPasswordOtpType,
  ISignUpSchemaType,
  IVerifyResetPasswordOtpType,
  IVerifySignupOtpType,
  TUpdateProfilePayloadType,
  TUpdateUserStatusPayloadType,
} from './user.validations'
import {
  addTime,
  AppError,
  comparePassword,
  createToken,
  generateOtp,
  hashPassword,
  parseDurationToMs,
  verifyToken,
  type IJwtUserPayload,
} from '@repo/shared'
// import { sendEmail } from '@repo/email-sender'
import httpStatus from 'http-status'
import configs from '@app/configs'
import mongoose, { type PipelineStage } from 'mongoose'
import { renderEmail, ResetPasswordOTPEmail, SignupOTPEmail } from '@repo/email-templates'
import { sendEmail } from '@repo/email-sender'
import { deleteSingleFileFromS3, uploadSingleFileToS3, type TMulterFile } from '@repo/media-hub'
import { withSignedDocuments } from '../ArtistProfile/identity-documents'

import { AWS_FOLDER_NAMES } from '@app/libs/files_folder'
import { getNewOtp } from '@app/libs/get-new-otp'
import { logger } from '@app/libs/logger'
import { stripe } from '@app/libs/stripe'

/** A mail failure is logged, never thrown: an unhandled rejection stops the server. */
const sendEmailSafely = (params: Parameters<typeof sendEmail>[0]) =>
  sendEmail(params).catch((error) => logger.error(`Failed to send "${params.subject}" email`, error))

/** Overwrites an unverified signup with what was just submitted. */
const replacePendingSignup = async (
  existingUser: IUser,
  payload: ISignUpSchemaType,
  profileImage?: TMulterFile
) => {
  const { name, password, role } = payload
  const isCustomer = role === 'customer'

  const profileImageUrl = profileImage
    ? (await uploadSingleFileToS3(profileImage, AWS_FOLDER_NAMES.ProfileImage)).url
    : undefined

  await User.updateOne(
    { _id: existingUser._id, status: AuthStatus.PENDING, isOtpVerified: false },
    {
      $set: {
        name,
        passwordHash: await hashPassword(password, configs.passwordSoltRound),
        role: isCustomer ? AuthRoles.CUSTOMER : AuthRoles.ARTIST,
        verificationStatus: isCustomer ? verificationStatus.VERIFIED : verificationStatus.PENDING,
        isProfileCompleted: isCustomer,
        ...(profileImageUrl ? { profileImage: profileImageUrl } : {}),
      },
      ...(profileImageUrl ? {} : { $unset: { profileImage: '' } }),
    }
  )

  if (existingUser.profileImage) {
    deleteSingleFileFromS3(existingUser.profileImage).catch((error) =>
      logger.warn('Failed to delete replaced signup image', error)
    )
  }
}

// 1. Signup
const signUp = async (payload: ISignUpSchemaType, profileImage: TMulterFile) => {
  const { name, email, password, role } = payload

  // 1. Check existing user
  const existingUser = (await User.isUserExistByEmail(email)) as IUser

  if (existingUser) {
    switch (existingUser.status) {
      case AuthStatus.ACTIVE:
        throw new AppError(
          httpStatus.CONFLICT,
          'An account with this email already exists. Please log in.'
        )

      case AuthStatus.PENDING: {
        if (existingUser.isOtpVerified) {
          throw new AppError(
            httpStatus.CONFLICT,
            'An account with this email already exists. Please log in.'
          )
        }

        // Throws during the cooldown, before anything on the account changes
        const otp = await getNewOtp({
          userId: existingUser._id,
          type: otpTypes.SIGNUP,
          checkCooldown: true,
        })

        // Whoever proves the email gets the latest submission, not an older one
        await replacePendingSignup(existingUser, payload, profileImage)

        const htmlTemplate = await renderEmail(
          SignupOTPEmail({
            userFirstName: name,
            companyName: configs.site.name,
            companyLogo: configs.site.logo as string,
            otpCode: otp?.otp as string,
            expiresInMin: configs.otpSettings.expiresIn || 5,
          })
        )

        void sendEmailSafely({
          to: existingUser.email,
          html: htmlTemplate.html,
          subject: 'Your OTP for Account Verification',
          text: htmlTemplate.text,
        })

        //
        return {
          message:
            'A verification code has been sent to your email. Please verify it to complete your signup!',
        }
      }

      case AuthStatus.BLOCKED:
        throw new AppError(
          httpStatus.FORBIDDEN,
          'Your account has been blocked. Please contact support.'
        )

      case AuthStatus.DELETED:
        throw new AppError(
          httpStatus.GONE,
          'This account was deleted. Please contact support to restore it.'
        )

      default:
        throw new AppError(httpStatus.CONFLICT, 'You already have an account.')
    }
  }

  let profileImageUrl: string | undefined = undefined

  if (profileImage) {
    const { url } = await uploadSingleFileToS3(profileImage, AWS_FOLDER_NAMES.ProfileImage)
    profileImageUrl = url
  }

  const mongoSession = await mongoose.startSession()

  try {
    mongoSession.startTransaction()

    // 2. Hash password
    const hashedPassword = await hashPassword(password, configs.passwordSoltRound)

    const isCustomer = role === 'customer'

    // 3. Create user (PENDING)
    const [newUser] = await User.create(
      [
        {
          name,
          email,
          passwordHash: hashedPassword,
          status: AuthStatus.PENDING,
          role: isCustomer ? AuthRoles.CUSTOMER : AuthRoles.ARTIST,
          verificationStatus: isCustomer ? verificationStatus.VERIFIED : verificationStatus.PENDING,
          profileImage: profileImageUrl as string,
          isProfileCompleted: isCustomer,
          isStripeConnected: false,
          isOtpVerified: false,
        },
      ],
      { session: mongoSession }
    )

    if (!newUser?._id) {
      throw new AppError(httpStatus.BAD_REQUEST, 'User creation failed!')
    }

    const otp = await getNewOtp({
      userId: newUser?._id,
      type: otpTypes.SIGNUP,
      session: mongoSession,
      checkCooldown: false,
    })

    // 6. Render Signup Template:
    const htmlTemplate = await renderEmail(
      SignupOTPEmail({
        userFirstName: name,
        companyName: configs.site.name,
        companyLogo: configs.site.logo as string,
        otpCode: otp?.otp as string,
        expiresInMin: configs.otpSettings.expiresIn || 5,
      })
    )

    await mongoSession.commitTransaction()

    // 7. Send OTP with rendered template
    await sendEmailSafely({
      to: newUser.email,
      html: htmlTemplate.html,
      subject: 'Your OTP for Account Verification',
    })

    return {
      _id: newUser?._id,
      name: newUser.name,
      email: newUser.email,
      password: '',
      status: newUser.status,
      role: newUser.role,
      isTwoFactorEnabled: newUser.isTwoFactorEnabled,
      isOtpVerified: newUser.isOtpVerified,
      createdAt: newUser?.createdAt,
      updatedAt: newUser?.updatedAt,
    }
  } catch (error: any) {
    // Once committed the account exists, so there is nothing to roll back or delete
    if (mongoSession.inTransaction()) {
      await mongoSession.abortTransaction()

      if (profileImageUrl) {
        await deleteSingleFileFromS3(profileImageUrl).catch((cleanupError) =>
          logger.warn('Failed to delete signup image', cleanupError)
        )
      }
    }

    throw error
  } finally {
    mongoSession.endSession()
  }
}

// 2. Resend Signup otp:
const resendSignupOTP = async (payload: IResendSignupType) => {
  const { email } = payload

  // 1. Check existing user
  const user = (await User.isUserExistByEmail(email)) as IUser
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, `User Doesn't exits!`)
  }

  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account has been blocked. Please contact support.'
    )
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(
      httpStatus.GONE,
      'This account was deleted. Please contact support to restore it.'
    )
  }

  if (user.isOtpVerified) {
    throw new AppError(httpStatus.CONFLICT, 'Your account already verified!')
  }

  // 2. Generate the otp (with 1-min cooldown & replacement):
  const otp = await getNewOtp({
    userId: user?._id?.toString(),
    type: otpTypes.SIGNUP,
    checkCooldown: true,
  })

  // 3. Signup otp template:
  const htmlTemplate = await renderEmail(
    SignupOTPEmail({
      userFirstName: user.name,
      companyName: configs.site.name,
      companyLogo: configs.site.logo as string,
      otpCode: otp?.otp as string,
      expiresInMin: configs.otpSettings.expiresIn || 5,
    })
  )

  // 4. Send OTP with rendered template
  void sendEmailSafely({
    to: user.email,
    html: htmlTemplate.html,
    subject: 'Your New OTP for Account Verification',
    text: htmlTemplate.text,
  })
}

// 3. verify signup otp:
const verifySignupOTP = async (payload: IVerifySignupOtpType) => {
  const { email, otp } = payload

  //  1. check is email exits with this email:
  const user = await User.isUserExistByEmail(email)
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, `User doesn't exists!`)
  }

  // 2. check the status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account has been blocked. Please contact support.'
    )
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(
      httpStatus.GONE,
      'This account was deleted. Please contact support to restore it.'
    )
  }

  // 3. Is already otp verified :
  if (user.isOtpVerified) {
    throw new AppError(httpStatus.BAD_REQUEST, `You account already verified!`)
  }

  // 4. Find valid otp:
  const validOtp = await Otp.verifyAndConsumeOtp(user?._id?.toString(), otpTypes.SIGNUP, otp)

  if (!validOtp) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid otp!')
  }

  user.isOtpVerified = true
  user.status = AuthStatus.ACTIVE
  await user.save()
}

const hashRefreshToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex')

const buildJwtPayload = (user: IUser): IJwtUserPayload => ({
  _id: user._id?.toString(),
  email: user.email,
  name: user.name,
  profileImage: user.profileImage as string,
  status: user.status,
  role: user.role,
})

const issueAuthTokens = async (
  user: IUser,
  options: {
    rememberMe?: boolean
    deviceType?: string | null
    deviceName?: string | null
  } = {}
) => {
  const rememberMe = Boolean(options.rememberMe)

  // A soft-deleted user who logs in again gets their account restored.
  if (user.status === AuthStatus.DELETED) {
    await User.updateOne(
      { _id: user._id },
      {
        $set: { status: AuthStatus.ACTIVE },
        $unset: { deletedAt: '', deletionReason: '' },
      }
    )
    user.status = AuthStatus.ACTIVE
    user.deletedAt = undefined
    user.deletionReason = undefined
  }

  const basePayload = buildJwtPayload(user)

  const accessToken = createToken(
    basePayload,
    configs.jwt.accessToken.secret,
    configs.jwt.accessToken.expiresIn
  )

  const refreshExpiresIn = rememberMe
    ? configs.jwt.refreshToken.rememberMeExpiresIn
    : configs.jwt.refreshToken.expiresIn
  const refreshTokenMaxAgeMs = parseDurationToMs(refreshExpiresIn)

  // Include a unique jti so concurrent/rapid rotations never produce identical token hashes
  const refreshToken = createToken(
    { ...basePayload, jti: crypto.randomUUID() },
    configs.jwt.refreshToken.secret,
    refreshExpiresIn
  )

  const tokenHash = hashRefreshToken(refreshToken)
  await RefreshToken.create({
    user: user._id,
    tokenHash,
    rememberMe,
    expiresAt: new Date(Date.now() + refreshTokenMaxAgeMs),
    deviceType: options.deviceType ?? null,
    deviceName: options.deviceName ?? null,
  })

  return {
    accessToken,
    refreshToken,
    tokenHash,
    refreshTokenMaxAgeMs,
    rememberMe,
  }
}

// 4. Login (Customer) :
const login = async (payload: ILoginType) => {
  const { email, password, rememberMe } = payload

  // 1. check user
  const user = await User.findOne({ email }).select('+passwordHash')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  if (user.role !== AuthRoles.CUSTOMER) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only client accounts are permitted to log in through this app.'
    )
  }

  // 2. check user status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  // Soft-deleted accounts are restored after successful credential check (see issueAuthTokens)

  // 4. check is otp verified ?
  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.PRECONDITION_REQUIRED, 'Please verify your account via OTP.')
  }

  // 5. compare given password:
  const isPasswordMatched = await comparePassword(password, user.passwordHash)

  if (!isPasswordMatched) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Credential not matched!')
  }

  // 6. Issue access & refresh tokens (DB-backed)
  const { accessToken, refreshToken, refreshTokenMaxAgeMs } = await issueAuthTokens(user, {
    rememberMe,
    deviceType: payload.deviceType ?? null,
    deviceName: payload.deviceName ?? null,
  })

  if (payload.fcmToken) {
    await notificationServices.registerFcmToken(user._id, {
      fcmToken: payload.fcmToken,
      deviceType: payload.deviceType as any,
      deviceName: payload.deviceName ?? null,
    })
  }

  return {
    refreshToken,
    accessToken,
    rememberMe: Boolean(rememberMe),
    refreshTokenMaxAgeMs,
    isOtpVerified: user.isOtpVerified,
    isProfileCompleted: user.isProfileCompleted,
    isDocumentVerified: user.verificationStatus === verificationStatus.VERIFIED,
    isDocumentVerificationCompleted: user.verificationStatus === verificationStatus.VERIFIED,
    verificationStatus: user.verificationStatus,
    isStripeConnected: Boolean(user.isStripeConnected),
    isStripeConnectCompleted: Boolean(user.isStripeConnected),
    role: user.role,
    email: user.email,
    isTwoFactorEnabled: user.isTwoFactorEnabled,
  }
}

// 4.1. Login (Artist) :
const artistLogin = async (payload: ILoginType) => {
  const { email, password, rememberMe } = payload

  // 1. check user
  const user = await User.findOne({ email }).select('+passwordHash')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  if (user.role !== AuthRoles.ARTIST) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only professional accounts are permitted to log in through this app.'
    )
  }

  // 2. check user status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  // Soft-deleted accounts are restored after successful credential check (see issueAuthTokens)

  // 3. check is otp verified ?
  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.PRECONDITION_REQUIRED, 'Please verify your account via OTP.')
  }

  // 5. compare given password:
  const isPasswordMatched = await comparePassword(password, user.passwordHash)

  if (!isPasswordMatched) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Credential not matched!')
  }

  // 6. Issue access & refresh tokens (DB-backed)
  const { accessToken, refreshToken, refreshTokenMaxAgeMs } = await issueAuthTokens(user, {
    rememberMe,
    deviceType: payload.deviceType ?? null,
    deviceName: payload.deviceName ?? null,
  })

  // ?? Write messages here:
  const message = user?.isProfileCompleted
    ? 'You are logged in successfully.'
    : 'You are logged in successfully. Please complete your profile.'

  if (payload.fcmToken) {
    await notificationServices.registerFcmToken(user._id, {
      fcmToken: payload.fcmToken,
      deviceType: payload.deviceType as any,
      deviceName: payload.deviceName ?? null,
    })
  }

  const isDocumentVerified = user.verificationStatus === verificationStatus.VERIFIED
  let isStripeConnected = Boolean(user.isStripeConnected)
  if (!isStripeConnected) {
    const account = await Account.findOne({ user: user._id })
    if (
      account &&
      (account.status === accountStatus.ACTIVE ||
        (account.detailsSubmitted && account.chargesEnabled && account.payoutsEnabled))
    ) {
      isStripeConnected = true
      user.isStripeConnected = true
      await user.save().catch(() => {})
    }
  }

  return {
    message,
    refreshToken,
    accessToken,
    rememberMe: Boolean(rememberMe),
    refreshTokenMaxAgeMs,
    isProfileCompleted: user.isProfileCompleted,
    isDocumentVerified,
    isDocumentVerificationCompleted: isDocumentVerified,
    isDocumentRequired:
      user.verificationStatus === verificationStatus.PENDING ||
      user.verificationStatus === verificationStatus.REJECTED,
    verificationStatus: user.verificationStatus,
    isStripeConnected,
    isStripeConnectCompleted: isStripeConnected,
    isOtpVerified: user.isOtpVerified,
    role: user.role,
    email: user.email,
    isTwoFactorEnabled: user.isTwoFactorEnabled,
  }
}

// 4.2. Login (Admin) :
const adminLogin = async (payload: ILoginType) => {
  const { email, password, rememberMe } = payload

  // 1. check user
  const user = await User.findOne({ email }).select('+passwordHash')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  if (user.role === AuthRoles.CUSTOMER || user.role === AuthRoles.ARTIST) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not authorized to log in through this portal.'
    )
  }

  // 2. check user status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(httpStatus.GONE, 'Your account is deleted!')
  }

  // 4. check is otp verified ?
  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.PRECONDITION_REQUIRED, 'Please verify your account via OTP.')
  }

  // 5. compare given password:
  const isPasswordMatched = await comparePassword(password, user.passwordHash)

  if (!isPasswordMatched) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Credential not matched!')
  }

  // 6. Issue access & refresh tokens (DB-backed)
  const { accessToken, refreshToken, refreshTokenMaxAgeMs } = await issueAuthTokens(user, {
    rememberMe,
    deviceType: payload.deviceType ?? null,
    deviceName: payload.deviceName ?? null,
  })

  if (payload.fcmToken) {
    await notificationServices.registerFcmToken(user._id, {
      fcmToken: payload.fcmToken,
      deviceType: payload.deviceType as any,
      deviceName: payload.deviceName ?? null,
    })
  }

  return {
    refreshToken,
    accessToken,
    rememberMe: Boolean(rememberMe),
    refreshTokenMaxAgeMs,
    role: user.role,
    email: user.email,
    isTwoFactorEnabled: user.isTwoFactorEnabled,
  }
}

// 5. Forgot password
const forgotPassword = async (payload: IForgotPasswordType) => {
  const { email } = payload
  // 1. check user
  const user = await User.findOne({ email })
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  // 2. check user status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(httpStatus.GONE, 'Your account is deleted!')
  }

  // 3. check is otp verified ?
  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.PRECONDITION_REQUIRED, 'Your account is not verified!')
  }

  // 4. Generate new otp (with 1-min cooldown & replacement):
  const otp = await getNewOtp({
    userId: user._id,
    type: otpTypes.RESET,
    checkCooldown: true,
  })

  // 5. Render Reset password otp template:
  const htmlTemplate = await renderEmail(
    ResetPasswordOTPEmail({
      userFirstName: user.name,
      userEmail: user?.email,
      companyName: configs.site.name,
      companyLogo: configs.site.logo as string,
      otpCode: otp?.otp as string,
      expirationMinutes: configs.otpSettings.expiresIn || 5,
    })
  )

  // 6. Send OTP with rendered template
  void sendEmailSafely({
    to: user.email,
    html: htmlTemplate.html,
    subject: 'OTP for reset password!',
    text: htmlTemplate.text,
  })
}

// 6. Verify Reset password otp:
const verifyResetPasswordOtp = async (payload: IVerifyResetPasswordOtpType) => {
  const { email, otp } = payload

  // 1. check user
  const user = await User.findOne({ email })
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  // 2. check user status:
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(httpStatus.GONE, 'Your account is deleted!')
  }

  // 3. check is otp verified ?
  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Your account is not verified!')
  }

  // 4. Find valid otp:
  const validOtp = await Otp.verifyAndConsumeOtp(user?._id?.toString(), otpTypes.RESET, otp)

  if (!validOtp) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid otp!')
  }

  // 5. Reset token payload:
  const resetTokenPayload = {
    _id: user?._id?.toString(),
    email: user.email,
    name: user.name,
    profileImage: user.profileImage as string,
    status: user.status,
    role: user.role,
  }

  // 5. Reset password token:
  const resetToken = createToken(
    resetTokenPayload,
    configs.jwt.resetToken.secret,
    configs.jwt.resetToken.expiresIn
  )

  return {
    resetToken,
  }
}

// 7. Resend Signup otp:
const resendOTP = async (payload: IResendSignupType) => {
  const { email } = payload

  // 1. Check existing user
  const user = (await User.isUserExistByEmail(email)) as IUser
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, `User Doesn't exits!`)
  }

  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account has been blocked. Please contact support.'
    )
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(
      httpStatus.GONE,
      'This account was deleted. Please contact support to restore it.'
    )
  }

  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.CONFLICT, 'Your account is not verified yet!')
  }

  // 2. Generate new otp (with 1-min cooldown & replacement):
  const newOtp = await getNewOtp({
    userId: user?._id?.toString(),
    type: otpTypes.RESET,
    checkCooldown: true,
  })

  // 3. Render Reset password Template:
  const htmlTemplate = await renderEmail(
    ResetPasswordOTPEmail({
      userFirstName: user.name,
      userEmail: user?.email,
      companyName: configs.site.name,
      companyLogo: configs.site.logo as string,
      otpCode: newOtp?.otp as string,
      expirationMinutes: configs.otpSettings.expiresIn || 5,
    })
  )

  // 4. Send OTP with rendered template
  void sendEmailSafely({
    to: user.email,
    html: htmlTemplate.html,
    subject: 'OTP for reset password!',
    text: htmlTemplate.text,
  })

  return {
    generated: true,
  }
}

// 8. Reset password :
const resetPassword = async (resetToken: string, payload: IResetPasswordOtpType) => {
  const { newPassword } = payload

  // 1. Decode the reset token:
  const decoded = verifyToken(resetToken, configs.jwt.resetToken.secret)
  if (!decoded.email) {
    throw new AppError(httpStatus.FORBIDDEN, 'Invalid Token!')
  }

  // 2. Find user with this email:
  const user = await User.findOne({ email: decoded.email }).select('+password')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exits!")
  }

  // 3. Check user status :
  if (user.status === AuthStatus.BLOCKED) {
    throw new AppError(httpStatus.FORBIDDEN, 'You account is blocked. Please contact support!')
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(httpStatus.GONE, 'Your account is deleted!')
  }

  // 4. Compare if JWT was issued before password change:
  if (
    await User.isJwtIssuedBeforePasswordChanged(
      user.passwordChangedAt as Date,
      decoded.iat as number
    )
  ) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Your session has expired.')
  }

  // 4. Hash password:
  const hashedPassword = await hashPassword(newPassword, configs.passwordSoltRound)

  // 5. Update user password:
  await User.findOneAndUpdate(
    {
      _id: user?._id,
    },
    {
      $set: {
        passwordHash: hashedPassword,
        passwordChangedAt: new Date(),
      },
    }
  )

  // Revoke all active refresh tokens on password reset
  await RefreshToken.updateMany({ user: user._id, revokedAt: null }, { revokedAt: new Date() })
  disconnectUserSockets(user._id)

  return
}

// 9. Changed password:
const changedPassword = async (userInfo: IUser, payload: IChangedPasswordType) => {
  const { newPassword, oldPassword } = payload

  // 1. Check is user exists with this id?:
  const user = await User.findById(userInfo._id).select('+passwordHash')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  // 2. Compare old password to password hash:
  const isPasswordMatched = await comparePassword(oldPassword, user.passwordHash)
  if (!isPasswordMatched) {
    throw new AppError(httpStatus.CONFLICT, 'Password not matched!')
  }

  // 3. Hash new password:
  const hashedPassword = await hashPassword(newPassword, configs.passwordSoltRound)

  // 4. Update password now:
  await User.findOneAndUpdate(
    {
      _id: user._id,
    },
    {
      passwordHash: hashedPassword,
      passwordChangedAt: new Date(),
    },
    {
      new: true,
      runValidators: true,
    }
  )

  // Revoke all active refresh tokens on password change
  await RefreshToken.updateMany({ user: user._id, revokedAt: null }, { revokedAt: new Date() })
  disconnectUserSockets(user._id)
}

// 10. Get me :
const getMe = async (user: IUser) => {
  const pipeline: PipelineStage[] = [
    {
      $match: {
        _id: user?._id,
      },
    },
  ]

  if (user.role === AuthRoles.ARTIST) {
    pipeline.push(
      {
        $lookup: {
          from: 'artistprofiles',
          localField: '_id',
          foreignField: 'user',
          as: 'artistProfile',
          pipeline: [
            {
              $project: {
                artistProfileId: '$_id',
                businessName: '$businessName',
                abn: '$abn',
                businessAddress: { $ifNull: ['$businessAddress', null] },
                yearOfExperience: { $ifNull: ['$yearOfExperience', null] },
                professionalTitle: {
                  $ifNull: ['$professionalTitle', 'Professional Beauty Specialist'],
                },
                professionalBio: { $ifNull: ['$professionalBio', null] },
                drivingLicenseFrontSide: { $ifNull: ['$drivingLicenseFrontSide', null] },
                drivingLicenseBackSide: { $ifNull: ['$drivingLicenseBackSide', null] },
                selfie: { $ifNull: ['$selfie', null] },
                location: {
                  $ifNull: ['$location', null],
                },
                city: { $ifNull: ['$city', null] },
                state: { $ifNull: ['$state', null] },
                postalCode: { $ifNull: ['$postalCode', null] },
                website: { $ifNull: ['$website', null] },
                instagram: { $ifNull: ['$instagram', null] },
                facebook: { $ifNull: ['$facebook', null] },
                portfolioImages: { $ifNull: ['$portfolioImages', []] },
                language: { $ifNull: ['$language', null] },
                travelRadius: { $ifNull: ['$travelRadius', null] },
                createdAt: '$createdAt',
                updatedAt: '$updatedAt',
              },
            },
          ],
        },
      },

      {
        $unwind: {
          path: '$artistProfile',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: 'reviews',
          let: { artistId: '$_id' },
          as: 'reviewStats',
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$artist', '$$artistId'] },
                isActive: true,
                moderationStatus: REVIEW_MODERATION_STATUS.APPROVED,
              },
            },
            {
              $group: {
                _id: null,
                avgRating: { $avg: '$rating' },
                reviewsCount: { $sum: 1 },
              },
            },
          ],
        },
      },
      {
        $unwind: {
          path: '$reviewStats',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $project: {
          _id: '$_id',
          name: '$name',
          email: '$email',
          phone: { $ifNull: ['$phone', null] },
          status: '$status',
          verificationStatus: '$verificationStatus',
          isDocumentVerified: { $eq: ['$verificationStatus', verificationStatus.VERIFIED] },
          isDocumentVerificationCompleted: { $eq: ['$verificationStatus', verificationStatus.VERIFIED] },
          role: '$role',
          profileImage: { $ifNull: ['$profileImage', null] },
          isProfileCompleted: { $ifNull: ['$isProfileCompleted', null] },
          isStripeConnected: { $ifNull: ['$isStripeConnected', false] },
          isStripeConnectCompleted: { $ifNull: ['$isStripeConnected', false] },
          rating: { $round: [{ $ifNull: ['$reviewStats.avgRating', 0] }, 1] },
          reviewsCount: { $ifNull: ['$reviewStats.reviewsCount', 0] },
          artistProfile: '$artistProfile',
          createdAt: '$createdAt',
          updatedAt: '$updatedAt',
        },
      }
    )
  }

  if (user.role === AuthRoles.CUSTOMER) {
    pipeline.push(
      {
        $lookup: {
          from: 'beautypreferences',
          as: 'customerPreferences',
          pipeline: [
            {
              $match: {
                customer: user?._id,
              },
            },
            {
              $lookup: {
                from: 'categories',
                localField: 'category',
                foreignField: '_id',
                as: 'categoryDetails',
                pipeline: [
                  {
                    $project: {
                      _id: 0,
                      categoryId: '$_id',
                      categoryName: '$name',
                      isCategoryActive: '$isActive',
                    },
                  },
                ],
              },
            },
            {
              $unwind: {
                path: '$categoryDetails',
                preserveNullAndEmptyArrays: true,
              },
            },
            {
              $project: {
                _id: 0,
                preferenceId: '$_id',
                categoryId: '$categoryDetails.categoryId',
                categoryName: '$categoryDetails.categoryName',
                isCategoryActive: '$categoryDetails.isCategoryActive',
              },
            },
          ],
        },
      },

      {
        $project: {
          _id: '$_id',
          name: '$name',
          email: '$email',
          phone: { $ifNull: ['$phone', null] },
          status: '$status',
          verificationStatus: '$verificationStatus',
          isDocumentVerified: { $eq: ['$verificationStatus', verificationStatus.VERIFIED] },
          isDocumentVerificationCompleted: { $eq: ['$verificationStatus', verificationStatus.VERIFIED] },
          customerPreferences: '$customerPreferences',
          role: '$role',
          profileImage: { $ifNull: ['$profileImage', null] },
          isProfileCompleted: { $ifNull: ['$isProfileCompleted', null] },
          isStripeConnected: { $ifNull: ['$isStripeConnected', false] },
          isStripeConnectCompleted: { $ifNull: ['$isStripeConnected', false] },
          artistProfile: '$artistProfile',
          createdAt: '$createdAt',
          updatedAt: '$updatedAt',
        },
      }
    )
  }

  // Admin roles have no projection above, so secrets have to be removed explicitly
  if (user.role !== AuthRoles.ARTIST && user.role !== AuthRoles.CUSTOMER) {
    pipeline.push({ $project: { passwordHash: 0, twoFactorSecret: 0, twoFactorBackupCodes: 0 } })
  }

  const profile = await User.aggregate(pipeline)

  if (!profile?.[0]) {
    throw new AppError(httpStatus.NOT_FOUND, 'Profile not found!')
  }

  const result = profile[0]

  if (user.role === AuthRoles.ARTIST) {
    let availableBalance = 0
    let pendingBalance = 0

    const artistAccount = await Account.findOne({ user: user._id })
    if (artistAccount?.account) {
      try {
        const stripeBalance = await stripe.balance.retrieve(
          {},
          { stripeAccount: artistAccount.account }
        )
        const audAvailable = stripeBalance.available?.find(
          (b) => b.currency.toLowerCase() === 'aud'
        )
        const audPending = stripeBalance.pending?.find(
          (b) => b.currency.toLowerCase() === 'aud'
        )

        const availCents = audAvailable ? audAvailable.amount : stripeBalance.available?.[0]?.amount || 0
        const pendCents = audPending ? audPending.amount : stripeBalance.pending?.[0]?.amount || 0

        availableBalance = Math.round(((availCents / 100) + Number.EPSILON) * 100) / 100
        pendingBalance = Math.round(((pendCents / 100) + Number.EPSILON) * 100) / 100
      } catch (stripeErr: any) {
        logger.warn(`[Stripe Balance Retrieve Error] user ${user._id}: ${stripeErr?.message}`)
        availableBalance = 0
        pendingBalance = 0
      }
    }

    result.availableBalance = availableBalance
    result.pendingBalance = pendingBalance
    if (result.artistProfile) {
      result.artistProfile.availableBalance = availableBalance
      result.artistProfile.pendingBalance = pendingBalance
      result.artistProfile = await withSignedDocuments(result.artistProfile)
    }
  }

  return result
}

// 11. Update Profile:
const updateProfile = async (
  user: IUser,
  payload: TUpdateProfilePayloadType,
  profileImageFile: TMulterFile
) => {
  const { name, phone } = payload

  const oldImageUrl = user?.profileImage
  let newImageUrl = undefined
  // if the profile file provided:

  if (profileImageFile) {
    const { url } = await uploadSingleFileToS3(profileImageFile, AWS_FOLDER_NAMES.ProfileImage)

    user.profileImage = url
    newImageUrl = url
  }

  if (name !== undefined) user.name = name
  if (phone !== undefined) user.phone = phone

  try {
    await user.save({
      validateBeforeSave: true,
    })
  } catch (error) {
    logger.info('Update profile error', error)
    await deleteSingleFileFromS3(newImageUrl as string)
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Failed to update profile')
  }

  if (oldImageUrl && newImageUrl) {
    await deleteSingleFileFromS3(oldImageUrl!)
  }

  return {
    name: user.name,
    email: user.email,
    phone: user.phone || null,
    profileImageFile: user.profileImage || null,
    createdAt: user.createdAt,
    updated: user.updatedAt,
  }
}

// 12. Update Profile:
const changeProfilePicture = async (user: IUser, profileImageFile: TMulterFile) => {
  const oldImageUrl = user?.profileImage
  let newImageUrl = undefined
  // if the profile file provided:

  if (profileImageFile) {
    const { url } = await uploadSingleFileToS3(profileImageFile, AWS_FOLDER_NAMES.ProfileImage)

    user.profileImage = url
    newImageUrl = url
  }

  try {
    await user.save({
      validateBeforeSave: true,
    })
  } catch (error) {
    await deleteSingleFileFromS3(newImageUrl as string)
    throw error
  }

  if (oldImageUrl && newImageUrl) {
    await deleteSingleFileFromS3(oldImageUrl!)
  }

  return {
    name: user.name,
    email: user.email,
    phone: user.phone || null,
    profileImageFile: user.profileImage || null,
    createdAt: user.createdAt,
    updated: user.updatedAt,
  }
}

// 12. Change account status:
const updateUserStatusIntoDB = async (
  user: IUser,
  targetUserId: string,
  payload: TUpdateUserStatusPayloadType
) => {
  const { status, reason } = payload

  // ? Check is targeted user exists :
  const targetUser = await User.findOne({
    _id: targetUserId,
  })

  if (!targetUser) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists.")
  }

  if (targetUser?._id?.toString() === user?._id?.toString()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'You cannot change your own status.')
  }

  if (!targetUser.isOtpVerified) {
    throw new AppError(httpStatus.NOT_FOUND, 'User account is not verified yet.')
  }

  // Now Check the permission :
  const actorUserPermission = AuthPermission[user?.role] as number
  const targetUserPermission = AuthPermission[targetUser?.role] as number

  if (actorUserPermission <= targetUserPermission) {
    throw new AppError(httpStatus.FORBIDDEN, "You don't have enough permission to change status!")
  }

  if (actorUserPermission === undefined || targetUserPermission === undefined) {
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Invalid role permission configuration.')
  }

  if (targetUser.status === status) {
    throw new AppError(httpStatus.BAD_REQUEST, `The user's status is already set to ${status}.`)
  }

  targetUser.status = status

  if (targetUser.status === AuthStatus.BLOCKED) {
    if (!reason) {
      throw new AppError(httpStatus.BAD_REQUEST, 'A reason is required when blocking a user.')
    }
    targetUser.blockedReason = reason as string
    targetUser.blockedAt = new Date()
  } else {
    targetUser.blockedReason = undefined
    targetUser.blockedAt = undefined
  }

  await targetUser.save({
    validateBeforeSave: true,
  })

  if (status === AuthStatus.BLOCKED || status === AuthStatus.DELETED) {
    disconnectUserSockets(targetUser._id)
  }

  return null
}

// 13. Refresh token (with DB verification & rotation):
const refreshToken = async (token: string) => {
  if (!token) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Token is required!')
  }

  // Validates signature and expiration
  const decodedData = verifyToken(token, configs.jwt.refreshToken.secret!) as IJwtUserPayload

  if (!decodedData._id || !decodedData.iat) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid refresh token.')
  }

  const tokenHash = hashRefreshToken(token)
  const storedToken = await RefreshToken.findOne({ tokenHash })

  if (!storedToken) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Refresh token not recognized or expired.')
  }

  // Reuse detection: if an already-revoked token is presented, revoke all sessions for this user
  if (storedToken.revokedAt) {
    await RefreshToken.updateMany(
      { user: storedToken.user, revokedAt: null },
      { revokedAt: new Date() }
    )
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'Refresh token has already been used or revoked. Please log in again.'
    )
  }

  if (storedToken.expiresAt <= new Date()) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Refresh token has expired. Please log in again.')
  }

  const user = await User.findById(decodedData._id)

  if (!user) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'The account associated with this token no longer exists.'
    )
  }

  if (!user.isOtpVerified) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Your account has not been verified.')
  }

  // Suspended users stay signed in so they can settle the penalty (auth() limits their routes)
  if (user.status !== AuthStatus.ACTIVE && user.status !== AuthStatus.SUSPENDED) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      `Your account is currently ${user.status.toLowerCase()}.`
    )
  }

  if (user.passwordChangedAt) {
    const isTokenStale = await User.isJwtIssuedBeforePasswordChanged(
      user.passwordChangedAt,
      decodedData.iat
    )

    if (isTokenStale) {
      await RefreshToken.updateMany({ user: user._id, revokedAt: null }, { revokedAt: new Date() })
      throw new AppError(httpStatus.UNAUTHORIZED, 'Your session has expired. Please log in again.')
    }
  }

  // Rotate: issue a fresh access + refresh token pair preserving rememberMe tier
  const rotated = await issueAuthTokens(user, {
    rememberMe: storedToken.rememberMe,
    deviceType: storedToken.deviceType ?? null,
    deviceName: storedToken.deviceName ?? null,
  })

  await RefreshToken.updateOne(
    { _id: storedToken._id },
    {
      $set: {
        revokedAt: new Date(),
        replacedByTokenHash: rotated.tokenHash,
      },
    }
  )

  return {
    accessToken: rotated.accessToken,
    refreshToken: rotated.refreshToken,
    rememberMe: rotated.rememberMe,
    refreshTokenMaxAgeMs: rotated.refreshTokenMaxAgeMs,
  }
}

// Logout :
const logout = async (userId?: string, fcmToken?: string, token?: string) => {
  if (fcmToken) {
    await notificationServices.removeFcmToken(userId || '', fcmToken)
  }

  if (token) {
    await RefreshToken.updateOne(
      { tokenHash: hashRefreshToken(token), revokedAt: null },
      { $set: { revokedAt: new Date() } }
    )
  } else if (userId) {
    await RefreshToken.updateMany(
      { user: userId, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    )
  }

  return { success: true }
}

// 15. Delete account (soft delete, self only):
const ACTIVE_BOOKING_STATUSES = [
  BOOKING_STATUS.REQUESTED,
  BOOKING_STATUS.ACCEPTED,
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.IN_PROGRESS,
  BOOKING_STATUS.RESCHEDULED,
  BOOKING_STATUS.NO_SHOW_PENDING,
]

const deleteAccount = async (userInfo: IUser, payload: IDeleteAccountType) => {
  const { password, reason } = payload

  const user = await User.findById(userInfo._id).select('+passwordHash')
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists!")
  }

  if (user.role !== AuthRoles.CUSTOMER && user.role !== AuthRoles.ARTIST) {
    throw new AppError(httpStatus.FORBIDDEN, 'This account type cannot be deleted from here.')
  }

  if (user.status === AuthStatus.DELETED) {
    throw new AppError(httpStatus.GONE, 'Your account is already deleted!')
  }

  const isPasswordMatched = await comparePassword(password, user.passwordHash)
  if (!isPasswordMatched) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Password not matched!')
  }

  // Block deletion while the user is part of a live booking.
  const hasActiveBooking = await Booking.exists({
    $or: [{ customer: user._id }, { artist: user._id }],
    status: { $in: ACTIVE_BOOKING_STATUSES },
  })
  if (hasActiveBooking) {
    throw new AppError(
      httpStatus.CONFLICT,
      'You have active bookings. Please complete or cancel them before deleting your account.'
    )
  }

  // Signing releases the artist's payout, so an unsigned completed service is still open
  const hasUnsignedBooking = await Booking.exists({
    $or: [{ customer: user._id }, { artist: user._id }],
    status: BOOKING_STATUS.COMPLETED,
    // Only recent ones: a client who never signs must not block deletion for good
    'completionDetails.completedAt': { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
    'completionDetails.signedAt': null,
    'completionDetails.payoutTransferredAt': null,
  })
  if (hasUnsignedBooking) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A completed booking is still waiting for the client signature. It must be signed before this account can be deleted.'
    )
  }

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        status: AuthStatus.DELETED,
        deletedAt: new Date(),
        deletionReason: reason || 'Deleted by user',
      },
    }
  )

  // Kill all sessions and stop push notifications.
  await RefreshToken.updateMany({ user: user._id, revokedAt: null }, { revokedAt: new Date() })
  await notificationServices.removeFcmToken(user._id as any)
  disconnectUserSockets(user._id)

  return { success: true }
}

export const AuthServices = {
  deleteAccount,
  logout,
  signUp,
  resendSignupOTP,
  verifySignupOTP,
  login,
  artistLogin,
  adminLogin,
  forgotPassword,
  verifyResetPasswordOtp,
  resendOTP,
  resetPassword,
  changedPassword,
  getMe,
  updateProfile,
  changeProfilePicture,
  updateUserStatusIntoDB,
  refreshToken,
}
