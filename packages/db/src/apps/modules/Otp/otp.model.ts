import { model, Schema } from 'mongoose'
import type { IOtp, IOtpDocument, IOtpModel, IOtpType } from './otp.interface'
import { OTP_MAX_ATTEMPTS, otpTypeValues } from './otp.constant'

const otpSchema = new Schema<IOtp, IOtpModel>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    otp: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    type: {
      type: String,
      enum: otpTypeValues,
      required: true,
    },
  },
  {
    timestamps: true,
  }
)

// 2. Find Valid otp for user
otpSchema.statics.findValidOtp = function (
  user: string,
  type: IOtpType
): Promise<IOtpDocument | null> {
  return this.findOne({
    user,
    type,
    expiresAt: { $gt: new Date() },
  })
}

//  3. verifyAndConsumeOtp:
otpSchema.statics.verifyAndConsumeOtp = async function (
  user: string,
  type: IOtpType,
  otp: string
): Promise<IOtpDocument | null> {
  // Count the guess before comparing, atomically, so parallel requests cannot exceed the cap.
  // timestamps: false keeps updatedAt as "last sent", which the resend cooldown reads.
  const current = await this.findOneAndUpdate(
    {
      user,
      type,
      expiresAt: { $gt: new Date() },
      attempts: { $not: { $gte: OTP_MAX_ATTEMPTS } },
    },
    { $inc: { attempts: 1 } },
    { new: true, timestamps: false }
  )

  if (!current || current.otp !== otp) return null

  return this.findOneAndDelete({ _id: current._id, otp })
}

otpSchema.index({ user: 1, type: 1 }, { unique: true })

// otp model:
export const Otp = model<IOtp, IOtpModel>('Otp', otpSchema)
