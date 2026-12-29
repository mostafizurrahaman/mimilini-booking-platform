import {
  ArtistProfile,
  FavoriteArtist,
  ArtistServices,
  artistProfileSearchableFields,
  AuthStatus,
  Review,
  User,
  Availability,
  ArtistBlockedDate,
  Booking,
  BOOKING_STATUS,
  verificationStatus,
  NOTIFICATION_TYPE,
  type IUser,
  type IArtistCertification,
} from '@repo/db'
import httpStatus from 'http-status'
import { AppError, getUserFromRequest } from '@repo/shared'
import { logger } from '@app/libs/logger'
import type { PipelineStage } from 'mongoose'
import moment from 'moment-timezone'
import { HOLDS_SLOT_FILTER } from '@repo/db'
import { getArtistTimezone } from '@app/libs/timezone'
import { toArtistClock } from '@app/libs/booking-overlap'
import { availabilityServices } from '../Availability/availability.services'
import { calculateDistanceKm } from '../Booking/booking.utils'
import { notificationServices } from '../Notification/notification.services'

import type {
  TCreateArtistProfilePayloadType,
  TUpdateArtistProfilePayloadType,
  TGetAllArtistProfileQueryParamsType,
} from './artist-profile.validations'
import {
  deleteMultipleFilesFromS3,
  deleteSingleFileFromS3,
  uploadMultipleFileToS3,
  uploadSingleFileToS3,
  type TMulterFile,
  type TMulterFileList,
} from 'packages/media-hub/src'
import { AWS_FOLDER_NAMES } from '@app/libs/files_folder'
import mongoose from 'mongoose'
import { isValidCoordinates } from '@app/libs'
import { escapeRegex } from '@app/libs/escape-regex'
import { withSignedDocuments } from './identity-documents'

// The only fields the public artist list may return. ID documents, ABN, coordinates,
// penalty counters and the rest of the user record must never be added here.
const PUBLIC_ARTIST_LIST_FIELDS = Object.fromEntries(
  [
    '_id',
    'user',
    'businessName',
    'professionalTitle',
    'professionalBio',
    'yearOfExperience',
    'isGstRegistered',
    'businessAddress',
    'city',
    'state',
    'postalCode',
    'travelRadius',
    'language',
    'website',
    'instagram',
    'facebook',
    'portfolioImages',
    'certifications',
    'isQuickBookingEnabled',
    'createdAt',
    'updatedAt',
    'userDetails._id',
    'userDetails.name',
    'userDetails.profileImage',
    'userDetails.verificationStatus',
  ].map((field) => [field, 1 as const])
)

interface IArtistProfileFile {
  drivingLicenseFrontSide: TMulterFileList
  drivingLicenseBackSide: TMulterFileList
  selfie: TMulterFileList
  profileImage: TMulterFileList
}

export const createArtistProfile = async (
  user: IUser,
  payload: TCreateArtistProfilePayloadType,
  files: IArtistProfileFile
) => {
  const {
    businessName,
    abn,
    isGstRegistered,
    phone,
    businessAddress,
    latitude,
    longitude,
    city,
    state,
    postalCode,
    professionalTitle,
    professionalBio,
    yearOfExperience,
    instagram,
    facebook,
    language,
    website,
    travelRadius,
  } = payload

  const hasWebsite = Boolean(website && website.trim())
  const hasInstagram = Boolean(instagram && instagram.trim())
  const hasFacebook = Boolean(facebook && facebook.trim())

  if (!hasWebsite && !hasInstagram && !hasFacebook) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'At least one of website, Instagram, or Facebook is mandatory.'
    )
  }

  if (user.isProfileCompleted) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Your professional profile is already completed.')
  }

  // 1. Validate mandatory files upfront before hitting DB or S3
  const drivingLicenseFrontSideFile = files?.drivingLicenseFrontSide?.[0]
  const drivingLicenseBackSideFile = files?.drivingLicenseBackSide?.[0]
  const selfieFile = files?.selfie?.[0]
  const profileImageFile = files?.profileImage?.[0]

  if (!drivingLicenseFrontSideFile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Driving license front side is required.')
  }
  if (!drivingLicenseBackSideFile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Driving license back side is required.')
  }
  if (!selfieFile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Selfie is required.')
  }

  // 2. Parallelize pre-validation database queries
  const [existingArtist, hasAnyAssociatedWithThisAbn, hasAnyAssociatedWithThisPhone] =
    await Promise.all([
      ArtistProfile.findOne({ user: user?._id }),
      ArtistProfile.findOne({ user: { $ne: user?._id }, abn }),
      phone ? User.findOne({ _id: { $ne: user?._id }, phone }) : null,
    ])

  if (existingArtist) {
    throw new AppError(httpStatus.CONFLICT, 'Professional profile already exists.')
  }
  if (hasAnyAssociatedWithThisAbn) {
    throw new AppError(httpStatus.CONFLICT, 'The ABN number is already in use.')
  }
  if (hasAnyAssociatedWithThisPhone) {
    throw new AppError(httpStatus.CONFLICT, 'The phone number is already in use.')
  }

  // 3. Upload all files to S3 in parallel
  const newlyUploadedUrls: string[] = []
  let drivingLicenseFrontSideUrl = ''
  let drivingLicenseBackSideUrl = ''
  let selfieUrl = ''
  let newProfileImageUrl: string | undefined

  try {
    const uploadTasks: Promise<{ type: string; url: string }>[] = [
      uploadSingleFileToS3(drivingLicenseFrontSideFile, AWS_FOLDER_NAMES.Licenses, {
        isPrivate: true,
      }).then((res) => ({
        type: 'dlFront',
        url: res.url,
      })),
      uploadSingleFileToS3(drivingLicenseBackSideFile, AWS_FOLDER_NAMES.Licenses, {
        isPrivate: true,
      }).then((res) => ({
        type: 'dlBack',
        url: res.url,
      })),
      uploadSingleFileToS3(selfieFile, AWS_FOLDER_NAMES.Selfies, {
        isPrivate: true,
      }).then((res) => ({
        type: 'selfie',
        url: res.url,
      })),
    ]

    if (profileImageFile) {
      uploadTasks.push(
        uploadSingleFileToS3(profileImageFile, AWS_FOLDER_NAMES.ProfileImage).then((res) => ({
          type: 'profileImage',
          url: res.url,
        }))
      )
    }

    const uploadResults = await Promise.all(uploadTasks)

    for (const item of uploadResults) {
      newlyUploadedUrls.push(item.url)
      if (item.type === 'dlFront') drivingLicenseFrontSideUrl = item.url
      if (item.type === 'dlBack') drivingLicenseBackSideUrl = item.url
      if (item.type === 'selfie') selfieUrl = item.url
      if (item.type === 'profileImage') newProfileImageUrl = item.url
    }
  } catch (error) {
    if (newlyUploadedUrls.length > 0) {
      await deleteMultipleFilesFromS3(newlyUploadedUrls).catch(() => {})
    }
    throw error
  }

  // 4. Execute atomic database transaction
  const mongoSession = await mongoose.startSession()

  try {
    mongoSession.startTransaction()

    const [professionalProfile] = await ArtistProfile.create(
      [
        {
          user: user?._id,
          businessName,
          abn,
          isGstRegistered,
          businessAddress,
          yearOfExperience,
          ...(professionalTitle ? { professionalTitle: professionalTitle.trim() } : {}),
          professionalBio: professionalBio!,

          // Verification uploads
          drivingLicenseFrontSide: drivingLicenseFrontSideUrl!,
          drivingLicenseBackSide: drivingLicenseBackSideUrl!,
          selfie: selfieUrl,

          // Location & Social
          location: {
            type: 'Point',
            coordinates: [longitude, latitude],
          },
          city,
          state,
          postalCode,
          website: website?.trim() || undefined,
          instagram: instagram?.trim() || undefined,
          facebook: facebook?.trim() || undefined,
          language,
          travelRadius,
        },
      ],
      { session: mongoSession }
    )

    if (!professionalProfile) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Failed to create professional profile.')
    }

    const oldProfileImage = user.profileImage
    if (phone !== undefined) user.phone = phone
    if (newProfileImageUrl !== undefined) user.profileImage = newProfileImageUrl
    user.isProfileCompleted = true
    user.verificationStatus = verificationStatus.IN_REVIEW

    await user.save({ session: mongoSession })

    await mongoSession.commitTransaction()

    // 5. Cleanup replaced avatar on success (outside transaction)
    if (newProfileImageUrl && oldProfileImage) {
      await deleteMultipleFilesFromS3([oldProfileImage]).catch(() => {})
    }

    return await withSignedDocuments(professionalProfile)
  } catch (error) {
    await mongoSession.abortTransaction()

    // Clean up only the files uploaded during this specific request
    if (newlyUploadedUrls.length > 0) {
      await deleteMultipleFilesFromS3(newlyUploadedUrls).catch(() => {})
    }

    throw error
  } finally {
    await mongoSession.endSession()
  }
}

