import { createHmac, timingSafeEqual } from 'crypto'

export function isValidMonnifySignature(
  raw: string,
  signature: string | null,
  secret = process.env.MONNIFY_SECRET_KEY,
): boolean {
  if (!secret || !signature) return false
  const expected = Buffer.from(createHmac('sha512', secret).update(raw).digest('hex'))
  const given = Buffer.from(signature)
  return expected.length === given.length && timingSafeEqual(expected, given)
}
