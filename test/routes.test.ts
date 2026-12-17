import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Stripe from 'stripe'
import { signLinkToken, verifyLinkToken } from '../src/auth'

// Stripe, email and the invoice sender are replaced so no request leaves the test.
const stripeActual = await import('../src/stripe')
const invoicesActual = await import('../src/invoices')
const realSendInvoice = invoicesActual.sendInvoice

const charge = (id: string, customer: string | null) => ({
  id, customer, amount: 1000, created: 1_700_000_000, price_string: '$10.00', currency: 'usd',
  description: 'Plan', payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242' } },
})
const company = {
  name: 'Acme', address: '1 Main St', email: 'billing@acme.test', vatId: 'FR123', brandColor: '#4f46e5',
  logo: '', secondaryColor: '#f3f4f6', description: 'Acme',
}

const getChargeData = mock(async (_c: any, id: string): Promise<any> => charge(id, 'cus_1'))
const getCustomerData = mock(async (_c: any, _id: string): Promise<any> => ({ name: 'Jane Customer', email: 'jane@customer.test' }))
const getCompanyInfo = mock(async (_c: any): Promise<any> => company)
const getSubscriptionInfo = mock(async (): Promise<any> => null)
const getCustomerCharges = mock(async (_c: any, _id: string): Promise<any[]> => [charge('ch_1', 'cus_1'), charge('ch_2', 'cus_1')])
const createBillingPortalSession = mock(async (): Promise<string> => 'https://billing.stripe.test/session')
const sendEmail = mock(async (..._args: any[]) => {})
const sendInvoice = mock(async (..._args: any[]) => {})
const getFormattedVatNumber = mock(async (_c: any, v: string): Promise<string> => v)

mock.module('../src/stripe', () => ({ ...stripeActual, getChargeData, getCustomerData, getCompanyInfo, getSubscriptionInfo, getCustomerCharges, createBillingPortalSession, getFormattedVatNumber }))
mock.module('../src/pdf', () => ({ createInvoicePDF: async () => Buffer.from('pdf') }))
mock.module('../src/email', () => ({ sendEmail }))
mock.module('../src/invoices', () => ({ ...invoicesActual, sendInvoice }))

const { default: app } = await import('../src/index')

const env = {
  API_SECRET: 'admin-secret',
  INVOICE_LINK_SECRET: 'link-secret',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
  STRIPE_API_KEY: 'sk_test_unused',
  CF_WORKER_DOMAIN: 'invoices.example.test',
  EMAIL_FROM: 'Billing <billing@example.test>',
  DEV_MODE: 'false',
}

let pending: Promise<unknown>[] = []
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException: () => {} } as any
const settle = async () => { await Promise.all(pending); pending = [] }

function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const sendTokenFor = (customerId: string, chargeId: string, ttl = 600) =>
  signLinkToken(env.INVOICE_LINK_SECRET, { purpose: 'send', customerId, chargeId }, ttl)
const viewTokenFor = (customerId: string, ttl = 600) =>
  signLinkToken(env.INVOICE_LINK_SECRET, { purpose: 'view', customerId }, ttl)

beforeEach(() => {
  pending = []
  for (const m of [getChargeData, getCustomerData, getCompanyInfo, getSubscriptionInfo, getCustomerCharges, createBillingPortalSession, sendEmail, sendInvoice]) {
    m.mockClear()
  }
  getChargeData.mockImplementation(async (_c: any, id: string) => charge(id, 'cus_1'))
  getCustomerData.mockImplementation(async () => ({ name: 'Jane Customer', email: 'jane@customer.test' }))
})

