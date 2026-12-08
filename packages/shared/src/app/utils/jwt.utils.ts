/* eslint-disable @typescript-eslint/no-explicit-any */
import jwt from 'jsonwebtoken'
import type { IJwtUserPayload } from '../types'
import { AppError } from '../errors'
import httpStatus from 'http-status'
// 1. Create Token
export const createToken = (
  payload: IJwtUserPayload,
  privateKey: string,
  expiresIn: string | number
) => {
  try {
    const token = jwt.sign(payload, privateKey, {
      expiresIn: expiresIn as number,
    })
    return token
  } catch (error: any) {
    throw new AppError(httpStatus.FORBIDDEN, error.message)
  }
}

// 2. Verify jwt token:
export const verifyToken = (token: string, privateKey: string): IJwtUserPayload => {
  try {
    const decoded = jwt.verify(token, privateKey) as IJwtUserPayload
    return decoded as IJwtUserPayload
  } catch (error: any) {
    switch (error.name) {
      case 'TokenExpiredError':
        throw new AppError(httpStatus.UNAUTHORIZED, 'JWT token has expired')
      case 'JsonWebTokenError':
        throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid JWT token')
      case 'NotBeforeError':
        throw new AppError(httpStatus.UNAUTHORIZED, 'JWT token not active yet')
      default:
        throw new AppError(httpStatus.FORBIDDEN, 'Failed to verify JWT token')
    }
  }
}

const DURATION_UNITS_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
  y: 365 * 24 * 60 * 60 * 1000,
}

/**
 * Convert JWT-style duration strings (e.g. "15m", "1d", "365d") or numeric seconds to milliseconds.
 */
export const parseDurationToMs = (duration: string | number): number => {
  if (typeof duration === 'number') {
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, `Invalid duration: ${duration}`)
    }
    return duration * 1000
  }

  const trimmed = duration.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed) * 1000
  }

  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w|y)$/i.exec(trimmed)
  if (!match) {
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, `Unsupported duration format: ${duration}`)
  }

  const value = Number(match[1])
  const unit = match[2]!.toLowerCase()
  return Math.round(value * DURATION_UNITS_MS[unit]!)
}
