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

describe('email delivery', () => {
  it('sends to the customer unless DEV_MODE is exactly true', async () => {
    const { resolveRecipient, isDevMode } = await import('../src/delivery')
    expect(isDevMode(undefined)).toBe(false)
    expect(isDevMode({ DEV_MODE: 'false' })).toBe(false)
    expect(isDevMode({ DEV_MODE: 'TRUE' })).toBe(false)
    expect(resolveRecipient({}, 'customer@example.com')).toBe('customer@example.com')
    expect(resolveRecipient({ DEV_MODE: 'false', DEV_EMAIL: 'dev@example.com' }, 'customer@example.com')).toBe('customer@example.com')
  })

  it('in DEV_MODE sends only to DEV_EMAIL, and nowhere when it is unset', async () => {
    const { resolveRecipient } = await import('../src/delivery')
    expect(resolveRecipient({ DEV_MODE: 'true', DEV_EMAIL: 'dev@example.com' }, 'customer@example.com')).toBe('dev@example.com')
    expect(resolveRecipient({ DEV_MODE: 'true' }, 'customer@example.com')).toBeNull()
    expect(resolveRecipient({ DEV_MODE: 'true', DEV_EMAIL: '  ' }, 'customer@example.com')).toBeNull()
  })

  it('keeps the customer token out of links when asked', async () => {
    const { billingUrl } = await import('../src/auth')
    const c = { env: { CF_WORKER_DOMAIN: 'invoices.example.com', API_SECRET: 's3cret' } }
    expect(await billingUrl(c, 'cus_1')).toContain('?token=')
    expect(await billingUrl(c, 'cus_1', { withToken: false })).toBe('https://invoices.example.com/billing/cus_1')
  })

  it('treats only a missing Stripe object as not found', async () => {
    const { isStripeMissingResource } = await import('../src/delivery')
    expect(isStripeMissingResource({ statusCode: 404, code: 'resource_missing' })).toBe(true)
    expect(isStripeMissingResource({ raw: { code: 'resource_missing' } })).toBe(true)
    expect(isStripeMissingResource({ statusCode: 500 })).toBe(false)
    expect(isStripeMissingResource({ type: 'StripeConnectionError' })).toBe(false)
    expect(isStripeMissingResource(new Error('network down'))).toBe(false)
    expect(isStripeMissingResource(null)).toBe(false)
  })
})

describe('development delivery guard', () => {
  it('blocks only DEV_MODE without DEV_EMAIL', async () => {
    const { devDeliveryBlocked } = await import('../src/delivery')
    expect(devDeliveryBlocked({ DEV_MODE: 'true' })).toBe(true)
    expect(devDeliveryBlocked({ DEV_MODE: 'true', DEV_EMAIL: 'dev@example.com' })).toBe(false)
    expect(devDeliveryBlocked({ DEV_MODE: 'false' })).toBe(false)
    expect(devDeliveryBlocked(undefined)).toBe(false)
  })
})
