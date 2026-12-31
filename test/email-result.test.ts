import { describe, expect, it } from 'bun:test'
import { throwOnResendError } from '../src/email-result'

describe('throwOnResendError', () => {
  it('does nothing when Resend reports no error', () => {
    expect(() => throwOnResendError({ error: null })).not.toThrow()
    expect(() => throwOnResendError(undefined)).not.toThrow()
  })

  it('throws with the Resend error name in type', () => {
    let caught: any
    try {
      throwOnResendError({ error: { message: 'Too many requests', name: 'rate_limit_exceeded' } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught.message).toBe('Too many requests')
    expect(caught.type).toBe('rate_limit_exceeded')
  })

  it('still throws when the error has no name or message', () => {
    expect(() => throwOnResendError({ error: {} })).toThrow('Email delivery failed')
  })
})