const updateArtistProfile = async (
  user: IUser,
  payload: TUpdateArtistProfilePayloadType,
  profileImage?: TMulterFile
) => {
  const {
    name,
    professionalTitle,
    professionalBio,
    businessAddress,
    latitude,
    longitude,
    phone,
    facebook,
    instagram,
    website,
    language,
    city,
    state,
    postalCode,
    travelRadius,
  } = payload

  const session = await mongoose.startSession()

  let newImageUrl: string | undefined
  const oldImageUrl = (user.profileImage as string) ?? ''

  try {
    // Start transaction
    session.startTransaction()

    // Find artist profile inside transaction
    const artistProfile = await ArtistProfile.findOne({
      user: user._id,
    }).session(session)

    if (!artistProfile) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        "Artist profile doesn't exist. Please complete your profile first."
      )
    }

    if (!user?.isProfileCompleted) {
      throw new AppError(httpStatus.NOT_FOUND, 'Please complete your profile first.')
    }

    const updatedWebsite = website !== undefined ? website?.trim() : artistProfile.website?.trim()
    const updatedInstagram =
      instagram !== undefined ? instagram?.trim() : artistProfile.instagram?.trim()
    const updatedFacebook =
      facebook !== undefined ? facebook?.trim() : artistProfile.facebook?.trim()

    if (!updatedWebsite && !updatedInstagram && !updatedFacebook) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'At least one of website, Instagram, or Facebook is mandatory.'
      )
    }

    // --------------------------------------------------
    // Phone number
    // --------------------------------------------------

    const normalizedPhone = phone !== undefined ? phone.trim() : undefined

    const currentPhone = user.phone?.trim()

    const isPhoneNumberChanged = normalizedPhone !== undefined && normalizedPhone !== currentPhone

    if (isPhoneNumberChanged) {
      const existingUser = await User.findOne({
        _id: { $ne: user._id },
        phone: normalizedPhone,
      }).session(session)

      if (existingUser) {
        throw new AppError(httpStatus.CONFLICT, 'This phone number is already in use.')
      }

      user.phone = normalizedPhone
    }

    // --------------------------------------------------
    // Coordinates
    // --------------------------------------------------

    const currentLatitude = artistProfile.location?.coordinates?.[1]

    const currentLongitude = artistProfile.location?.coordinates?.[0]

    const updatedLatitude = latitude !== undefined ? Number(latitude) : currentLatitude

    const updatedLongitude = longitude !== undefined ? Number(longitude) : currentLongitude

    if (!Number.isFinite(updatedLatitude)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Latitude must be a valid number.')
    }

    if (!Number.isFinite(updatedLongitude)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Longitude must be a valid number.')
    }

    if (!isValidCoordinates(updatedLatitude, updatedLongitude)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Provide valid latitude and longitude.')
    }

    // --------------------------------------------------
    // Travel radius
    // --------------------------------------------------

    if (travelRadius !== undefined) {
      const updatedTravelRadius = Number(travelRadius)

      if (!Number.isFinite(updatedTravelRadius) || updatedTravelRadius < 0) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          'Travel radius must be a valid non-negative number.'
        )
      }

      artistProfile.travelRadius = updatedTravelRadius
    }

    // --------------------------------------------------
    // Update location
    // GeoJSON format:
    // [longitude, latitude]
    // --------------------------------------------------

    artistProfile.location = {
      type: 'Point',
      coordinates: [updatedLongitude, updatedLatitude],
    }

    // --------------------------------------------------
    // Upload new profile image
    // --------------------------------------------------

    if (profileImage) {
      const { url } = await uploadSingleFileToS3(profileImage, AWS_FOLDER_NAMES.ProfileImage)

      newImageUrl = url

      user.profileImage = url
    }

    // --------------------------------------------------
    // Update User fields
    // --------------------------------------------------

    if (name !== undefined) {
      user.name = name
    }

    // --------------------------------------------------
    // Update Artist Profile fields
    // --------------------------------------------------

    if (professionalTitle !== undefined) {
      artistProfile.professionalTitle =
        professionalTitle?.trim() || 'Professional Beauty Specialist'
    }

    if (professionalBio !== undefined) {
      artistProfile.professionalBio = professionalBio
    }

    if (businessAddress !== undefined) {
      artistProfile.businessAddress = businessAddress
    }

    if (website !== undefined) {
      artistProfile.website = website?.trim() || undefined
    }

    if (facebook !== undefined) {
      artistProfile.facebook = facebook?.trim() || undefined
    }

    if (instagram !== undefined) {
      artistProfile.instagram = instagram?.trim() || undefined
    }

    if (language !== undefined) {
      artistProfile.language = language
    }

    if (city !== undefined) {
      artistProfile.city = city
    }

    if (state !== undefined) {
      artistProfile.state = state
    }

    if (postalCode !== undefined) {
      artistProfile.postalCode = postalCode
    }

    // --------------------------------------------------
    // Save both documents
    // --------------------------------------------------

    await user.save({
      session,
      validateBeforeSave: true,
    })

    await artistProfile.save({
      session,
      validateBeforeSave: true,
    })

    // --------------------------------------------------
    // Commit transaction
    // --------------------------------------------------

    await session.commitTransaction()

    // --------------------------------------------------
    // Delete old image AFTER successful transaction
    // --------------------------------------------------

    if (newImageUrl && oldImageUrl && oldImageUrl !== newImageUrl) {
      deleteSingleFileFromS3(oldImageUrl).catch((error) => {
        console.error('Failed to delete old profile image:', error)
      })
    }

    return await withSignedDocuments(artistProfile)
  } catch (error) {
    // --------------------------------------------------
    // Rollback MongoDB transaction
    // --------------------------------------------------

    if (session.inTransaction()) {
      await session.abortTransaction()
    }

    // --------------------------------------------------
    // Delete newly uploaded image because DB update failed
    // --------------------------------------------------

    if (newImageUrl) {
      deleteSingleFileFromS3(newImageUrl).catch((deleteError) => {
        console.error('Failed to delete newly uploaded profile image:', deleteError)
      })
    }

    throw error
  } finally {
    await session.endSession()
  }
}

// ?? Verify documents (Admin)
const verifyArtistDocuments = async (targetUserId: string) => {
  // ?? Check is user exists ? :
  const targetedUser = await User.findById(targetUserId)
  if (!targetedUser) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists.")
  }

  // ?? Check is User Status active?:
  if (targetedUser.status !== AuthStatus.ACTIVE) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Only active artist documents you can verify. Current Status: "${targetedUser.status}"`
    )
  }

  // ?? Check is user profile completed?:
  if (!targetedUser.isProfileCompleted) {
    throw new AppError(httpStatus.BAD_REQUEST, `Professional profile is incomplete.`)
  }

  // ?? Check Artist profile exists?:
  const artistProfile = await ArtistProfile.findOne({ user: targetedUser?._id })
  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Professional profile does not exist.')
  }

  // ?? Check verification status: PENDING
  if (targetedUser.verificationStatus === verificationStatus.PENDING) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Document is not submitted yet.')
  }

  // ?? Check verification status: VERIFIED
  if (targetedUser.verificationStatus === verificationStatus.VERIFIED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The professional documents have already been verified.'
    )
  }

  // ?? Check verification status: REJECTED:
  if (targetedUser.verificationStatus === verificationStatus.REJECTED) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The professional documents have been rejected.')
  }

  targetedUser.verificationStatus = verificationStatus.VERIFIED
  await targetedUser.save()

  try {
    await notificationServices.sendNotification({
      recipient: targetedUser._id,
      title: 'Documents Verified',
      message:
        'Congratulations! Your professional documents have been approved and verified by admin. You can now accept client bookings.',
      type: NOTIFICATION_TYPE.ACCOUNT_STATUS,
      actionUrl: '/profile',
    })
  } catch (notifErr) {
    logger.warn(
      '[ArtistProfile Notification] Failed to notify artist of verified documents:',
      notifErr
    )
  }

  return {
    userId: targetedUser?._id,
    email: targetedUser?.email,
    isProfileCompleted: targetedUser?.isProfileCompleted,
    role: targetedUser?.role,
    status: targetedUser?.status,
    verificationStatus: targetedUser?.verificationStatus,
  }
}

// ?? Reject Documents (Admin)
const rejectArtistDocuments = async (targetUserId: string, reason: string) => {
  // ?? Check is user exists ? :
  const targetedUser = await User.findById(targetUserId)
  if (!targetedUser) {
    throw new AppError(httpStatus.NOT_FOUND, "User doesn't exists.")
  }

  // ?? Check is User Status active?:
  if (targetedUser.status !== AuthStatus.ACTIVE) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Only active artist documents you can reject. Current Status: "${targetedUser.status}"`
    )
  }

  // ?? Check is user profile completed?:
  if (!targetedUser.isProfileCompleted) {
    throw new AppError(httpStatus.BAD_REQUEST, `Professional profile is incomplete.`)
  }

  // ?? Check Artist profile exists?:
  const artistProfile = await ArtistProfile.findOne({ user: targetedUser?._id })
  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Professional profile does not exist.')
  }

  // ?? Check verification status: PENDING
  if (targetedUser.verificationStatus === verificationStatus.PENDING) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Document is not submitted yet.')
  }

  // ?? Check verification status: VERIFIED
  if (targetedUser.verificationStatus === verificationStatus.VERIFIED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The professional documents have already been verified.'
    )
  }

  // ?? Check verification status: REJECTED:
  if (targetedUser.verificationStatus === verificationStatus.REJECTED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The professional documents have already been rejected.'
    )
  }

  targetedUser.verificationStatus = verificationStatus.REJECTED
  targetedUser.rejectionReason = reason
  await targetedUser.save()

  try {
    await notificationServices.sendNotification({
      recipient: targetedUser._id,
      title: 'Documents Verification Rejected',
      message: `Your professional documents could not be verified. Reason: ${reason}. Please update and resubmit your documents.`,
      type: NOTIFICATION_TYPE.ACCOUNT_STATUS,
      actionUrl: '/profile',
    })
  } catch (notifErr) {
    logger.warn(
      '[ArtistProfile Notification] Failed to notify artist of rejected documents:',
      notifErr
    )
  }

  return {
    userId: targetedUser?._id,
    email: targetedUser?.email,
    isProfileCompleted: targetedUser?.isProfileCompleted,
    role: targetedUser?.role,
    status: targetedUser?.status,
    verificationStatus: targetedUser?.verificationStatus,
  }
}

