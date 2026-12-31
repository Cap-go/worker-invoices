import { describe, expect, it } from 'bun:test'
import app from '../src/index'
import { canAct, chargeBelongsToCustomer, isAdminRequest, isStripeId, signLinkToken, verifyLinkToken } from '../src/auth'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any
const NOW = 1_800_000_000

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/send-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('auth helpers', () => {
  it('fails closed when the secrets are unset', async () => {
    expect(isAdminRequest('Bearer anything', undefined)).toBe(false)
    expect(isAdminRequest('Bearer ', '')).toBe(false)
    expect(await verifyLinkToken('1.abc', { purpose: 'view', customerId: 'cus_1' }, undefined)).toBe(false)
    expect(await canAct({ authHeader: 'Bearer x', token: 'x', scope: { purpose: 'view', customerId: 'cus_1' }, env: { API_SECRET: '', INVOICE_LINK_SECRET: '' } })).toBe(false)
  })

  it('accepts only the exact bearer secret', () => {
    expect(isAdminRequest('Bearer s3cret', 's3cret')).toBe(true)
    expect(isAdminRequest('bearer s3cret', 's3cret')).toBe(true)
    expect(isAdminRequest('s3cret', 's3cret')).toBe(false)
    expect(isAdminRequest('Bearer s3cre', 's3cret')).toBe(false)
    expect(isAdminRequest(undefined, 's3cret')).toBe(false)
  })

  it('checks charge ownership', () => {
    expect(chargeBelongsToCustomer({ customer: 'cus_1' }, 'cus_1')).toBe(true)
    expect(chargeBelongsToCustomer({ customer: 'cus_2' }, 'cus_1')).toBe(false)
    expect(chargeBelongsToCustomer({ customer: null }, 'cus_1')).toBe(false)
    expect(chargeBelongsToCustomer(null, 'cus_1')).toBe(false)
  })

  it('accepts only Stripe style ids', () => {
    expect(isStripeId('cus_Abc123')).toBe(true)
    expect(isStripeId('ch_3Abc')).toBe(true)
    expect(isStripeId('')).toBe(false)
    expect(isStripeId('cus_1|send')).toBe(false)
    expect(isStripeId('<script>')).toBe(false)
    expect(isStripeId(42)).toBe(false)
  })
})

describe('link tokens', () => {
  const secret = 'link-secret'
  const send = { purpose: 'send', customerId: 'cus_1', chargeId: 'ch_1' } as const

  it('accepts a token for its own scope before it expires', async () => {
    const token = await signLinkToken(secret, send, 60, NOW)
    expect(token).toMatch(/^\d+\.[0-9a-f]{64}$/)
    expect(await verifyLinkToken(token, send, secret, NOW + 59)).toBe(true)
  })

  it('rejects an expired token', async () => {
    const token = await signLinkToken(secret, send, 60, NOW)
    expect(await verifyLinkToken(token, send, secret, NOW + 60)).toBe(false)
    expect(await verifyLinkToken(token, send, secret, NOW + 3600)).toBe(false)
  })

  it('binds a send token to one charge and one customer', async () => {
    const token = await signLinkToken(secret, send, 60, NOW)
    expect(await verifyLinkToken(token, { ...send, chargeId: 'ch_2' }, secret, NOW)).toBe(false)
    expect(await verifyLinkToken(token, { ...send, customerId: 'cus_2' }, secret, NOW)).toBe(false)
    expect(await verifyLinkToken(token, { purpose: 'view', customerId: 'cus_1' }, secret, NOW)).toBe(false)
  })

  it('rejects a bad signature, another key, a moved expiry and junk', async () => {
    const token = await signLinkToken(secret, send, 60, NOW)
    const [exp, sig] = token.split('.')
    const flipped = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0')
    expect(await verifyLinkToken(exp + '.' + flipped, send, secret, NOW)).toBe(false)
    expect(await verifyLinkToken(token, send, 'other-secret', NOW)).toBe(false)
    expect(await verifyLinkToken(String(Number(exp) + 3600) + '.' + sig, send, secret, NOW)).toBe(false)
    expect(await verifyLinkToken('deadbeef', send, secret, NOW)).toBe(false)
    expect(await verifyLinkToken(undefined, send, secret, NOW)).toBe(false)
  })

  it('does not accept the admin secret as the link key', async () => {
    const token = await signLinkToken('admin-secret', send, 60)
    expect(await canAct({ authHeader: undefined, token, scope: send, env: { API_SECRET: 'admin-secret', INVOICE_LINK_SECRET: secret } })).toBe(false)
  })
})

