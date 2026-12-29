/**
 * Australian phone number in E.164 form. Undefined when it cannot be one: Stripe rejects the whole
 * account for a malformed number, and leaving it out is allowed.
 */
export const formatPhoneNumber = (phone: string) => {
  const digits = phone?.replace(/[\s().-]/g, '')
  if (!digits) return undefined

  if (digits.startsWith('+')) return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : undefined

  const national = digits.replace(/^(0011|00)?61/, '').replace(/^0/, '')
  return /^[1-9]\d{8}$/.test(national) ? `+61${national}` : undefined
}