// ?? Resubmit Documents:
const resubmitDocuments = async (user: IUser, files: IArtistProfileFile) => {
  // 1. Validate user state
  if (!user.isProfileCompleted) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Please complete your professional profile first.')
  }

  if (user.verificationStatus !== verificationStatus.REJECTED) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You can only resubmit documents after your previous submission was rejected.'
    )
  }

  // 2. Validate uploaded files presence
  const drivingLicenseFrontSideFile = files?.drivingLicenseFrontSide?.[0]
  const drivingLicenseBackSideFile = files?.drivingLicenseBackSide?.[0]
  const selfieFile = files?.selfie?.[0]

  if (!drivingLicenseFrontSideFile && !drivingLicenseBackSideFile && !selfieFile) {
    throw new AppError(httpStatus.BAD_REQUEST, 'At least one document is required.')
  }

  // 3. Early check: ensure artist profile exists before spending resources on S3 upload
  const existingProfile = await ArtistProfile.findOne({ user: user?._id })
  if (!existingProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, "Artist profile doesn't exist.")
  }

  // 4. Upload files to S3 (track URLs immediately on success)
  const newlyUploadedUrls: string[] = []
  let newLicenseFrontSideUrl: string | undefined
  let newLicenseBackSideUrl: string | undefined
  let newSelfieUrl: string | undefined

  try {
    const uploadTasks: Promise<void>[] = []

    if (drivingLicenseFrontSideFile) {
      uploadTasks.push(
        uploadSingleFileToS3(drivingLicenseFrontSideFile, AWS_FOLDER_NAMES.Licenses, {
        isPrivate: true,
      }).then((res) => {
          newlyUploadedUrls.push(res.url)
          newLicenseFrontSideUrl = res.url
        })
      )
    }

    if (drivingLicenseBackSideFile) {
      uploadTasks.push(
        uploadSingleFileToS3(drivingLicenseBackSideFile, AWS_FOLDER_NAMES.Licenses, {
        isPrivate: true,
      }).then((res) => {
          newlyUploadedUrls.push(res.url)
          newLicenseBackSideUrl = res.url
        })
      )
    }

    if (selfieFile) {
      uploadTasks.push(
        uploadSingleFileToS3(selfieFile, AWS_FOLDER_NAMES.Selfies, {
        isPrivate: true,
      }).then((res) => {
          newlyUploadedUrls.push(res.url)
          newSelfieUrl = res.url
        })
      )
    }

    await Promise.all(uploadTasks)
  } catch (error) {
    if (newlyUploadedUrls.length > 0) {
      deleteMultipleFilesFromS3(newlyUploadedUrls).catch((s3Err) => console.error(s3Err))
    }
    throw error
  }

  // 5. Database transaction
  const oldImagesUrls: string[] = []
  const mongoSession = await mongoose.startSession()

  try {
    mongoSession.startTransaction()

    const artistProfile = await ArtistProfile.findOne({ user: user._id }).session(mongoSession)
    if (!artistProfile) {
      throw new AppError(httpStatus.BAD_REQUEST, "Artist profile doesn't exist.")
    }

    if (newLicenseFrontSideUrl) {
      if (artistProfile.drivingLicenseFrontSide) {
        oldImagesUrls.push(artistProfile.drivingLicenseFrontSide)
      }
      artistProfile.drivingLicenseFrontSide = newLicenseFrontSideUrl
    }

    if (newLicenseBackSideUrl) {
      if (artistProfile.drivingLicenseBackSide) {
        oldImagesUrls.push(artistProfile.drivingLicenseBackSide)
      }
      artistProfile.drivingLicenseBackSide = newLicenseBackSideUrl
    }

    if (newSelfieUrl) {
      if (artistProfile.selfie) {
        oldImagesUrls.push(artistProfile.selfie)
      }
      artistProfile.selfie = newSelfieUrl
    }

    // Save profile changes
    await artistProfile.save({ session: mongoSession })

    // Update user status safely
    await User.findByIdAndUpdate(
      user._id,
      {
        $set: {
          verificationStatus: verificationStatus.IN_REVIEW,
          rejectionReason: null,
        },
      },
      { session: mongoSession }
    )

    await mongoSession.commitTransaction()

    // Clean up replaced files from S3 asynchronously
    if (oldImagesUrls.length > 0) {
      deleteMultipleFilesFromS3(oldImagesUrls).catch((err) => console.error(err))
    }

    return await withSignedDocuments(artistProfile)
  } catch (err) {
    await mongoSession.abortTransaction()

    // Rollback S3 uploads if DB transaction fails
    if (newlyUploadedUrls.length > 0) {
      deleteMultipleFilesFromS3(newlyUploadedUrls).catch((s3Err) => console.error(s3Err))
    }

    throw err
  } finally {
    await mongoSession.endSession()
  }
}

// ?? Get your verification status :
const getVerificationStatus = async (user: IUser) => {
  // ?? Check is profile completed?:
  if (!user.isProfileCompleted) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Please complete your profile first.')
  }

  // ?? Check is artist profile exists:?
  const artistProfile = await ArtistProfile.findOne({
    user: user?._id,
  })

  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional profile does not exist.')
  }

  return withSignedDocuments({
    userId: user._id,
    artistProfile: artistProfile?._id,
    status: user.status,
    verificationStatus: user.verificationStatus,
    drivingLicenseFrontSide: artistProfile.drivingLicenseFrontSide ?? null,
    drivingLicenseBackSide: artistProfile.drivingLicenseBackSide ?? null,
    selfie: artistProfile.selfie ?? null,
    rejectionReason: user.rejectionReason,
  })
}

// ?? Add Portfolio image
const addPortFolio = async (user: IUser, portfolioImages: TMulterFileList) => {
  // 1. Check if artist profile exists
  const artistProfile = await ArtistProfile.findOne({
    user: user?._id,
  })

  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, "Artist profile doesn't exist.")
  }

  // 2. Validate new files
  const newFilesLength = portfolioImages?.length ?? 0

  if (newFilesLength < 1) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Minimum one portfolio image is required.')
  }

  // 3. Get existing portfolio images
  const previousFiles = artistProfile.portfolioImages ?? []
  const previousFilesLength = previousFiles.length

  // 4. Check maximum limit
  const totalFilesLength = previousFilesLength + newFilesLength

  if (totalFilesLength > 10) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `You cannot upload more than 10 portfolio images. Already uploaded ${previousFilesLength} and newly added ${newFilesLength}.`
    )
  }

  // 5. Upload new files to S3
  const uploadedImages = await uploadMultipleFileToS3(
    portfolioImages,
    AWS_FOLDER_NAMES.PortfolioImage
  )

  // 6. Extract valid uploaded URLs
  const newlyUploadedUrls = uploadedImages
    ?.map((item) => item?.url)
    .filter((url): url is string => Boolean(url))

  // 7. Make sure all requested files were uploaded successfully
  if (newlyUploadedUrls.length !== newFilesLength) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Some portfolio images failed to upload. Please try again.'
    )
  }

  // 8. Append new images to existing images
  artistProfile.portfolioImages = [...previousFiles, ...newlyUploadedUrls]

  // 9. Save profile
  await artistProfile.save()

  return withSignedDocuments(artistProfile)
}

// ?? Remove Portfolio images:
const removePortfolioImage = async (user: IUser, url: string) => {
  if (!url) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Portfolio image URL is required.')
  }

  // ?? Check is artist profile exists ?:
  const artistProfile = await ArtistProfile.findOne({ user: user?._id })
  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, "Profile doesn't exist.")
  }

  // ?? Has any portfolio images ?:
  const portfolioImageUrls = artistProfile?.portfolioImages ?? []
  if (portfolioImageUrls?.length < 1) {
    throw new AppError(httpStatus.BAD_REQUEST, 'No portfolio image exists.')
  }

  // ?? Filter out the url (robust against URL encoding and partial paths):
  const cleanUrl = url.trim()
  let decodedUrl = cleanUrl
  try {
    decodedUrl = decodeURIComponent(cleanUrl)
  } catch {
    // ignore
  }

  const currentUrlExists = portfolioImageUrls.find((portfolioUrl) => {
    if (!portfolioUrl) return false
    const pTrim = portfolioUrl.trim()
    let pDecoded = pTrim
    try {
      pDecoded = decodeURIComponent(pTrim)
    } catch {
      // ignore
    }
    return (
      pTrim === cleanUrl ||
      pDecoded === decodedUrl ||
      pTrim === decodedUrl ||
      pDecoded === cleanUrl ||
      (cleanUrl && (pTrim.endsWith(cleanUrl) || pDecoded.endsWith(cleanUrl))) ||
      (decodedUrl && (pTrim.endsWith(decodedUrl) || pDecoded.endsWith(decodedUrl)))
    )
  })

  if (!currentUrlExists) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Given url not found.')
  }

  // ?? Other images:
  const otherImages = portfolioImageUrls.filter((img) => img !== currentUrlExists)

  // ?? Attempt to delete the url:
  artistProfile.portfolioImages = otherImages

  await artistProfile.save()

  deleteSingleFileFromS3(currentUrlExists).catch((err) => console.log(err))

  return withSignedDocuments(artistProfile)
}

// ?? Add Single Certification (one by one):
export interface IAddCertificationPayload {
  name?: string
  issuedAt?: string | Date
  url?: string
}

const ownBucketHost = () =>
  `${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`

