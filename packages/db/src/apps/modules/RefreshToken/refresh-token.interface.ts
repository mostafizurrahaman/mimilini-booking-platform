import type { HydratedDocument, Model, Types } from 'mongoose'

export interface IRefreshToken {
  user: Types.ObjectId
  tokenHash: string
  rememberMe: boolean
  expiresAt: Date
  revokedAt?: Date | null
  replacedByTokenHash?: string | null
  deviceType?: string | null
  deviceName?: string | null
  createdAt?: Date
  updatedAt?: Date
}

export type IRefreshTokenDocument = HydratedDocument<IRefreshToken>

export type IRefreshTokenModel = Model<IRefreshToken>
