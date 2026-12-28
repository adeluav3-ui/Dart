import { describe, it, expect } from 'vitest'
import { createHmac } from 'crypto'
import { isValidMonnifySignature } from './monnifySignature'

describe('isValidMonnifySignature', () => {
  const sig = createHmac('sha512', 's3cret').update('{"a":1}').digest('hex')
  it('accepts only the matching body, signature and a configured secret', () => {
    expect(isValidMonnifySignature('{"a":1}', sig, 's3cret')).toBe(true)
    expect(isValidMonnifySignature('{"a":2}', sig, 's3cret')).toBe(false)
    expect(isValidMonnifySignature('{"a":1}', 'nope', 's3cret')).toBe(false)
    expect(isValidMonnifySignature('{"a":1}', null, 's3cret')).toBe(false)
    expect(isValidMonnifySignature('{"a":1}', createHmac('sha512', '').update('{"a":1}').digest('hex'), '')).toBe(false)
  })
})