const parseUrl = (value: string) => {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/** Only a file this API uploaded as a certificate may be removed from S3. */
const isUploadedCertificate = (value: string) => {
  const url = parseUrl(value)
  return (
    url?.hostname === ownBucketHost().toLowerCase() &&
    url.pathname.startsWith(`/${AWS_FOLDER_NAMES.Certifications}/`)
  )
}

const addCertification = async (
  user: IUser,
  certificateFile?: TMulterFile,
  payload?: IAddCertificationPayload
) => {
  const artistProfile = await ArtistProfile.findOne({
    user: user?._id,
  })

  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, "Artist profile doesn't exist.")
  }

  const previousFiles = (artistProfile.certifications ?? []) as IArtistCertification[]
  if (previousFiles.length >= 20) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You cannot upload more than 20 certificates. Already uploaded 20.'
    )
  }

  const certName =
    payload?.name?.trim() ||
    (certificateFile?.originalname
      ? certificateFile.originalname.replace(/\.[^/.]+$/, '').trim()
      : '') ||
    `Certificate ${previousFiles.length + 1}`

  // Prevent duplicate certificate by name or url
  const isDuplicateName = previousFiles.some(
    (cert) => cert.name?.trim().toLowerCase() === certName.toLowerCase()
  )
  if (isDuplicateName) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `A certificate with the name "${certName}" already exists.`
    )
  }

  if (payload?.url?.trim()) {
    const isDuplicateUrl = previousFiles.some((cert) => cert.url?.trim() === payload.url?.trim())
    if (isDuplicateUrl) {
      throw new AppError(httpStatus.BAD_REQUEST, 'This certificate already exists.')
    }
  }

  let certUrl = payload?.url?.trim()

  // A typed-in link may only point outside our storage
  if (certUrl && !certificateFile) {
    const parsed = parseUrl(certUrl)
    if (
      !parsed ||
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.hostname === ownBucketHost().toLowerCase()
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Please upload the certificate file instead.')
    }
  }

  if (certificateFile) {
    const uploaded = await uploadSingleFileToS3(certificateFile, AWS_FOLDER_NAMES.Certifications)
    if (!uploaded?.url) {
      throw new AppError(
        httpStatus.INTERNAL_SERVER_ERROR,
        'Certificate failed to upload. Please try again.'
      )
    }
    certUrl = uploaded.url
  }

  if (!certUrl) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Certificate file or image URL is required.')
  }

  try {
    let issuedAt: Date | undefined
    if (payload?.issuedAt) {
      const parsedDate = new Date(payload.issuedAt)
      if (!isNaN(parsedDate.getTime())) {
        issuedAt = parsedDate
      }
    }

    const newCertification: IArtistCertification = {
      name: certName,
      url: certUrl,
      ...(issuedAt ? { issuedAt } : {}),
    }

    artistProfile.certifications = [...previousFiles, newCertification]
    await artistProfile.save()

    return await withSignedDocuments(artistProfile)
  } catch (error) {
    // Prevent orphaned S3 image if saving to DB fails
    if (certificateFile && certUrl) {
      await deleteSingleFileFromS3(certUrl).catch((err) =>
        console.error('Failed to cleanup orphaned S3 file on certification error:', err)
      )
    }
    throw error
  }
}

// ?? Remove Single Certification (one by one):
const removeCertification = async (
  user: IUser,
  payload: { url?: string; certificationId?: string }
) => {
  const artistProfile = await ArtistProfile.findOne({ user: user?._id })
  if (!artistProfile) {
    throw new AppError(httpStatus.BAD_REQUEST, "Artist profile doesn't exist.")
  }

  const certifications = (artistProfile.certifications ?? []) as IArtistCertification[]
  if (certifications.length < 1) {
    throw new AppError(httpStatus.BAD_REQUEST, 'No certificate exists.')
  }

  const { certificationId, url } = payload || {}

  const targetIndex = certifications.findIndex((cert) => {
    if (certificationId && cert?._id?.toString() === certificationId.trim()) {
      return true
    }
    if (url && cert?.url?.trim() === url.trim()) {
      return true
    }
    return false
  })

  if (targetIndex === -1) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Given certificate not found.')
  }

  const [removedCert] = certifications.splice(targetIndex, 1)
  artistProfile.certifications = certifications

  await artistProfile.save()

  // Clean up S3 file to prevent orphaned images
  if (
    removedCert?.url &&
    isUploadedCertificate(removedCert.url) &&
    !(await ArtistProfile.exists({ 'certifications.url': removedCert.url }))
  ) {
    await deleteSingleFileFromS3(removedCert.url).catch((err) =>
      console.error('Failed to delete S3 file for removed certificate:', err)
    )
  }

  return withSignedDocuments(artistProfile)
}

const getAllArtistProfile = async (query: Partial<TGetAllArtistProfileQueryParamsType>) => {
  const { searchTerm, sortOrder = 'desc', sortBy = 'createdAt', fromDate, toDate } = query
  // The query arrives as strings, and $limit only takes a number
  const page = Math.max(1, Math.floor(Number(query.page)) || 1)
  const limit = Math.max(1, Math.min(100, Math.floor(Number(query.limit)) || 10))

  const skip = (page - 1) * limit
  const pipeline: PipelineStage[] = []

  if (fromDate || toDate) {
    const dateFilter: Record<string, unknown> = {}
    if (fromDate) dateFilter.$gte = new Date(fromDate)
    if (toDate) dateFilter.$lte = new Date(toDate)

    pipeline.push({ $match: { createdAt: dateFilter } })
  }

  // Exclude penalized artists from public/customer discovery unless explicitly requested
  if ((query as any).includePenaltyRequired !== 'true') {
    pipeline.push({
      $match: {
        isPenaltyRequired: { $ne: true },
      },
    })
  }

  // Filter out incomplete and non-stripe-connected artists for customer discovery
  if (query.includeInActive !== true) {
    pipeline.push(
      {
        $lookup: {
          from: 'users',
          localField: 'user',
          foreignField: '_id',
          as: 'userDetails',
        },
      },
      { $unwind: '$userDetails' },
      {
        $match: {
          'userDetails.status': AuthStatus.ACTIVE,
          'userDetails.isProfileCompleted': true,
          'userDetails.isStripeConnected': true,
        },
      }
    )
  }

  if (searchTerm) {
    // The profile itself has no name: it is on the joined user
    const fields = [
      ...artistProfileSearchableFields,
      'userDetails.name',
      'businessName',
      'professionalTitle',
      'professionalBio',
    ]
    pipeline.push({
      $match: {
        $or: fields.map((field) => ({
          [field]: { $regex: escapeRegex(searchTerm), $options: 'i' },
        })),
      },
    })
  }

  pipeline.push(
    {
      $lookup: {
        from: 'availabilities',
        localField: 'user',
        foreignField: 'user',
        as: 'availabilityDoc',
      },
    },
    {
      $addFields: {
        isQuickBookingEnabled: {
          $ifNull: [{ $arrayElemAt: ['$availabilityDoc.isQuickBookingEnabled', 0] }, false],
        },
      },
    },
    {
      $project: PUBLIC_ARTIST_LIST_FIELDS,
    }
  )

  pipeline.push({ $sort: { [sortBy]: sortOrder === 'asc' ? 1 : -1 } })

  pipeline.push({
    $facet: {
      data: [{ $skip: skip }, { $limit: limit }],
      meta: [{ $count: 'total' }],
    },
  })

  const aggregated = await ArtistProfile.aggregate(pipeline)

  const data = aggregated?.[0]?.data || []
  const total = aggregated?.[0]?.meta?.[0]?.total || 0

  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  }
}

// What an admin may see of the account behind a profile: never the password or 2FA secrets
const ADMIN_ARTIST_USER_FIELDS = Object.fromEntries(
  [
    '_id',
    'name',
    'email',
    'phone',
    'profileImage',
    'role',
    'status',
    'verificationStatus',
    'isProfileCompleted',
    'isStripeConnected',
    'isOtpVerified',
    'rejectionReason',
    'blockedReason',
    'createdAt',
    'updatedAt',
  ].map((field) => [field, 1 as const])
)

/** Every professional, with ID documents, for the admin dashboard. Admin routes only. */
const getAdminArtistList = async (query: Partial<TGetAllArtistProfileQueryParamsType>) => {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 10))
  const { searchTerm, sortOrder = 'desc', sortBy = 'createdAt', fromDate, toDate } = query

  const pipeline: PipelineStage[] = []

  if (fromDate || toDate) {
    const dateFilter: Record<string, unknown> = {}
    if (fromDate) dateFilter.$gte = new Date(fromDate)
    if (toDate) dateFilter.$lte = new Date(toDate)
    pipeline.push({ $match: { createdAt: dateFilter } })
  }

  pipeline.push(
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        pipeline: [{ $project: ADMIN_ARTIST_USER_FIELDS }],
        as: 'userDetails',
      },
    },
    { $unwind: '$userDetails' }
  )

  if (searchTerm) {
    const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    pipeline.push({
      $match: {
        $or: [...artistProfileSearchableFields, 'userDetails.name', 'userDetails.email'].map(
          (field) => ({ [field]: { $regex: escaped, $options: 'i' } })
        ),
      },
    })
  }

  pipeline.push({ $sort: { [sortBy]: sortOrder === 'asc' ? 1 : -1 } })
  pipeline.push({
    $facet: {
      data: [{ $skip: (page - 1) * limit }, { $limit: limit }],
      meta: [{ $count: 'total' }],
    },
  })

  const aggregated = await ArtistProfile.aggregate(pipeline)
  const total = aggregated?.[0]?.meta?.[0]?.total || 0

  return {
    data: await Promise.all((aggregated?.[0]?.data || []).map(withSignedDocuments)),
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
  }
}

export interface IFindArtistsQuery {
  latitude?: number | string
  longitude?: number | string
  date?: string
  time?: string
  categoryId?: string
  artistId?: string
  searchTerm?: string
  sortBy?: string
  sortOrder?: 'asc' | 'desc' | string
  guestCount?: number | string
  radius?: number | string
  availableToday?: boolean | string
  isQuickBookingEnabled?: boolean | string
  page?: number | string
  limit?: number | string
}

