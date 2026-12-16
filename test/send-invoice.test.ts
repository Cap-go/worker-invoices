import { describe, expect, it } from 'bun:test'
import app from '../src/index'
import { canActForCustomer, chargeBelongsToCustomer, customerToken, isAdminRequest, isCustomerTokenValid } from '../src/auth'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/send-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('auth helpers', () => {
  it('fails closed when API_SECRET is unset', async () => {
    expect(isAdminRequest('Bearer anything', undefined)).toBe(false)
    expect(isAdminRequest('Bearer ', '')).toBe(false)
    expect(await isCustomerTokenValid('abc', 'cus_1', undefined)).toBe(false)
    expect(await canActForCustomer({ authHeader: 'Bearer x', token: 'x', customerId: 'cus_1', secret: '' })).toBe(false)
  })

  it('accepts only the exact bearer secret', () => {
    expect(isAdminRequest('Bearer s3cret', 's3cret')).toBe(true)
    expect(isAdminRequest('bearer s3cret', 's3cret')).toBe(true)
    expect(isAdminRequest('s3cret', 's3cret')).toBe(false)
    expect(isAdminRequest('Bearer s3cre', 's3cret')).toBe(false)
    expect(isAdminRequest(undefined, 's3cret')).toBe(false)
  })

  it('binds customer tokens to one customer', async () => {
    const token = await customerToken('s3cret', 'cus_1')
    expect(await isCustomerTokenValid(token, 'cus_1', 's3cret')).toBe(true)
    expect(await isCustomerTokenValid(token, 'cus_2', 's3cret')).toBe(false)
    expect(await isCustomerTokenValid(token, 'cus_1', 'other')).toBe(false)
    expect(await isCustomerTokenValid('', 'cus_1', 's3cret')).toBe(false)
  })

  it('checks charge ownership', () => {
    expect(chargeBelongsToCustomer({ customer: 'cus_1' }, 'cus_1')).toBe(true)
    expect(chargeBelongsToCustomer({ customer: 'cus_2' }, 'cus_1')).toBe(false)
    expect(chargeBelongsToCustomer({ customer: null }, 'cus_1')).toBe(false)
    expect(chargeBelongsToCustomer(null, 'cus_1')).toBe(false)
  })
})

describe('POST /api/send-invoice', () => {
  const env = { API_SECRET: 's3cret', STRIPE_API_KEY: 'sk_test_unused', CF_WORKER_DOMAIN: 'example.test' }

  it('rejects requests without credentials', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1' }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects a token issued for another customer', async () => {
    const token = await customerToken('s3cret', 'cus_2')
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects everything when API_SECRET is not configured', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer ' }), { ...env, API_SECRET: '' }, ctx)
    expect(res.status).toBe(401)
  })
})

describe('request logging', () => {
  it('does not log query strings', async () => {
    const lines: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')) }
    try {
      await app.fetch(new Request('http://localhost/billing-missing-route?token=deadbeef'), {}, ctx)
    }
    finally {
      console.log = original
    }
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain('deadbeef')
  })
})
