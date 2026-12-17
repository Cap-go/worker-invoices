// Where customer emails go.
//
// DEV_MODE is off unless it is exactly "true". In development mode every
// customer email goes to DEV_EMAIL instead of the customer, and nothing is
// sent when DEV_EMAIL is not set. Emails sent in development mode never carry
// customer link tokens, so a shared test mailbox cannot act for a customer.

export function isDevMode(env: { DEV_MODE?: string } | undefined): boolean {
  return env?.DEV_MODE === 'true'
}

export function resolveRecipient(env: { DEV_MODE?: string; DEV_EMAIL?: string } | undefined, customerEmail: string | null | undefined): string | null {
  if (isDevMode(env)) {
    const devEmail = typeof env?.DEV_EMAIL === 'string' ? env.DEV_EMAIL.trim() : ''
    return devEmail || null
  }
  const email = typeof customerEmail === 'string' ? customerEmail.trim() : ''
  // Anything that is not an address (empty, or an old placeholder such as
  // 'Unknown') means there is no recipient, so nothing is sent.
  return email.includes('@') ? email : null
}

// True only when Stripe says the object does not exist. Network errors, rate
// limits and Stripe outages are not "missing" and should be retried.
export function isStripeMissingResource(error: unknown): boolean {
  const e = error as { statusCode?: number; code?: string; raw?: { code?: string } } | null
  if (!e || typeof e !== 'object') return false
  return e.statusCode === 404 || e.code === 'resource_missing' || e.raw?.code === 'resource_missing'
}

// Development mode without a test mailbox: nothing can be delivered.
export function devDeliveryBlocked(env: { DEV_MODE?: string; DEV_EMAIL?: string } | undefined): boolean {
  return isDevMode(env) && resolveRecipient(env, 'placeholder@example.com') === null
}