const findAvailableArtists = async (query: IFindArtistsQuery) => {
  const {
    latitude,
    longitude,
    date,
    time,
    categoryId,
    artistId,
    searchTerm,
    sortBy,
    sortOrder,
    radius,
    availableToday,
    guestCount = 1,
    page = 1,
    limit = 10,
    isQuickBookingEnabled,
  } = query

  const pageNum = Math.max(1, Number(page) || 1)
  const limitNum = Math.max(1, Number(limit) || 10)
  const guests = Math.max(1, Number(guestCount) || 1)

  const hasLocation =
    latitude !== undefined &&
    longitude !== undefined &&
    !isNaN(Number(latitude)) &&
    !isNaN(Number(longitude))

  const pipeline: PipelineStage[] = []

  // Resolve artistId filter if provided
  const targetArtistId =
    artistId && mongoose.isValidObjectId(artistId) ? new mongoose.Types.ObjectId(artistId) : null

  const initialMatch: any = {
    isPenaltyRequired: { $ne: true },
  }
  if (targetArtistId) {
    initialMatch.$or = [{ user: targetArtistId }, { _id: targetArtistId }]
  }

  // 1. Location and Radius Filtering (Matches distance with user search radius and artist's travelRadius)
  if (hasLocation) {
    pipeline.push({
      $geoNear: {
        near: {
          type: 'Point',
          coordinates: [Number(longitude), Number(latitude)],
        },
        distanceField: 'distanceMeters',
        spherical: true,
        query: initialMatch,
      },
    })

    const userRadiusKm = radius && !isNaN(Number(radius)) ? Number(radius) : null

    pipeline.push({
      $match: {
        $expr: {
          $lte: [
            { $divide: ['$distanceMeters', 1000] },
            userRadiusKm
              ? { $min: [userRadiusKm, { $ifNull: ['$travelRadius', 50] }] }
              : { $ifNull: ['$travelRadius', 50] },
          ],
        },
      },
    })
  } else {
    pipeline.push({
      $match: initialMatch,
    })
  }

  // 2. User status check (only active, profile completed, and stripe connected artists)
  pipeline.push(
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        as: 'userDetails',
      },
    },
    { $unwind: '$userDetails' },
    {
      $match: {
        'userDetails.status': AuthStatus.ACTIVE,
        'userDetails.isProfileCompleted': true,
        'userDetails.isStripeConnected': true,
      },
    }
  )

  // 3. Category filtering and Services lookup
  const categoryObjectId =
    categoryId && mongoose.isValidObjectId(categoryId)
      ? new mongoose.Types.ObjectId(categoryId)
      : null

  pipeline.push({
    $lookup: {
      from: 'artistservices',
      let: { artistUserId: '$user' },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ['$artist', '$$artistUserId'] },
                { $eq: ['$isActive', true] },
                ...(categoryObjectId ? [{ $eq: ['$category', categoryObjectId] }] : []),
              ],
            },
          },
        },
        {
          $lookup: {
            from: 'categories',
            localField: 'category',
            foreignField: '_id',
            as: 'categoryDoc',
          },
        },
        {
          $unwind: {
            path: '$categoryDoc',
            preserveNullAndEmptyArrays: true,
          },
        },
      ],
      as: 'services',
    },
  })

  // If categoryId was provided, only keep artists offering active services in this category
  if (categoryObjectId) {
    pipeline.push({
      $match: {
        'services.0': { $exists: true },
      },
    })
  }

  // 3.1 Search term filtering (artist name, business name, bio, service name, category name)
  const effectiveSearch = (searchTerm || '').toString().trim()
  if (effectiveSearch) {
    const searchRegex = new RegExp(escapeRegex(effectiveSearch), 'i')
    pipeline.push({
      $match: {
        $or: [
          { 'userDetails.name': searchRegex },
          { businessName: searchRegex },
          { professionalBio: searchRegex },
          { 'services.name': searchRegex },
          { 'services.categoryDoc.name': searchRegex },
        ],
      },
    })
  }

  // 4. Reviews lookup for rating and review count
  pipeline.push({
    $lookup: {
      from: 'reviews',
      let: { artistUserId: '$user' },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [{ $eq: ['$artist', '$$artistUserId'] }, { $eq: ['$isActive', true] }],
            },
          },
        },
        {
          $group: {
            _id: null,
            avgRating: { $avg: '$rating' },
            totalReviews: { $sum: 1 },
          },
        },
      ],
      as: 'reviewStats',
    },
  })

  // 5. Availability lookup for schedule and quick booking settings
  pipeline.push(
    {
      $lookup: {
        from: 'availabilities',
        localField: 'user',
        foreignField: 'user',
        as: 'availabilityDoc',
      },
    },
    {
      $unwind: {
        path: '$availabilityDoc',
        preserveNullAndEmptyArrays: true,
      },
    }
  )

  // 5.1 Date / Weekly schedule availability filtering if date is provided
  if (date) {
    const dayOfWeek = moment(date).format('dddd').toLowerCase()
    const isWorkingDayField = `availabilityDoc.weeklySchedule.${dayOfWeek}.isWorkingDay`
    const startOfDay = moment(date).startOf('day').toDate()
    const endOfDay = moment(date).endOf('day').toDate()
    const dateOnly = moment(date).format('YYYY-MM-DD')

    pipeline.push(
      {
        $match: {
          $nor: [
            {
              'availabilityDoc.isVacationEnabled': true,
              'availabilityDoc.vacationStartDate': { $lte: endOfDay },
              'availabilityDoc.vacationEndDate': { $gte: startOfDay },
            },
          ],
          $or: [{ availabilityDoc: { $exists: false } }, { [isWorkingDayField]: true }],
        },
      },
      {
        $lookup: {
          from: 'artistblockeddates',
          let: { artistUserId: '$user' },
          pipeline: [
            {
              $match: {
                $expr: {
                  // Blocked dates are stored as YYYY-MM-DD strings
                  $and: [{ $eq: ['$user', '$$artistUserId'] }, { $eq: ['$date', dateOnly] }],
                },
              },
            },
          ],
          as: 'blockedDatesDoc',
        },
      },
      {
        $match: {
          'blockedDatesDoc.0': { $exists: false },
        },
      }
    )
  }

  // 5.2 Filter by isQuickBookingEnabled if requested in query
  if (isQuickBookingEnabled === true || isQuickBookingEnabled === 'true') {
    pipeline.push({
      $match: {
        'availabilityDoc.isQuickBookingEnabled': true,
      },
    })
  }

  // 6. Projection directly in aggregation pipeline
  pipeline.push({
    $project: {
      _id: 1,
      artistId: '$user',
      name: { $ifNull: ['$userDetails.name', '$businessName'] },
      businessName: 1,
      profileImage: {
        $ifNull: ['$userDetails.profileImage', { $arrayElemAt: ['$portfolioImages', 0] }],
      },
      isQuickBookingEnabled: {
        $cond: {
          if: { $eq: ['$availabilityDoc.isQuickBookingEnabled', true] },
          then: true,
          else: false,
        },
      },
      category: {
        $ifNull: [{ $arrayElemAt: ['$services.categoryDoc.name', 0] }, 'Beauty Professional'],
      },
      headline: {
        $ifNull: [
          '$professionalBio',
          {
            $concat: [
              { $ifNull: [{ $arrayElemAt: ['$services.categoryDoc.name', 0] }, 'Beauty'] },
              ' Specialist',
            ],
          },
        ],
      },
      rating: {
        $ifNull: [{ $round: [{ $arrayElemAt: ['$reviewStats.avgRating', 0] }, 1] }, 0],
      },
      reviewCount: {
        $ifNull: [{ $arrayElemAt: ['$reviewStats.totalReviews', 0] }, 0],
      },
      yearOfExperience: { $ifNull: ['$yearOfExperience', 0] },
      experienceText: {
        $concat: [{ $toString: { $ifNull: ['$yearOfExperience', 0] } }, ' yrs'],
      },
      travelRadius: { $ifNull: ['$travelRadius', 15] },
      travelRadiusText: {
        $concat: [{ $toString: { $ifNull: ['$travelRadius', 15] } }, ' km radius'],
      },
      distanceKm: {
        $cond: {
          if: { $ne: [{ $type: '$distanceMeters' }, 'missing'] },
          then: { $round: [{ $divide: ['$distanceMeters', 1000] }, 1] },
          else: null,
        },
      },
      distanceText: {
        $cond: {
          if: { $ne: [{ $type: '$distanceMeters' }, 'missing'] },
          then: {
            $concat: [
              { $toString: { $round: [{ $divide: ['$distanceMeters', 1000] }, 1] } },
              ' km away',
            ],
          },
          else: null,
        },
      },
      startingPrice: {
        $ifNull: [{ $min: '$services.price' }, 0],
      },
      sortPrice: {
        $cond: {
          if: {
            $and: [{ $gt: [{ $size: '$services' }, 0] }, { $gt: [{ $min: '$services.price' }, 0] }],
          },
          then: { $min: '$services.price' },
          else: 999999,
        },
      },
      startingPriceText: {
        $concat: ['From $', { $toString: { $ifNull: [{ $min: '$services.price' }, 0] } }],
      },
      matchedService: {
        $cond: {
          if: { $gt: [{ $size: '$services' }, 0] },
          then: {
            _id: { $arrayElemAt: ['$services._id', 0] },
            name: { $arrayElemAt: ['$services.name', 0] },
            price: { $arrayElemAt: ['$services.price', 0] },
            durationMinutes: { $arrayElemAt: ['$services.durationMinutes', 0] },
          },
          else: null,
        },
      },
      portfolio: {
        thumbnails: { $slice: [{ $ifNull: ['$portfolioImages', []] }, 3] },
        totalImages: { $size: { $ifNull: ['$portfolioImages', []] } },
        remainingCount: {
          $max: [0, { $subtract: [{ $size: { $ifNull: ['$portfolioImages', []] } }, 3] }],
        },
        badgeText: {
          $cond: {
            if: { $gt: [{ $subtract: [{ $size: { $ifNull: ['$portfolioImages', []] } }, 3] }, 0] },
            then: {
              $concat: [
                '+',
                { $toString: { $subtract: [{ $size: { $ifNull: ['$portfolioImages', []] } }, 3] } },
              ],
            },
            else: null,
          },
        },
      },
      certifications: { $ifNull: ['$certifications', []] },
      badges: {
        $setUnion: [
          {
            $cond: {
              if: { $eq: ['$userDetails.verificationStatus', 'verified'] },
              then: ['Verified'],
              else: [],
            },
          },
          {
            $cond: {
              if: { $gte: [{ $ifNull: ['$yearOfExperience', 0] }, 5] },
              then: ['Top Rated'],
              else: [],
            },
          },
        ],
      },
      isVerified: {
        $eq: ['$userDetails.verificationStatus', 'verified'],
      },
    },
  })

  // 6.1 Sorting (Most Popular, Highest Rated, Nearest, Low to High, High to Low)
  const rawSortBy = (sortBy || '').toString().toLowerCase().trim().replace(/[-\s]/g, '_')
  const effectiveSortOrder = (sortOrder || '').toString().toLowerCase().trim()

  const sortStage: Record<string, 1 | -1> = {}

  if (
    rawSortBy === 'low_to_high' ||
    rawSortBy === 'price_low_to_high' ||
    rawSortBy === 'lowtohigh' ||
    ((rawSortBy === 'price' || rawSortBy === 'startingprice' || rawSortBy === 'cost') &&
      (effectiveSortOrder === 'asc' || effectiveSortOrder === '1'))
  ) {
    // Low to High (Price): lowest price first
    sortStage.sortPrice = 1
    sortStage.rating = -1
  } else if (
    rawSortBy === 'high_to_low' ||
    rawSortBy === 'price_high_to_low' ||
    rawSortBy === 'hightolow' ||
    ((rawSortBy === 'price' || rawSortBy === 'startingprice' || rawSortBy === 'cost') &&
      (effectiveSortOrder === 'desc' || effectiveSortOrder === '-1'))
  ) {
    // High to Low (Price): highest price first
    sortStage.startingPrice = -1
    sortStage.rating = -1
  } else if (
    rawSortBy === 'most_popular' ||
    rawSortBy === 'popular' ||
    rawSortBy === 'popularity' ||
    rawSortBy === 'reviews' ||
    rawSortBy === 'reviewcount'
  ) {
    // Most Popular: most reviews and high rating first
    sortStage.reviewCount = effectiveSortOrder === 'asc' ? 1 : -1
    sortStage.rating = -1
  } else if (rawSortBy === 'highest_rated' || rawSortBy === 'rating' || rawSortBy === 'top_rated') {
    // Highest Rated: top average rating first
    sortStage.rating = effectiveSortOrder === 'asc' ? 1 : -1
    sortStage.reviewCount = -1
  } else if (rawSortBy === 'nearest' || rawSortBy === 'distance' || rawSortBy === 'distancekm') {
    // Nearest: closest distance in KM first
    if (hasLocation) {
      sortStage.distanceKm = effectiveSortOrder === 'desc' ? -1 : 1
    } else {
      sortStage.rating = -1
      sortStage.reviewCount = -1
    }
  } else if (rawSortBy === 'experience' || rawSortBy === 'yearofexperience') {
    sortStage.yearOfExperience = effectiveSortOrder === 'asc' ? 1 : -1
  } else if (rawSortBy === 'newest' || rawSortBy === 'createdat') {
    sortStage._id = effectiveSortOrder === 'asc' ? 1 : -1
  } else if (hasLocation) {
    // Default with coordinates: Nearest distance first
    sortStage.distanceKm = 1
  } else {
    // Default without coordinates: Highest rating & popularity first
    sortStage.rating = -1
    sortStage.reviewCount = -1
  }

  pipeline.push({ $sort: sortStage })

  // 7. Aggregation Pagination with $facet
  const skip = (pageNum - 1) * limitNum

  const onlyAvailableToday =
    availableToday === true || availableToday === 'true' || rawSortBy === 'available_today'

  // No date: the slot lookup then uses today in the artist's own timezone
  const hasSlotToday = async (artist: any) => {
    try {
      const todaySlots = await availabilityServices.getArtistAvailableSlotsForDate(
        artist.artistId?.toString?.() || artist.artistId,
        undefined,
        60
      )
      return (todaySlots?.availableSlotsCount || 0) > 0
    } catch {
      return false
    }
  }

  let paginatedArtists: any[]
  let total: number

  if (onlyAvailableToday) {
    // Availability is worked out in code, so filter every match before cutting the page
    const matches = (await ArtistProfile.aggregate(pipeline)) as any[]
    const available: any[] = []
    for (let i = 0; i < matches.length; i += 10) {
      const batch = matches.slice(i, i + 10)
      const flags = await Promise.all(batch.map(hasSlotToday))
      available.push(...batch.filter((_, index) => flags[index]))
    }
    total = available.length
    paginatedArtists = available.slice(skip, skip + limitNum)
  } else {
    pipeline.push({
      $facet: {
        data: [{ $skip: skip }, { $limit: limitNum }],
        totalCount: [{ $count: 'total' }],
      },
    })

    const [facetResult] = await ArtistProfile.aggregate(pipeline)
    paginatedArtists = (facetResult?.data || []) as any[]
    total = facetResult?.totalCount?.[0]?.total || 0
  }

  // 8. Enrich slots on paginated slice
  const enrichedData = await Promise.all(
    paginatedArtists.map(async (artist) => {
      let isAvailable = true
      let availableSlots: string[] = []
      let matchedSlotTime: string | null = null

      const artistUserId = artist.artistId?.toString?.() || artist.artistId
      const isAvailableToday = onlyAvailableToday || (await hasSlotToday(artist))

      if (date) {
        const duration = (artist.matchedService?.durationMinutes || 60) * guests
        try {
          const slotsData = await availabilityServices.getArtistAvailableSlotsForDate(
            artistUserId,
            date,
            duration
          )
          if (
            !slotsData.isWorkingDay ||
            slotsData.availableSlotsCount === 0 ||
            slotsData.isMaxBookingReached
          ) {
            isAvailable = false
          } else {
            availableSlots = slotsData.availableSlots.map((s) => s.startTime)
            if (time) {
              matchedSlotTime = availableSlots.includes(time) ? time : null
              if (!matchedSlotTime) {
                isAvailable = false
              }
            }
          }
        } catch {
          isAvailable = false
        }
      }

      const badges = [...(artist.badges || [])]
      if (isAvailableToday && !badges.includes('Available Today')) {
        badges.push('Available Today')
      }

      return {
        ...artist,
        isQuickBookingEnabled: Boolean(artist.isQuickBookingEnabled),
        badges,
        isAvailableToday,
        isAvailable,
        availableSlots: availableSlots.slice(0, 5),
        matchedSlotTime,
      }
    })
  )

  return {
    data: enrichedData,
    meta: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
  }
}

