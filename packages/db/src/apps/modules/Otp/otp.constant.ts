export const otpTypes = {
  SIGNUP: 'SIGNUP',
  RESET: 'RESET',
} as const

export const otpTypeValues = Object.values(otpTypes)

// Wrong guesses allowed per account, and how long after the last code was sent they count
export const OTP_MAX_ATTEMPTS = 5
export const OTP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000
