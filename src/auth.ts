// Auth helpers for the invoice API.
// API_SECRET is a Wrangler secret. When it is missing, every protected request is rejected.

const encoder = new TextEncoder()

export function timingSafeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  }
  return diff === 0
}

function hasSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && secret.length > 0
}

// Per customer token used in billing links, so a link only works for its own customer.
export async function customerToken(secret: string, customerId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode('customer:' + customerId))
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('')
}

export function isAdminRequest(authHeader: string | null | undefined, secret: string | null | undefined): boolean {
  if (!hasSecret(secret) || typeof authHeader !== 'string') {
    return false
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
  if (!match) {
    return false
  }
  return timingSafeEqual(match[1], secret)
}

export async function isCustomerTokenValid(token: unknown, customerId: string, secret: string | null | undefined): Promise<boolean> {
  if (!hasSecret(secret) || typeof token !== 'string' || token.length === 0 || !customerId) {
    return false
  }
  return timingSafeEqual(token, await customerToken(secret, customerId))
}

// Admin bearer token, or a customer token bound to this exact customer.
export async function canActForCustomer(opts: {
  authHeader: string | null | undefined
  token: unknown
  customerId: string
  secret: string | null | undefined
}): Promise<boolean> {
  if (isAdminRequest(opts.authHeader, opts.secret)) {
    return true
  }
  return isCustomerTokenValid(opts.token, opts.customerId, opts.secret)
}

export function chargeBelongsToCustomer(charge: { customer?: string | null } | null | undefined, customerId: string): boolean {
  return !!charge && typeof charge.customer === 'string' && charge.customer.length > 0 && charge.customer === customerId
}

export async function billingUrl(c: any, customerId: string, opts: { withToken?: boolean } = {}): Promise<string> {
  const base = 'https://' + c.env.CF_WORKER_DOMAIN + '/billing/' + customerId
  if (opts.withToken === false || !hasSecret(c.env.API_SECRET)) {
    return base
  }
  return base + '?token=' + await customerToken(c.env.API_SECRET, customerId)
}