export interface IGetArtistDetailsQuery {
  date?: string
  serviceId?: string
  latitude?: string | number
  longitude?: string | number
}

/**
 * Fast in-memory daily slot calculator to eliminate 30+ sequential DB round trips
 */
const computeDaySlots = (options: {
  dateStr: string
  daySchedule: any
  isVacation: boolean
  isBlocked: boolean
  bookingsForDay: Array<{ startTime: string; endTime: string }>
  serviceDurationMinutes: number
  bufferTime: number
  minNoticeHours: number
  maxBookingPerDay?: number | null | undefined
  onlyCheckHasSlots?: boolean | undefined
  timezone: string
}) => {
  const {
    dateStr,
    daySchedule,
    isVacation,
    isBlocked,
    bookingsForDay,
    serviceDurationMinutes,
    bufferTime,
    minNoticeHours,
    maxBookingPerDay,
    onlyCheckHasSlots = false,
    timezone,
  } = options

  if (
    !daySchedule ||
    !daySchedule.isWorkingDay ||
    !daySchedule.startTime ||
    !daySchedule.endTime ||
    isVacation ||
    isBlocked
  ) {
    return { isWorkingDay: false, availableSlotsCount: 0, availableSlots: [] }
  }

  const isMaxBookingReached = Boolean(maxBookingPerDay && bookingsForDay.length >= maxBookingPerDay)
  if (isMaxBookingReached && onlyCheckHasSlots) {
    return { isWorkingDay: true, availableSlotsCount: 0, availableSlots: [] }
  }

  const totalSlotDuration = serviceDurationMinutes + bufferTime
  const workStart = moment.tz(`${dateStr} ${daySchedule.startTime}`, 'YYYY-MM-DD HH:mm', timezone)
  const workEnd = moment.tz(`${dateStr} ${daySchedule.endTime}`, 'YYYY-MM-DD HH:mm', timezone)

  const breakRanges = (daySchedule.breakTimes || []).map((b: any) => ({
    start: moment.tz(`${dateStr} ${b.startTime}`, 'YYYY-MM-DD HH:mm', timezone),
    end: moment.tz(`${dateStr} ${b.endTime}`, 'YYYY-MM-DD HH:mm', timezone),
  }))

  const bookingRanges = bookingsForDay.map((bk) => ({
    start: moment.tz(`${dateStr} ${bk.startTime}`, 'YYYY-MM-DD HH:mm', timezone),
    end: moment.tz(`${dateStr} ${bk.endTime}`, 'YYYY-MM-DD HH:mm', timezone).add(bufferTime, 'minutes'),
  }))

  const now = moment()
  const earliestAllowedTime = now.clone().add(minNoticeHours, 'hours')

  const slots: Array<{ startTime: string; endTime: string; formattedTime: string }> = []
  let currentSlotStart = workStart.clone()

  while (currentSlotStart.clone().add(serviceDurationMinutes, 'minutes').isSameOrBefore(workEnd)) {
    const currentSlotEnd = currentSlotStart.clone().add(serviceDurationMinutes, 'minutes')
    let isSlotAvailable = true

    if (currentSlotStart.isBefore(now) || currentSlotStart.isBefore(earliestAllowedTime)) {
      isSlotAvailable = false
    }

    if (isSlotAvailable && isMaxBookingReached) {
      isSlotAvailable = false
    }

    if (isSlotAvailable) {
      for (const brk of breakRanges) {
        if (currentSlotStart.isBefore(brk.end) && currentSlotEnd.isAfter(brk.start)) {
          isSlotAvailable = false
          break
        }
      }
    }

    if (isSlotAvailable) {
      for (const bkg of bookingRanges) {
        if (currentSlotStart.isBefore(bkg.end) && currentSlotEnd.isAfter(bkg.start)) {
          isSlotAvailable = false
          break
        }
      }
    }

    if (isSlotAvailable) {
      slots.push({
        startTime: currentSlotStart.format('HH:mm'),
        endTime: currentSlotEnd.format('HH:mm'),
        formattedTime: currentSlotStart.format('h:mm A'),
      })
      if (onlyCheckHasSlots) {
        return { isWorkingDay: true, availableSlotsCount: 1, availableSlots: slots }
      }
    }

    currentSlotStart.add(totalSlotDuration, 'minutes')
  }

  return {
    isWorkingDay: true,
    availableSlotsCount: slots.length,
    availableSlots: slots,
  }
}

