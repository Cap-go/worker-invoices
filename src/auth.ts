// Auth helpers for the invoice API.
//
// Two separate secrets:
// - API_SECRET is the admin bearer token for the manual send API.
// - INVOICE_LINK_SECRET signs the links and buttons customers get. It is never
//   used as a bearer token, so a leaked link cannot become admin access.
// When a secret is missing, everything that depends on it is rejected.

const encoder = new TextEncoder()

export const VIEW_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60
export const SEND_TOKEN_TTL_SECONDS = 24 * 60 * 60

// Stripe ids are letters, digits and underscores. Anything else is rejected
// before it reaches a signature, a Stripe call or an HTML page.
const STRIPE_ID = /^[A-Za-z0-9_]{1,255}$/

export function isStripeId(value: unknown): value is string {
  return typeof value === 'string' && STRIPE_ID.test(value)
}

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

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('')
}

// A view token opens the billing page of one customer. A send token sends the
// invoice of one charge of one customer. Both expire.
export type LinkScope =
  | { purpose: 'view'; customerId: string }
  | { purpose: 'send'; customerId: string; chargeId: string }

function scopeMessage(scope: LinkScope, exp: number): string {
  const chargeId = scope.purpose === 'send' ? scope.chargeId : ''
  return ['v1', scope.purpose, scope.customerId, chargeId, String(exp)].join('|')
}

function scopeIsValid(scope: LinkScope): boolean {
  if (!isStripeId(scope.customerId)) return false
  return scope.purpose === 'view' || isStripeId(scope.chargeId)
}

// Token format: "<expiry unix seconds>.<hex HMAC-SHA256>".
export async function signLinkToken(secret: string, scope: LinkScope, ttlSeconds: number, now = nowSeconds()): Promise<string> {
  if (!hasSecret(secret)) throw new Error('INVOICE_LINK_SECRET is not set')
  if (!scopeIsValid(scope)) throw new Error('Invalid link scope')
  const exp = now + ttlSeconds
  return exp + '.' + await hmacHex(secret, scopeMessage(scope, exp))
}

export async function verifyLinkToken(token: unknown, scope: LinkScope, secret: string | null | undefined, now = nowSeconds()): Promise<boolean> {
  if (!hasSecret(secret) || typeof token !== 'string' || !scopeIsValid(scope)) {
    return false
  }
  const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token)
  if (!match) {
    return false
  }
  const exp = Number(match[1])
  if (!Number.isSafeInteger(exp) || exp <= now) {
    return false
  }
  return timingSafeEqual(match[2], await hmacHex(secret, scopeMessage(scope, exp)))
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

// Admin bearer token (API_SECRET), or a link token (INVOICE_LINK_SECRET) for this exact scope.
export async function canAct(opts: {
  authHeader: string | null | undefined
  token: unknown
  scope: LinkScope
  env: { API_SECRET?: string; INVOICE_LINK_SECRET?: string }
}): Promise<boolean> {
  if (isAdminRequest(opts.authHeader, opts.env.API_SECRET)) {
    return true
  }
  return verifyLinkToken(opts.token, opts.scope, opts.env.INVOICE_LINK_SECRET)
}

export function chargeBelongsToCustomer(charge: { customer?: string | null } | null | undefined, customerId: string): boolean {
  return !!charge && typeof charge.customer === 'string' && charge.customer.length > 0 && charge.customer === customerId
}

// Billing page link. It carries a view token unless withToken is false (development
// mode mail) or INVOICE_LINK_SECRET is unset; the page then offers to email a fresh link.
export async function billingUrl(c: any, customerId: string, opts: { withToken?: boolean } = {}): Promise<string> {
  const base = 'https://' + c.env.CF_WORKER_DOMAIN + '/billing/' + encodeURIComponent(customerId)
  if (opts.withToken === false || !hasSecret(c.env.INVOICE_LINK_SECRET) || !isStripeId(customerId)) {
    return base
  }
  return base + '?token=' + await signLinkToken(c.env.INVOICE_LINK_SECRET, { purpose: 'view', customerId }, VIEW_TOKEN_TTL_SECONDS)
}

export async function sendToken(c: any, customerId: string, chargeId: string): Promise<string | null> {
  if (!hasSecret(c.env.INVOICE_LINK_SECRET) || !isStripeId(customerId) || !isStripeId(chargeId)) {
    return null
  }
  return signLinkToken(c.env.INVOICE_LINK_SECRET, { purpose: 'send', customerId, chargeId }, SEND_TOKEN_TTL_SECONDS)
}