describe('POST /api/send-invoice auth', () => {
  const env = { API_SECRET: 's3cret', INVOICE_LINK_SECRET: 'link-secret', STRIPE_API_KEY: 'sk_test_unused', CF_WORKER_DOMAIN: 'example.test' }

  it('rejects requests without credentials', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1' }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects a token issued for another customer', async () => {
    const token = await signLinkToken('link-secret', { purpose: 'send', customerId: 'cus_2', chargeId: 'ch_1' }, 60)
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects the link secret used as a bearer token', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer link-secret' }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects everything when the secrets are not configured', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer ' }), { ...env, API_SECRET: '', INVOICE_LINK_SECRET: '' }, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects ids that are not Stripe ids', async () => {
    const res = await app.fetch(post({ customerId: 'cus_1|x', chargeId: 'ch_1' }, { Authorization: 'Bearer s3cret' }), env, ctx)
    expect(res.status).toBe(400)
  })

  it('rejects bodies that are not JSON objects', async () => {
    for (const body of ['', '{not json', 'null', '42', '"cus_1"', '[]']) {
      const req = new Request('http://localhost/api/send-invoice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer s3cret' },
        body,
      })
      const res = await app.fetch(req, env, ctx)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'Customer ID is required' })
    }
  })

  it('rejects fields of the wrong type', async () => {
    const admin = { Authorization: 'Bearer s3cret' }
    expect((await app.fetch(post({ customerId: 42, chargeId: 'ch_1' }, admin), env, ctx)).status).toBe(400)
    expect((await app.fetch(post({ customerId: 'cus_1', chargeId: ['ch_1'] }, admin), env, ctx)).status).toBe(400)
    expect((await app.fetch(post({ customerId: 'cus_1', chargeId: 'ch_1', token: { a: 1 } }), env, ctx)).status).toBe(401)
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

  it('outside DEV_MODE treats a missing or placeholder email as no recipient', async () => {
    const { resolveRecipient } = await import('../src/delivery')
    expect(resolveRecipient({ DEV_MODE: 'false' }, '')).toBeNull()
    expect(resolveRecipient({ DEV_MODE: 'false' }, 'Unknown')).toBeNull()
    expect(resolveRecipient({ DEV_MODE: 'false' }, null)).toBeNull()
    expect(resolveRecipient({ DEV_MODE: 'false' }, ' jane@example.com ')).toBe('jane@example.com')
  })

  it('in DEV_MODE sends only to DEV_EMAIL, and nowhere when it is unset', async () => {
    const { resolveRecipient } = await import('../src/delivery')
    expect(resolveRecipient({ DEV_MODE: 'true', DEV_EMAIL: 'dev@example.com' }, 'customer@example.com')).toBe('dev@example.com')
    expect(resolveRecipient({ DEV_MODE: 'true' }, 'customer@example.com')).toBeNull()
    expect(resolveRecipient({ DEV_MODE: 'true', DEV_EMAIL: '  ' }, 'customer@example.com')).toBeNull()
  })

  it('signs billing links with INVOICE_LINK_SECRET and keeps the token out when asked', async () => {
    const { billingUrl } = await import('../src/auth')
    const c = { env: { CF_WORKER_DOMAIN: 'invoices.example.com', API_SECRET: 's3cret', INVOICE_LINK_SECRET: 'link-secret' } }
    const url = new URL(await billingUrl(c, 'cus_1'))
    expect(await verifyLinkToken(url.searchParams.get('token'), { purpose: 'view', customerId: 'cus_1' }, 'link-secret')).toBe(true)
    expect(await billingUrl(c, 'cus_1', { withToken: false })).toBe('https://invoices.example.com/billing/cus_1')
    expect(await billingUrl({ env: { ...c.env, INVOICE_LINK_SECRET: '' } }, 'cus_1')).toBe('https://invoices.example.com/billing/cus_1')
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