const getArtistDetails = async (
  artistIdParam: string,
  query: IGetArtistDetailsQuery = {},
  currentUserId?: string | mongoose.Types.ObjectId
) => {
  if (!mongoose.isValidObjectId(artistIdParam)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid professional ID.')
  }

  const targetId = new mongoose.Types.ObjectId(artistIdParam)

  // 1. Find ArtistProfile by either profile _id or user ID
  const artistProfile = await ArtistProfile.findOne({
    $or: [{ _id: targetId }, { user: targetId }],
    isPenaltyRequired: { $ne: true },
  }).lean()

  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional profile not found.')
  }

  const artistUserId = artistProfile.user

  // 2. Find corresponding User account
  const userDoc = await User.findById(artistUserId).lean()
  if (
    !userDoc ||
    userDoc.status !== AuthStatus.ACTIVE ||
    !userDoc.isProfileCompleted ||
    !userDoc.isStripeConnected
  ) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      'Professional profile is currently unavailable or onboarding is incomplete.'
    )
  }

  const artistTimezone = await getArtistTimezone(artistUserId)

  // 3. Prepare dates for 7-day strip
  const queryDateStr = query.date
  const baseDate =
    queryDateStr && moment(queryDateStr, 'YYYY-MM-DD').isValid()
      ? moment(queryDateStr, 'YYYY-MM-DD')
      : moment(moment().tz(artistTimezone).format('YYYY-MM-DD'), 'YYYY-MM-DD')

  const dateStrings: string[] = []
  for (let i = 0; i < 7; i++) {
    dateStrings.push(baseDate.clone().add(i, 'days').format('YYYY-MM-DD'))
  }
  const startDateRange = baseDate.clone().startOf('day').toDate()
  const endDateRange = baseDate.clone().add(6, 'days').endOf('day').toDate()

  // 4. Concurrently fetch all auxiliary data in parallel
  const [
    reviewStats,
    recentReviews,
    services,
    availability,
    blockedDates,
    rangeBookings,
    isFavoriteDoc,
  ] = await Promise.all([
    Review.aggregate([
      {
        $match: {
          artist: new mongoose.Types.ObjectId(artistUserId.toString()),
          isActive: true,
        },
      },
      {
        $group: {
          _id: null,
          avgRating: { $avg: '$rating' },
          totalCount: { $sum: 1 },
        },
      },
    ]),
    Review.find({ artist: artistUserId, isActive: true })
      .sort({ createdAt: -1 })
      .limit(3)
      .populate('customer', 'name profileImage')
      .lean(),
    ArtistServices.find({ artist: artistUserId, isActive: true })
      .populate('category', 'name')
      .sort({ isPopular: -1, price: -1 })
      .lean(),
    Availability.findOne({ user: artistUserId }).lean(),
    ArtistBlockedDate.find({
      user: artistUserId,
      date: { $in: dateStrings },
    }).lean(),
    Booking.find({
      artist: artistUserId,
      ...HOLDS_SLOT_FILTER,
      bookingDate: {
        $gte: moment(startDateRange).subtract(1, 'day').toDate(),
        $lte: moment(endDateRange).add(1, 'day').toDate(),
      },
      status: {
        $nin: [BOOKING_STATUS.CANCELLED, BOOKING_STATUS.DECLINED],
      },
    })
      .select('bookingDate startTime endTime status timezone')
      .lean(),
    currentUserId && mongoose.isValidObjectId(currentUserId)
      ? FavoriteArtist.exists({
          user: new mongoose.Types.ObjectId(String(currentUserId)),
          artist: artistUserId,
        })
      : Promise.resolve(null),
  ])

  const avgRating = reviewStats[0]?.avgRating ? Math.round(reviewStats[0].avgRating * 10) / 10 : 0
  const totalReviews = reviewStats[0]?.totalCount || 0

  const formattedRecentReviews = recentReviews.map((rev: any) => {
    const custName = rev.customer?.name || 'Client'
    return {
      _id: rev._id,
      rating: rev.rating,
      comment: rev.comment || '',
      createdAt: rev.createdAt,
      timeAgo: moment(rev.createdAt).fromNow(),
      customer: {
        _id: rev.customer?._id,
        name: custName,
        profileImage: rev.customer?.profileImage || null,
        initial: custName.charAt(0).toUpperCase(),
      },
    }
  })

  // Format Services
  const formattedServices = services.map((s: any) => {
    const duration = s.durationMinutes || 60
    let durationText = `${duration} min`
    if (duration >= 60) {
      const hrs = duration / 60
      durationText = Number.isInteger(hrs) ? `${hrs} ${hrs > 1 ? 'hrs' : 'hr'}` : `${hrs} hrs`
    }

    return {
      _id: s._id,
      name: s.name,
      description: s.description || '',
      price: s.price ?? 0,
      priceText: `$${s.price ?? 0}`,
      durationMinutes: duration,
      durationText,
      isPopular: Boolean(s.isPopular),
      badge: s.isPopular ? 'Popular' : null,
      category: s.category
        ? {
            _id: s.category._id,
            name: s.category.name,
          }
        : null,
    }
  })

  // Specialties tags
  const specialtiesSet = new Set<string>()
  formattedServices.forEach((s) => {
    if (s.category?.name) specialtiesSet.add(s.category.name)
    if (/bridal/i.test(s.name)) specialtiesSet.add('Bridal')
    if (/editorial/i.test(s.name)) specialtiesSet.add('Editorial')
    if (/hair/i.test(s.name)) specialtiesSet.add('Hair')
    if (/skin/i.test(s.name)) specialtiesSet.add('Skincare')
  })
  if (specialtiesSet.size === 0) {
    specialtiesSet.add('Bridal')
    specialtiesSet.add('Editorial')
    specialtiesSet.add('Specialist')
  }
  const specialties = Array.from(specialtiesSet)

  // Determine target service duration
  let targetServiceDuration = 60
  if (query.serviceId) {
    const matchedSvc = formattedServices.find((s) => s._id.toString() === query.serviceId)
    if (!matchedSvc) {
      throw new AppError(
        httpStatus.NOT_FOUND,
        'Selected service does not exist for this professional.'
      )
    }
    targetServiceDuration = matchedSvc.durationMinutes
  } else if (formattedServices.length > 0 && formattedServices[0]?.durationMinutes) {
    targetServiceDuration = formattedServices[0].durationMinutes
  }

  // Pre-index blocked dates and bookings in memory
  const blockedDateSet = new Set(blockedDates.map((b) => b.date))
  const bookingsByDate: Record<string, Array<{ startTime: string; endTime: string }>> = {}
  for (const bkg of toArtistClock(rangeBookings, artistTimezone)) {
    const dStr = moment(bkg.bookingDate).format('YYYY-MM-DD')
    if (!bookingsByDate[dStr]) bookingsByDate[dStr] = []
    bookingsByDate[dStr].push(bkg)
  }

  const isVacationOnDate = (dStr: string) => {
    if (
      !availability?.isVacationEnabled ||
      !availability.vacationStartDate ||
      !availability.vacationEndDate
    ) {
      return false
    }
    const vStart = moment(availability.vacationStartDate).format('YYYY-MM-DD')
    const vEnd = moment(availability.vacationEndDate).format('YYYY-MM-DD')
    return dStr >= vStart && dStr <= vEnd
  }

  const dayNameMapping: Record<number, string> = {
    0: 'sunday',
    1: 'monday',
    2: 'tuesday',
    3: 'wednesday',
    4: 'thursday',
    5: 'friday',
    6: 'saturday',
  }

  const weeklySchedule: any = availability?.weeklySchedule

  // Fast 7-day strip calculation in memory
  const weekDays = []
  for (let i = 0; i < 7; i++) {
    const current = baseDate.clone().add(i, 'days')
    const dateStr = dateStrings[i]!
    const isToday = dateStr === moment().tz(artistTimezone).format('YYYY-MM-DD')
    const dayName = dayNameMapping[current.day()] || 'monday'
    const daySchedule = weeklySchedule?.[dayName]

    const daySlotsInfo = computeDaySlots({
      dateStr,
      daySchedule,
      isVacation: isVacationOnDate(dateStr),
      isBlocked: blockedDateSet.has(dateStr),
      bookingsForDay: bookingsByDate[dateStr] || [],
      serviceDurationMinutes: targetServiceDuration,
      bufferTime: availability?.bufferTime || 0,
      minNoticeHours: availability?.minNotice || 0,
      maxBookingPerDay: availability?.maxBookingPerDay,
      onlyCheckHasSlots: true,
      timezone: artistTimezone,
    })

    const hasSlots = daySlotsInfo.availableSlotsCount > 0

    weekDays.push({
      date: dateStr,
      dayNumber: current.date(),
      dayName: current.format('ddd'),
      hasSlots,
      isAvailable: hasSlots,
      isToday,
      isSelected: false,
    })
  }

  // A date the customer picked stays picked, even when full. Otherwise open on
  // the first day with a free slot.
  const selectedDay = queryDateStr ? weekDays[0] : weekDays.find((d) => d.hasSlots) || weekDays[0]
  if (selectedDay) selectedDay.isSelected = true
  const selectedDateStr = selectedDay ? selectedDay.date : baseDate.format('YYYY-MM-DD')
  const selectedDayName = dayNameMapping[moment(selectedDateStr).day()] || 'monday'
  const selectedDaySchedule = weeklySchedule?.[selectedDayName]

  const selectedDaySlotsResult = computeDaySlots({
    dateStr: selectedDateStr,
    daySchedule: selectedDaySchedule,
    isVacation: isVacationOnDate(selectedDateStr),
    isBlocked: blockedDateSet.has(selectedDateStr),
    bookingsForDay: bookingsByDate[selectedDateStr] || [],
    serviceDurationMinutes: targetServiceDuration,
    bufferTime: availability?.bufferTime || 0,
    minNoticeHours: availability?.minNotice || 0,
    maxBookingPerDay: availability?.maxBookingPerDay,
    onlyCheckHasSlots: false,
    timezone: artistTimezone,
  })

  const isWorkingDay = selectedDaySlotsResult.isWorkingDay
  const availableSlotsList = selectedDaySlotsResult.availableSlots
  // The strip starts at the picked date, so today may not be in it
  const todayInStrip = weekDays.find((day) => day.isToday)
  let isAvailableToday = todayInStrip?.hasSlots ?? false
  if (!todayInStrip) {
    try {
      const today = await availabilityServices.getArtistAvailableSlotsForDate(
        String(userDoc._id),
        undefined,
        targetServiceDuration
      )
      isAvailableToday = (today?.availableSlotsCount || 0) > 0
    } catch {
      isAvailableToday = false
    }
  }

  // Badges
  const badges: string[] = []
  const isVerified = userDoc.verificationStatus === 'verified'
  if (isVerified) badges.push('Verified Professional')
  if (isAvailableToday) badges.push('Available Today')
  if ((artistProfile.yearOfExperience || 0) >= 5 || avgRating >= 4.8) {
    badges.push('Top Rated')
  }

  // Location, distance, travel radius
  const travelRadius = artistProfile.travelRadius || 15
  const formattedLocation =
    [artistProfile.city, artistProfile.state].filter(Boolean).join(', ') ||
    artistProfile.businessAddress ||
    'Australia'

  let distanceKm: number | null = null
  let isWithinTravelRadius: boolean | null = null

  if (
    query.latitude !== undefined &&
    query.longitude !== undefined &&
    artistProfile.location?.coordinates
  ) {
    const custLat = Number(query.latitude)
    const custLng = Number(query.longitude)
    if (!isNaN(custLat) && !isNaN(custLng)) {
      distanceKm = calculateDistanceKm([custLng, custLat], artistProfile.location.coordinates)
      isWithinTravelRadius = distanceKm <= travelRadius
    }
  }

  const headline =
    artistProfile.professionalBio?.slice(0, 50) ||
    (specialties.length > 0 ? `${specialties.join(' & ')} Specialist` : 'Beauty Professional')

  const isQuickBookingEnabled = Boolean(availability?.isQuickBookingEnabled)

  return {
    artistId: artistUserId,
    profileId: artistProfile._id,
    name: userDoc.name || artistProfile.businessName || 'Beauty Professional',
    profileImage: userDoc.profileImage || artistProfile.portfolioImages?.[0] || null,
    businessName: artistProfile.businessName || userDoc.name,
    headline,
    isVerified,
    badges,
    isAvailableToday,
    isQuickBookingEnabled,
    rating: avgRating,
    reviewCount: totalReviews,
    location: {
      city: artistProfile.city || '',
      state: artistProfile.state || '',
      postalCode: artistProfile.postalCode || '',
      businessAddress: artistProfile.businessAddress || '',
      formattedLocation,
    },
    distanceKm,
    distanceText: distanceKm !== null ? `${distanceKm} km away` : null,
    travelRadius,
    travelRadiusText: `Travels up to ${travelRadius} km`,
    travelCoverageText: `Covers ${formattedLocation} & surrounding areas`,
    isWithinTravelRadius,
    freeTravelIncluded: true,

    // Photos (Portfolio)
    portfolioImages: artistProfile.portfolioImages || [],

    // Services Offered
    services: formattedServices,

    // Experience
    experience: {
      years: artistProfile.yearOfExperience || 0,
      yearsText: `${artistProfile.yearOfExperience || 0} YRS`,
      title: 'Years of Experience',
      subtitle: artistProfile.professionalTitle || 'Professional Beauty Specialist',
      bio: artistProfile.professionalBio || '',
      specialties,
    },

    // Certifications
    certifications: artistProfile.certifications || [],

    hasCertificate:
      artistProfile.certifications &&
      Array.isArray(artistProfile.certifications) &&
      artistProfile.certifications?.length,

    // Reviews
    reviews: {
      avgRating,
      totalCount: totalReviews,
      recent: formattedRecentReviews,
    },

    // Favorite status
    isFavorite: Boolean(isFavoriteDoc),

    // Availability Preview (Screen 15.png)
    availability: {
      isQuickBookingEnabled,
      selectedDate: selectedDateStr,
      selectedDateText: `AVAILABLE TIMES — ${moment(selectedDateStr).format('MMMM D')}`,
      isWorkingDay,
      weekDays,
      availableSlots: availableSlotsList,
    },
  }
}

