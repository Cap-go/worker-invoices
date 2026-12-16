import { Hono } from 'hono';
import { logger } from 'hono/logger'
import { sendInvoice } from './invoices';
import { home } from './home';
import { billing, requestBillingLink } from './billing';
import { webhookInit } from './webhook';
import { canActForCustomer, chargeBelongsToCustomer } from './auth';
import { getChargeData } from './stripe';
import { devDeliveryBlocked, isStripeMissingResource } from './delivery';

const app = new Hono<{ 
  Bindings: { 
    STRIPE_API_KEY: string; 
    RESEND_API_KEY: string; 
    CF_WORKER_DOMAIN: string; 
    DEV_MODE: string;
    DEV_EMAIL?: string;
    EMAIL_FROM: string;
    API_SECRET: string;
  }
}>();

// Log method and path only: billing links carry a customer token in the query string.
app.use('*', logger((message: string, ...rest: string[]) => console.log(message.replace(/\?\S*/g, ''), ...rest)));

// API endpoint for sending invoices manually
app.post('/api/send-invoice', async (c) => {
  try {
    const { customerId, chargeId, token } = await c.req.json();
    
    if (!customerId || typeof customerId !== 'string') {
      return c.json({ error: 'Customer ID is required' }, 400 as any);
    }
    if (!chargeId || typeof chargeId !== 'string') {
      return c.json({ error: 'Charge ID is required' }, 400 as any);
    }

    // Admin bearer token (API_SECRET) or a billing link token bound to this customer.
    const allowed = await canActForCustomer({
      authHeader: c.req.header('Authorization'),
      token,
      customerId,
      secret: c.env.API_SECRET,
    });
    if (!allowed) {
      return c.json({ error: 'Unauthorized' }, 401 as any);
    }

    if (devDeliveryBlocked(c.env)) {
      return c.json({ error: 'Email delivery is not configured' }, 503 as any);
    }

    let charge;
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
    if (!chargeBelongsToCustomer(charge, customerId)) {
      return c.json({ error: 'Charge not found' }, 404 as any);
    }

    c.executionCtx.waitUntil(
      sendInvoice(c, customerId, chargeId)
    )

    return c.json({ message: 'Invoice sent successfully' }, 200 as any);
  } catch (error) {
    console.error('Error processing manual invoice:', error);
    return c.json({ error: 'Internal server error' }, 500 as any);
  }
});

// Homepage to explain API usage, portal, webhook configuration, and status
app.get('/', home);

// Homepage to list past charges for a customer
app.get('/billing/:customerId', billing);

// Endpoint to request a billing link via email
app.get('/api/request-billing-link', requestBillingLink);

// Webhook endpoint for Stripe to auto-send invoices after a successful charge
app.post('/webhook/stripe', async (c) => {
  try {
    const body = await c.req.json();
    
    // Verify webhook signature (in a real implementation, use Stripe's webhook signature verification)
    console.log('Webhook received:', body.type);
    
    if (body.type === 'charge.succeeded') {
      const charge = body.data.object;
      const customerId = charge.customer;
      const chargeId = charge.id;
      
      if (customerId && chargeId) {
        c.executionCtx.waitUntil(
          sendInvoice(c, customerId, chargeId)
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
