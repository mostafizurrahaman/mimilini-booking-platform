import { model, Schema } from 'mongoose'
import type { IRefreshToken, IRefreshTokenModel } from './refresh-token.interface'

const refreshTokenSchema = new Schema<IRefreshToken, IRefreshTokenModel>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    rememberMe: {
      type: Boolean,
      default: false,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    replacedByTokenHash: {
      type: String,
      default: null,
    },
    deviceType: {
      type: String,
      default: null,
    },
    deviceName: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
)

// Automatically remove expired refresh token documents
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const RefreshToken = model<IRefreshToken, IRefreshTokenModel>(
  'RefreshToken',
  refreshTokenSchema
)