/**
 * Toggle Save / Favorite an Artist (Customer Wishlist)
 */
const toggleFavoriteArtist = async (
  userId: string | mongoose.Types.ObjectId,
  artistIdParam: string
) => {
  if (!mongoose.isValidObjectId(artistIdParam)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid professional ID.')
  }
  const targetId = new mongoose.Types.ObjectId(artistIdParam)

  const artistProfile = await ArtistProfile.findOne({
    $or: [{ _id: targetId }, { user: targetId }],
  })
  if (!artistProfile) {
    throw new AppError(httpStatus.NOT_FOUND, 'Professional not found.')
  }
  const artistUserId = artistProfile.user

  const customerId = new mongoose.Types.ObjectId(String(userId))
  if (String(customerId) === String(artistUserId)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'You cannot favorite yourself.')
  }

  const existing = await FavoriteArtist.findOne({ user: customerId, artist: artistUserId })

  if (existing) {
    await FavoriteArtist.deleteOne({ _id: existing._id })
    return { isFavorite: false, message: 'Removed from favorites' }
  } else {
    await FavoriteArtist.create({ user: customerId, artist: artistUserId })
    return { isFavorite: true, message: 'Saved to favorites' }
  }
}

/**
 * Get logged-in customer's saved / favorite artists list
 */
const getMyFavoriteArtists = async (
  userId: string | mongoose.Types.ObjectId,
  query: { page?: number | string; limit?: number | string } = {}
) => {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 20))
  const skip = (page - 1) * limit

  const customerId = new mongoose.Types.ObjectId(String(userId))

  const [favorites, total] = await Promise.all([
    FavoriteArtist.find({ user: customerId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    FavoriteArtist.countDocuments({ user: customerId }),
  ])

  const artistUserIds = favorites.map((f) => f.artist)

  const [profiles, services, reviewStats] = await Promise.all([
    ArtistProfile.find({
      user: { $in: artistUserIds },
      isPenaltyRequired: { $ne: true },
    })
      .populate('user', 'name email profileImage phone')
      .lean(),
    ArtistServices.find({
      artist: { $in: artistUserIds },
      isActive: true,
    })
      .populate('category', 'name icon')
      .lean(),
    Review.aggregate<{ _id: mongoose.Types.ObjectId; avgRating: number; totalReviews: number }>([
      { $match: { artist: { $in: artistUserIds }, isActive: true } },
      { $group: { _id: '$artist', avgRating: { $avg: '$rating' }, totalReviews: { $sum: 1 } } },
    ]),
  ])

  const reviewMap = new Map(reviewStats.map((r) => [String(r._id), r]))

  const data = profiles.map((p) => {
    const artistUserIdStr = String(p.user?._id || p.user)
    const artistServices = services.filter((s) => String(s.artist) === artistUserIdStr)
    const minPrice =
      artistServices.length > 0 ? Math.min(...artistServices.map((s) => s.price || 0)) : 0
    const primaryCategory = (artistServices[0] as any)?.category?.name || 'Beauty & Wellness'
    const stat = reviewMap.get(artistUserIdStr)

    return {
      artistId: p.user?._id || p.user,
      profileId: p._id,
      name: (p.user as any)?.name || p.businessName,
      profileImage: (p.user as any)?.profileImage || null,
      businessName: p.businessName,
      bio: p.professionalBio || '',
      rating: stat ? Number(stat.avgRating.toFixed(1)) : 0,
      totalReviews: stat ? stat.totalReviews : 0,
      startingPrice: minPrice,
      primaryCategory,
      travelRadius: p.travelRadius,
      isFavorite: true,
      servicesCount: artistServices.length,
    }
  })

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data,
  }
}

export const artistProfileServices = {
  toggleFavoriteArtist,
  getMyFavoriteArtists,
  createArtistProfile,
  updateArtistProfile,
  getAllArtistProfile,
  getAdminArtistList,
  findAvailableArtists,
  getArtistDetails,

  // ?? Document Related Route:
  verifyArtistDocuments,
  rejectArtistDocuments,
  resubmitDocuments,
  getVerificationStatus,

  // ?? Portfolios:
  addPortFolio,
  removePortfolioImage,

  // ?? Certifications:
  addCertification,
  removeCertification,
}
