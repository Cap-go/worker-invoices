import { Hono } from 'hono';
import { logger } from 'hono/logger'
import Stripe from 'stripe';
import { sendInvoice } from './invoices';
import { home } from './home';
import { billing, requestBillingLink, requestFreshLink } from './billing';
import { webhookInit } from './webhook';
import { canAct, chargeBelongsToCustomer, isStripeId } from './auth';
import { getChargeData, ChargeData } from './stripe';
import { devDeliveryBlocked, isStripeMissingResource } from './delivery';
import { toJsonObject } from './utils';

export type Bindings = {
  STRIPE_API_KEY: string;
  STRIPE_WEBHOOK_SECRET?: string;
  RESEND_API_KEY: string;
  CF_WORKER_DOMAIN: string;
  DEV_MODE: string;
  DEV_EMAIL?: string;
  EMAIL_FROM: string;
  API_SECRET?: string;
  INVOICE_LINK_SECRET?: string;
}

const app = new Hono<{ Bindings: Bindings }>();

// Log method and path only: billing links carry a customer token in the query string.
app.use('*', logger((message: string, ...rest: string[]) => console.log(message.replace(/\?\S*/g, ''), ...rest)));

// API endpoint for sending invoices manually
app.post('/api/send-invoice', async (c) => {
  try {
    // Malformed or non-object JSON becomes an empty body and gets the 400 below.
    const { customerId, chargeId, token } = toJsonObject(await c.req.json().catch(() => null));
    
    if (!isStripeId(customerId)) {
      return c.json({ error: 'Customer ID is required' }, 400 as any);
    }
    if (!isStripeId(chargeId)) {
      return c.json({ error: 'Charge ID is required' }, 400 as any);
    }

    // Admin bearer token (API_SECRET), or a send token (INVOICE_LINK_SECRET) bound to this customer and charge.
    const allowed = await canAct({
      authHeader: c.req.header('Authorization'),
      token,
      scope: { purpose: 'send', customerId, chargeId },
      env: c.env,
    });
    if (!allowed) {
      return c.json({ error: 'Unauthorized' }, 401 as any);
    }

    if (devDeliveryBlocked(c.env)) {
      return c.json({ error: 'Email delivery is not configured' }, 503 as any);
    }

    // The charge is fetched once here and handed to sendInvoice, so a Stripe
    // failure is reported to the caller instead of a 200 with nothing sent.
    let charge: ChargeData | null;
    try {
      charge = await getChargeData(c, chargeId);
    } catch (error) {
      if (!isStripeMissingResource(error)) {
        // Stripe could not be reached or failed: the charge may exist, so let the caller retry.
        console.error('Charge lookup failed', (error as { type?: string })?.type ?? 'unknown');
        return c.json({ error: 'Could not verify the charge, try again later' }, 502 as any);
      }
      charge = null;
    }
    if (!charge || !chargeBelongsToCustomer(charge, customerId)) {
      return c.json({ error: 'Charge not found' }, 404 as any);
    }

    c.executionCtx.waitUntil(
      sendInvoice(c, customerId, chargeId, charge).catch((error) => logSendFailure(chargeId, error))
    )

    return c.json({ message: 'Invoice sent successfully' }, 200 as any);
  } catch (error) {
    console.error('Error processing manual invoice:', error);
    return c.json({ error: 'Internal server error' }, 500 as any);
  }
});

// Homepage to explain API usage, portal, webhook configuration, and status
app.get('/', home);

// Billing history for a customer. Needs a view token, otherwise offers a fresh link.
app.get('/billing/:customerId', billing);

// Emails a Stripe billing portal link. Needs the admin bearer or a view token.
app.post('/api/request-billing-link', requestBillingLink);

// Emails a fresh billing link to the address on file. Public, shows no data.
app.post('/api/request-fresh-link', requestFreshLink);

// Background sends report their failure with the charge ID, so each recovered
// charge can be checked in the Worker logs.
function logSendFailure(chargeId: string, error: unknown) {
  const e = error as { type?: string; message?: string } | null
  console.error(`Invoice send failed for charge ${chargeId}:`, e?.type ?? e?.message ?? 'unknown')
}

const webhookCryptoProvider = Stripe.createSubtleCryptoProvider();

// Webhook endpoint for Stripe to auto-send invoices after a successful charge.
// Every event must carry a valid Stripe-Signature for STRIPE_WEBHOOK_SECRET.
app.post('/webhook/stripe', async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error('STRIPE_WEBHOOK_SECRET is not set, rejecting webhook');
    return c.json({ error: 'Webhook signing secret is not configured' }, 500 as any);
  }
  const signature = c.req.header('Stripe-Signature');
  if (!signature) {
    return c.json({ error: 'Missing Stripe signature' }, 400 as any);
  }

  let event: Stripe.Event;
  try {
    const rawBody = await c.req.text();
    event = await Stripe.webhooks.constructEventAsync(rawBody, signature, secret, undefined, webhookCryptoProvider);
  } catch (error) {
    console.error('Invalid Stripe webhook signature');
    return c.json({ error: 'Invalid Stripe signature' }, 400 as any);
  }

  try {
    console.log('Webhook received:', event.type);
    
    if (event.type === 'charge.succeeded') {
      const charge = event.data.object;
      const customerId = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id;
      const chargeId = charge.id;
      
      if (customerId && chargeId) {
        // Development mode without a test mailbox: acknowledge and send nothing.
        // A non-2xx here would make Stripe redeliver the event later, possibly
        // after DEV_MODE is turned off, and the customer would then get a test
        // period invoice with a signed link. Such charges are recovered by hand
        // (see README) from their exact charge ID.
        if (devDeliveryBlocked(c.env)) {
          console.log(`DEV_MODE is on but DEV_EMAIL is not set, not sending invoice for charge ${chargeId}`);
          return c.json({ message: 'Development mode without DEV_EMAIL, invoice not sent' }, 200 as any);
        }
        c.executionCtx.waitUntil(
          sendInvoice(c, customerId, chargeId).catch((error) => logSendFailure(chargeId, error))
        )

        return c.json({ message: 'Invoice sent successfully' }, 200 as any);
      } else {
        console.log('No customer ID or charge ID found in charge:', charge.id);
        return c.json({ message: 'No customer ID or charge ID found' }, 200 as any);
      }
    }
    
    return c.json({ message: 'Webhook processed' }, 200 as any);
  } catch (error) {
    console.error('Error processing webhook:', error);
    return c.json({ error: 'Internal server error' }, 500 as any);
  }
});

// Scheduled task to check and add Stripe webhook if not present
export default {
  scheduled: webhookInit,
  fetch: app.fetch,
};