describe('POST /api/send-invoice', () => {
  it('sends with the admin bearer and reads the charge from Stripe once', async () => {
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer admin-secret' }), env, ctx)
    expect(res.status).toBe(200)
    await settle()
    expect(getChargeData).toHaveBeenCalledTimes(1)
    expect(sendInvoice).toHaveBeenCalledTimes(1)
    const args = sendInvoice.mock.calls[0]
    expect(args.slice(1, 3)).toEqual(['cus_1', 'ch_1'])
    expect(args[3]).toMatchObject({ id: 'ch_1', customer: 'cus_1' })
  })

  it('sends with a send token for this charge', async () => {
    const token = await sendTokenFor('cus_1', 'ch_1')
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(200)
    expect(sendInvoice).toHaveBeenCalledTimes(1)
  })

  it('rejects an expired send token', async () => {
    const token = await sendTokenFor('cus_1', 'ch_1', -1)
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(401)
    expect(getChargeData).not.toHaveBeenCalled()
  })

  it('rejects a send token for another charge', async () => {
    const token = await sendTokenFor('cus_1', 'ch_2')
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(401)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('rejects a send token with a bad signature', async () => {
    const token = await sendTokenFor('cus_1', 'ch_1')
    const bad = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a')
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1', token: bad }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('rejects a view token for sending', async () => {
    const token = await viewTokenFor('cus_1')
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1', token }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('returns 404 when Stripe reports the charge missing', async () => {
    getChargeData.mockImplementation(async () => { throw Object.assign(new Error('No such charge'), { statusCode: 404, code: 'resource_missing' }) })
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer admin-secret' }), env, ctx)
    expect(res.status).toBe(404)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('returns 404 when the charge belongs to another customer', async () => {
    getChargeData.mockImplementation(async (_c: any, id: string) => charge(id, 'cus_2'))
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer admin-secret' }), env, ctx)
    expect(res.status).toBe(404)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('returns 502 and sends nothing when Stripe fails', async () => {
    getChargeData.mockImplementation(async () => { throw Object.assign(new Error('connection reset'), { type: 'StripeConnectionError' }) })
    const res = await app.fetch(postJson('/api/send-invoice', { customerId: 'cus_1', chargeId: 'ch_1' }, { Authorization: 'Bearer admin-secret' }), env, ctx)
    expect(res.status).toBe(502)
    expect(sendInvoice).not.toHaveBeenCalled()
  })
})

describe('sendInvoice ownership guard', () => {
  const c = { env, executionCtx: ctx, json: (body: unknown, status?: number) => ({ body, status }) }

  it('sends nothing when the fetched charge belongs to another customer', async () => {
    getChargeData.mockImplementation(async (_c: any, id: string) => charge(id, 'cus_2'))
    await realSendInvoice(c, 'cus_1', 'ch_1')
    expect(getChargeData).toHaveBeenCalledTimes(1)
    expect(getCompanyInfo).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('sends nothing when the charge has no customer', async () => {
    getChargeData.mockImplementation(async (_c: any, id: string) => charge(id, null))
    await realSendInvoice(c, 'cus_1', 'ch_1')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('uses the prefetched charge without reading Stripe again, and still checks it', async () => {
    await realSendInvoice(c, 'cus_1', 'ch_1', charge('ch_1', 'cus_2') as any)
    expect(getChargeData).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('sendInvoice delivery policy (real sender)', () => {
  const ctxFor = (e: Record<string, string>) => ({ env: e, executionCtx: ctx, json: (body: unknown, status?: number) => ({ body, status }) })
  const tagOf = (call: any[]) => call[6]

  it('live: sends to the customer with a tokened billing link and the charge tag', async () => {
    await realSendInvoice(ctxFor(env), 'cus_1', 'ch_1')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const call = sendEmail.mock.calls[0]
    expect(call[2]).toBe('jane@customer.test')
    expect(String(call[4])).toMatch(/billing\/cus_1\?token=/)
    expect(tagOf(call)).toEqual([{ name: 'charge_id', value: 'ch_1' }, { name: 'email_kind', value: 'customer_invoice' }])
  })

  it('development: sends only to DEV_EMAIL and the link carries no token', async () => {
    await realSendInvoice(ctxFor({ ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }), 'cus_1', 'ch_1')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const call = sendEmail.mock.calls[0]
    expect(call[2]).toBe('dev@example.test')
    expect(String(call[4])).toContain('billing/cus_1')
    expect(String(call[4])).not.toContain('token=')
    expect(tagOf(call)).toEqual([{ name: 'charge_id', value: 'ch_1' }, { name: 'email_kind', value: 'dev_invoice' }])
  })

  it('sends nothing when the customer has no email on file', async () => {
    getCustomerData.mockImplementation(async () => ({ name: 'Jane Customer', email: '' }))
    await realSendInvoice(ctxFor(env), 'cus_1', 'ch_1')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('missing legal fields: notifies the company email live and DEV_EMAIL in development, never the customer', async () => {
    getCompanyInfo.mockImplementation(async () => ({ ...company, vatId: '' }))
    try {
      await realSendInvoice(ctxFor(env), 'cus_1', 'ch_1')
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail.mock.calls[0][2]).toBe('billing@acme.test')
      expect(String(sendEmail.mock.calls[0][3])).toContain('Invoice Generation Issue')
      expect(tagOf(sendEmail.mock.calls[0])).toEqual([{ name: 'charge_id', value: 'ch_1' }, { name: 'email_kind', value: 'legal_notice' }])
      sendEmail.mockClear()
      await realSendInvoice(ctxFor({ ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }), 'cus_1', 'ch_1')
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail.mock.calls[0][2]).toBe('dev@example.test')
    } finally {
      getCompanyInfo.mockImplementation(async () => company)
    }
  })
})

describe('GET /billing/:customerId', () => {
  it('shows billing history with a valid view token, with per charge send tokens', async () => {
    const token = await viewTokenFor('cus_1')
    const res = await app.fetch(new Request('http://localhost/billing/cus_1?token=' + token), env, ctx)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('Jane Customer')
    for (const chargeId of ['ch_1', 'ch_2']) {
      const match = new RegExp('chargeId=' + chargeId + '&token=([0-9]+\\.[0-9a-f]{64})').exec(html)
      expect(match).not.toBeNull()
      expect(await verifyLinkToken(match![1], { purpose: 'send', customerId: 'cus_1', chargeId }, env.INVOICE_LINK_SECRET)).toBe(true)
    }
  })

  for (const [label, query] of [
    ['no token (old links)', ''],
    ['the earlier unsigned token format', '?token=' + 'a'.repeat(64)],
    ['a bad signature', '?token=9999999999.' + 'b'.repeat(64)],
  ] as const) {
    it('offers a fresh link and shows no customer data for ' + label, async () => {
      const res = await app.fetch(new Request('http://localhost/billing/cus_1' + query), env, ctx)
      expect(res.status).toBe(401)
      const html = await res.text()
      expect(html).toContain('/api/request-fresh-link?customerId=cus_1')
      expect(html).not.toContain('Jane Customer')
      expect(getCustomerData).not.toHaveBeenCalled()
      expect(getCustomerCharges).not.toHaveBeenCalled()
    })
  }

  it('rejects an expired view token', async () => {
    const token = await viewTokenFor('cus_1', -1)
    const res = await app.fetch(new Request('http://localhost/billing/cus_1?token=' + token), env, ctx)
    expect(res.status).toBe(401)
    expect(getCustomerData).not.toHaveBeenCalled()
  })

  it('rejects a view token for another customer', async () => {
    const token = await viewTokenFor('cus_2')
    const res = await app.fetch(new Request('http://localhost/billing/cus_1?token=' + token), env, ctx)
    expect(res.status).toBe(401)
  })

  it('does not echo an invalid customer id', async () => {
    const res = await app.fetch(new Request('http://localhost/billing/' + encodeURIComponent('<b>x</b>')), env, ctx)
    expect(res.status).toBe(401)
    const html = await res.text()
    expect(html).not.toContain('<b>x</b>')
    expect(html).not.toContain('request-fresh-link')
  })
})

describe('POST /api/request-billing-link', () => {
  it('is not served over GET anymore', async () => {
    const res = await app.fetch(new Request('http://localhost/api/request-billing-link?customerId=cus_1'), env, ctx)
    expect(res.status).toBe(404)
  })

  it('rejects a request without a token', async () => {
    const res = await app.fetch(postJson('/api/request-billing-link', { customerId: 'cus_1' }), env, ctx)
    expect(res.status).toBe(401)
    expect(createBillingPortalSession).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('rejects a view token for another customer', async () => {
    const token = await viewTokenFor('cus_2')
    const res = await app.fetch(postJson('/api/request-billing-link', { customerId: 'cus_1', token }), env, ctx)
    expect(res.status).toBe(401)
  })

  it('sends the portal link to the customer with a valid view token', async () => {
    const token = await viewTokenFor('cus_1')
    const res = await app.fetch(postJson('/api/request-billing-link', { customerId: 'cus_1', token }), env, ctx)
    expect(res.status).toBe(200)
    expect(createBillingPortalSession).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][2]).toBe('jane@customer.test')
  })

  it('in DEV_MODE creates no portal session and sends only the plain billing link to DEV_EMAIL', async () => {
    const token = await viewTokenFor('cus_1')
    const res = await app.fetch(postJson('/api/request-billing-link', { customerId: 'cus_1', token }), { ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }, ctx)
    expect(res.status).toBe(200)
    expect(createBillingPortalSession).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][2]).toBe('dev@example.test')
    const html = String(sendEmail.mock.calls[0][4])
    expect(html).not.toContain('billing.stripe.test')
    expect(html).not.toContain('token=')
    expect(html).toContain('https://invoices.example.test/billing/cus_1')
  })
})

describe('POST /api/request-fresh-link', () => {
  it('emails a fresh tokened link to the address on file', async () => {
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), env, ctx)
    expect(res.status).toBe(202)
    await settle()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [, , to, , html] = sendEmail.mock.calls[0]
    expect(to).toBe('jane@customer.test')
    const token = /billing\/cus_1\?token=([0-9]+\.[0-9a-f]{64})/.exec(html)
    expect(token).not.toBeNull()
    expect(await verifyLinkToken(token![1], { purpose: 'view', customerId: 'cus_1' }, env.INVOICE_LINK_SECRET)).toBe(true)
  })

  it('answers the same for an unknown customer and sends nothing', async () => {
    getCustomerData.mockImplementation(async () => { throw Object.assign(new Error('No such customer'), { statusCode: 404 }) })
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_unknown' }), env, ctx)
    expect(res.status).toBe(202)
    await settle()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('in DEV_MODE sends to DEV_EMAIL with no token', async () => {
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), { ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }, ctx)
    expect(res.status).toBe(202)
    await settle()
    const [, , to, , html] = sendEmail.mock.calls[0]
    expect(to).toBe('dev@example.test')
    expect(html).not.toContain('token=')
  })

  it('sends nothing when the customer has no email on file', async () => {
    getCustomerData.mockImplementation(async () => ({ name: 'Jane Customer', email: '' }))
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), env, ctx)
    expect(res.status).toBe(202)
    await settle()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('never sends to the old Unknown placeholder', async () => {
    getCustomerData.mockImplementation(async () => ({ name: 'Jane Customer', email: 'Unknown' }))
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), env, ctx)
    expect(res.status).toBe(202)
    await settle()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('sends nothing outside DEV_MODE without INVOICE_LINK_SECRET, since the link could not open the page', async () => {
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), { ...env, INVOICE_LINK_SECRET: '' }, ctx)
    expect(res.status).toBe(202)
    await settle()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('promises 30 days only for a tokened link', async () => {
    await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), env, ctx)
    await settle()
    expect(String(sendEmail.mock.calls[0][4])).toContain('valid for 30 days')
    sendEmail.mockClear()
    await app.fetch(postJson('/api/request-fresh-link', { customerId: 'cus_1' }), { ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }, ctx)
    await settle()
    const html = String(sendEmail.mock.calls[0][4])
    expect(html).not.toContain('30 days')
    expect(html).toContain('carries no token')
  })

  it('rejects an invalid customer id', async () => {
    const res = await app.fetch(postJson('/api/request-fresh-link', { customerId: '<x>' }), env, ctx)
    expect(res.status).toBe(400)
  })
})

describe('POST /webhook/stripe', () => {
  const event = (type: string) => JSON.stringify({
    id: 'evt_1', object: 'event', type,
    data: { object: { id: 'ch_1', object: 'charge', customer: 'cus_1' } },
  })
  const signed = async (payload: string, secret = env.STRIPE_WEBHOOK_SECRET) => new Request('http://localhost/webhook/stripe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, cryptoProvider: Stripe.createSubtleCryptoProvider() }) },
    body: payload,
  })

  it('sends the invoice for a signed charge.succeeded event', async () => {
    const res = await app.fetch(await signed(event('charge.succeeded')), env, ctx)
    expect(res.status).toBe(200)
    expect(sendInvoice).toHaveBeenCalledTimes(1)
    expect(sendInvoice.mock.calls[0].slice(1, 3)).toEqual(['cus_1', 'ch_1'])
  })

  it('acknowledges and sends nothing in DEV_MODE without DEV_EMAIL, so no later redelivery can reach a customer', async () => {
    const res = await app.fetch(await signed(event('charge.succeeded')), { ...env, DEV_MODE: 'true', DEV_EMAIL: '' }, ctx)
    expect(res.status).toBe(200)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('sends in DEV_MODE when DEV_EMAIL is set', async () => {
    const res = await app.fetch(await signed(event('charge.succeeded')), { ...env, DEV_MODE: 'true', DEV_EMAIL: 'dev@example.test' }, ctx)
    expect(res.status).toBe(200)
    expect(sendInvoice).toHaveBeenCalledTimes(1)
  })

  it('logs a failed background send with the charge ID', async () => {
    sendInvoice.mockImplementationOnce(async () => { throw Object.assign(new Error('rate limited'), { type: 'rate_limit_exceeded' }) })
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => { errors.push(args) }
    try {
      const res = await app.fetch(await signed(event('charge.succeeded')), env, ctx)
      expect(res.status).toBe(200)
      await settle()
    } finally {
      console.error = original
    }
    expect(errors).toContainEqual(['Invoice send failed for charge ch_1:', 'rate_limit_exceeded'])
  })

  it('accepts other signed events without sending', async () => {
    const res = await app.fetch(await signed(event('customer.updated')), env, ctx)
    expect(res.status).toBe(200)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('rejects a missing signature with 400', async () => {
    const res = await app.fetch(new Request('http://localhost/webhook/stripe', { method: 'POST', body: event('charge.succeeded') }), env, ctx)
    expect(res.status).toBe(400)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('rejects a signature made with another secret with 400', async () => {
    const res = await app.fetch(await signed(event('charge.succeeded'), 'whsec_other'), env, ctx)
    expect(res.status).toBe(400)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('rejects a tampered body with 400', async () => {
    const req = await signed(event('charge.succeeded'))
    const tampered = new Request(req.url, { method: 'POST', headers: req.headers, body: event('charge.succeeded').replace('cus_1', 'cus_2') })
    const res = await app.fetch(tampered, env, ctx)
    expect(res.status).toBe(400)
    expect(sendInvoice).not.toHaveBeenCalled()
  })

  it('rejects a garbage signature header with 400', async () => {
    const res = await app.fetch(new Request('http://localhost/webhook/stripe', { method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=deadbeef' }, body: event('charge.succeeded') }), env, ctx)
    expect(res.status).toBe(400)
  })

  it('fails closed when STRIPE_WEBHOOK_SECRET is not set', async () => {
    const res = await app.fetch(await signed(event('charge.succeeded')), { ...env, STRIPE_WEBHOOK_SECRET: '' }, ctx)
    expect(res.status).toBe(500)
    expect(sendInvoice).not.toHaveBeenCalled()
  })
})
