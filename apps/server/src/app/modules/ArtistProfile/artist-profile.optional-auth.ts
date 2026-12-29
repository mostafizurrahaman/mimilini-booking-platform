import { verifyToken } from '@repo/shared'
import configs from '@app/configs'
import type { RequestHandler } from 'express'

/**
 * For public routes that show a little more to a signed-in user. A missing, bad
 * or expired token is ignored: the request carries on as a guest.
 */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(req as any).user = verifyToken(
        authHeader.split(' ')[1] as string,
        configs.jwt.accessToken.secret
      )
    } catch {
      // guest
    }
  }
  next()
}
