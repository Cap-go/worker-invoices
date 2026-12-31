import { sendEmail } from './email';
import { billingUrl as buildBillingUrl, canAct, isStripeId, sendToken, verifyLinkToken } from './auth';
import { isDevMode, resolveRecipient } from './delivery';
import { maskEmail as maskEmailUtil, renderHtml } from './utils';
import { getCustomerData, getCustomerCharges, createBillingPortalSession, getCompanyInfo, getSubscriptionInfo, CompanyInfo, CustomerData, SubscriptionInfo } from './stripe';

export const billing = async (c: any) => {
  try {
    const customerId = c.req.param('customerId');
    // The page needs a valid, unexpired view token for this customer. Old links
    // (no token, or the earlier unsigned format) get a page that shows no
    // customer data and offers to email a fresh link to the address on file.
    const rawToken = c.req.query('token');
    if (!isStripeId(customerId) || !await verifyLinkToken(rawToken, { purpose: 'view', customerId }, c.env.INVOICE_LINK_SECRET)) {
      return c.html(freshLinkPage(c, isStripeId(customerId) ? customerId : null), 401 as any);
    }
    // Verified token: "<digits>.<hex>", safe to put back in the page.
    const viewToken = rawToken as string;
    
    // Fetch customer data, company info, subscription, and charges in parallel
    const [customerData, companyInfo, subscriptionInfo, charges] = await Promise.all([
      getCustomerData(c, customerId),
      getCompanyInfo(c),
      getSubscriptionInfo(c, customerId),
      getCustomerCharges(c, customerId)
    ]);

    // Each Send Invoice button gets its own token, bound to that charge.
    const sendTokens = new Map<string, string | null>(
      await Promise.all(charges.map(async (charge) => [charge.id, await sendToken(c, customerId, charge.id)] as [string, string | null]))
    );
    const sendTokenParam = (chargeId: string) => {
      const token = sendTokens.get(chargeId);
      return token ? `&token=${token}` : '';
    };
    
    const name = customerData.name || 'Customer';
    const email = customerData.email || '';

    // Use the imported maskEmail utility function
    const maskEmail = maskEmailUtil;

    // Generate HTML content for the billing page
    const content = `
      <header class="header">
        <div class="company-info">
          ${companyInfo.logo ? 
            `<img src="${companyInfo.logo}" alt="${companyInfo.name} Logo" class="logo">` : 
            `<svg viewBox="0 0 60 25" xmlns="http://www.w3.org/2000/svg" width="48" height="48" class="logo"><title>Stripe logo</title><path fill="${companyInfo.brandColor}" d="M59.64 14.28h-8.06c.19 1.93 1.6 2.55 3.2 2.55 1.64 0 2.96-.37 4.05-.95v3.32a8.33 8.33 0 0 1-4.56 1.1c-4.01 0-6.83-2.5-6.83-7.48 0-4.19 2.39-7.52 6.3-7.52 3.92 0 5.96 3.28 5.96 7.5 0 .4-.04 1.26-.06 1.48zm-5.92-5.62c-1.03 0-2.17.73-2.17 2.58h4.25c0-1.85-1.07-2.58-2.08-2.58zM40.95 20.3c-1.44 0-2.32-.6-2.9-1.04l-.02 4.63-4.12.87V5.57h3.76l.08 1.02a4.7 4.7 0 0 1 3.23-1.29c2.9 0 5.62 2.6 5.62 7.4 0 5.23-2.7 7.6-5.65 7.6zM40 8.95c-.95 0-1.54.34-1.97.81l.02 6.12c.4.44.98.78 1.95.78 1.52 0 2.54-1.65 2.54-3.87 0-2.15-1.04-3.84-2.54-3.84zM28.24 5.57h4.13v14.44h-4.13V5.57zm0-4.7L32.37 0v3.36l-4.13.88V.88zm-4.32 9.35v9.79H19.8V5.57h3.7l.12 1.22c1-1.77 3.07-1.41 3.62-1.22v3.79c-.52-.17-2.29-.43-3.32.86zm-8.55 4.72c0 2.43 2.6 1.68 3.12 1.46v3.36c-.55.3-1.54.54-2.89.54a4.15 4.15 0 0 1-4.27-4.24l.01-13.17 4.02-.86v3.54h3.14V9.1h-3.13v5.85zm-4.91.7c0 2.97-2.31 4.66-5.73 4.66a11.2 11.2 0 0 1-4.46-.93v-3.93c1.38.75 3.1 1.31 4.46 1.31.92 0 1.53-.24 1.53-1C6.26 13.77 0 14.51 0 9.95 0 7.04 2.28 5.3 5.62 5.3c1.36 0 2.72.2 4.09.75v3.88a9.23 9.23 0 0 0-4.1-1.06c-.86 0-1.44.25-1.44.9 0 1.85 6.29.97 6.29 5.88z" fill-rule="evenodd"></path></svg>`
          }
          <div class="company-details">
            <span class="company-name">${companyInfo.name !== 'Not Set' ? companyInfo.name : 'Invoice Sender API'}</span>
            <span class="company-meta">${companyInfo.description}</span>
          </div>
        </div>
        ${companyInfo.email !== 'Not Set' && companyInfo.address !== 'Not Set' ? 
          `<div class="company-details">
            <span class="company-meta">Address: ${companyInfo.address}</span>
            ${companyInfo.vatId ? `<span class="company-meta">VAT: ${companyInfo.vatId}</span>` : ''}
          </div>` : ''
        }
      </header>

      <h1 class="page-title">Billing History</h1>
      
      <div class="card">
        <div class="card-header">
          <div class="user-info">
            <div class="user-name">${name}</div>
            ${email ? `<div class="company-meta">${maskEmail(email)}</div>` : ''}
            ${subscriptionInfo ? 
              `<div class="subscription-info">${subscriptionInfo.planName} • ${subscriptionInfo.interval.charAt(0).toUpperCase() + subscriptionInfo.interval.slice(1)}ly • ${subscriptionInfo.price_string}/${subscriptionInfo.interval}</div>` : 
              ''
            }
            ${subscriptionInfo && subscriptionInfo.current_period_start && subscriptionInfo.current_period_end ? 
              `<div class="company-meta">Subscription Period: ${formatDateInWords(new Date(subscriptionInfo.current_period_start * 1000))} - ${formatDateInWords(new Date(subscriptionInfo.current_period_end * 1000))}</div>` : 
              ''
            }
          </div>
          <form id="billingLinkForm" onsubmit="event.preventDefault(); sendFormRequest('billingLinkForm', '/api/request-billing-link?customerId=${customerId}&token=${viewToken}', 'Billing link sent to your email', 'Failed to send billing link', 'POST');">
            <button type="submit" class="btn btn-primary">Edit Billing Info</button>
          </form>
        </div>
        
        <table class="billing-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${charges.length > 0 ? charges.map((charge) => `
              <tr>
                <td>${charge.created ? formatDateInWords(new Date(charge.created * 1000)) : 'N/A'}</td>
                <td class="amount">${charge.price_string}</td>
                <td><span class="status-badge status-paid">Paid</span></td>
                <td>
                  <form id="invoiceForm-${charge.id}" onsubmit="event.preventDefault(); sendFormRequest('invoiceForm-${charge.id}', '/api/send-invoice?customerId=${customerId}&chargeId=${charge.id}${sendTokenParam(charge.id)}', 'Invoice sent to your email', 'Failed to send invoice', 'POST');">
                    <button type="submit" class="action-link">Send Invoice</button>
                  </form>
                </td>
              </tr>
            `).join('') : `
              <tr>
                <td colspan="4" class="text-center py-4">No charges found for this customer.</td>
              </tr>
            `}
          </tbody>
        </table>
      </div>
    `;

    return c.html(renderHtml(`Billing History for ${name}`, content, c.env.CF_WORKER_DOMAIN, companyInfo.brandColor, companyInfo.secondaryColor));
  } catch (error) {
    console.error('Error rendering billing page:', error);
    const content = `
      <div class="card">
        <div class="card-body">
          <div class="status-badge status-missing">
            <strong class="font-bold">Error:</strong>
            <span class="block sm:inline">Internal server error.</span>
          </div>
          <div class="mt-6 text-center">
            <a href="javascript:history.back()" class="btn btn-primary">Go Back</a>
          </div>
        </div>
      </div>
    `;
    return c.html(renderHtml('Error - Internal Server Error', content, c.env.CF_WORKER_DOMAIN), 500 as any);
  }
}

export const requestBillingLink = async (c: any) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const customerId = body?.customerId;
    if (!isStripeId(customerId)) {
      return c.json({ error: 'Customer ID is required' }, 400);
    }
    // The billing portal can change payment details: admin bearer or a view token for this customer.
    const allowed = await canAct({
      authHeader: c.req.header('Authorization'),
      token: body?.token,
      scope: { purpose: 'view', customerId },
      env: c.env,
    });
    if (!allowed) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    // Fetch customer data and company info in parallel
    const [customerData, companyInfo] = await Promise.all([
      getCustomerData(c, customerId),
      getCompanyInfo(c)
    ]);

    const email = customerData.email;
    if (!email) {
      return c.json({ error: 'No email found for customer' }, 400);
    }

    const devMode = isDevMode(c.env);
    const recipientEmail = resolveRecipient(c.env, email);
    if (!recipientEmail) {
      console.log('DEV_MODE is on but DEV_EMAIL is not set, not sending billing link');
      return c.json({ error: 'Email delivery is not configured' }, 503);
    }

    // A portal session URL lets its holder manage the customer's billing on its
    // own, so it is only created for the customer. Development mode mail goes
    // to a shared mailbox and gets the plain billing page link instead, with no
    // token and no portal session.
    const portalUrl = devMode
      ? await buildBillingUrl(c, customerId, { withToken: false })
      : await createBillingPortalSession(c, customerId, await buildBillingUrl(c, customerId, { withToken: true }));

    // Send email with billing link using WorkerMailer
    const emailContent = `
      <html>
        <head>
          <style>
            :root {
              --primary: ${companyInfo.brandColor};
              --secondary: ${companyInfo.secondaryColor};
              --text: #1f2937;
              --text-light: #6b7280;
            }
            body {
              font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif;
              color: var(--text);
              background-color: var(--secondary);
              margin: 0;
              padding: 20px;
              line-height: 1.5;
            }
            .container {
              max-width: 600px;
              margin: 0 auto;
              background-color: white;
              border-radius: 8px;
              overflow: hidden;
              box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
            }
            .header {
              padding: 20px;
              background-color: var(--primary);
              color: white;
            }
            .content {
              padding: 30px 20px;
            }
            .logo {
              max-width: 200px;
              margin-bottom: 10px;
            }
            h1 {
              font-size: 24px;
              margin: 0 0 20px;
              color: var(--primary);
            }
            p {
              margin: 0 0 15px;
            }
            .btn {
              display: inline-block;
              background-color: var(--primary);
              color: white !important;
              text-decoration: none;
              padding: 10px 20px;
              border-radius: 4px;
              font-weight: 500;
              margin: 15px 0;
            }
            .footer {
              padding: 20px;
              text-align: center;
              font-size: 12px;
              color: var(--text-light);
              border-top: 1px solid #eee;
            }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              ${companyInfo.logo ? `<img src="${companyInfo.logo}" alt="${companyInfo.name} Logo" class="logo">` : `<h2>${companyInfo.name}</h2>`}
              ${companyInfo.vatId ? `<div style="margin-top: 5px; font-size: 12px;">VAT: ${companyInfo.vatId}</div>` : ''}
            </div>
            <div class="content">
              <h1>Update Your Billing Information</h1>
              <p>Dear ${customerData.name || 'Customer'},</p>
              <p>You requested a link to update your billing information. Click the button below to access your billing portal:</p>
              <p><a href="${portalUrl}" class="btn">Update Billing Information</a></p>
              <p>If you did not request this link, please ignore this email.</p>
              <p>Best regards,<br>${companyInfo.name} Team</p>
            </div>
            <div class="footer">
              <p>This email was sent by ${companyInfo.name}</p>
            </div>
          </div>
        </body>
      </html>
    `;

    // Send to the customer, or to DEV_EMAIL in development mode

    console.log(`Sending email to ${recipientEmail} with billing link`);
    await sendEmail(c, c.env.EMAIL_FROM, recipientEmail, 'Update Your Billing Information', emailContent);
    console.log(`Email sent to ${recipientEmail} with billing link`);
    return c.json({ message: 'Billing link sent to your email' }, 200);
  } catch (error) {
    console.error('Error sending billing link:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
};

// Page for a billing link without a valid token. It shows no customer data.
function freshLinkPage(c: any, customerId: string | null): string {
  const form = customerId
    ? `<form id="freshLinkForm" onsubmit="event.preventDefault(); sendFormRequest('freshLinkForm', '/api/request-fresh-link?customerId=${customerId}', 'If this account exists, a fresh link is on its way to the email on file', 'Could not request a fresh link', 'POST');">
            <button type="submit" class="btn btn-primary">Email me a fresh link</button>
          </form>`
    : '';
  const content = `
      <div class="card">
        <div class="card-body">
          <h1 class="page-title">This billing link has expired</h1>
          <p>For your privacy, billing links now expire. We can email a fresh link to the address on file for this account.</p>
          ${form}
        </div>
      </div>
    `;
  return renderHtml('Request a fresh billing link', content, c.env.CF_WORKER_DOMAIN);
}

// Emails a fresh billing link to the customer's address on file. Anyone can ask,
// so the response never says whether the customer exists and the link only ever
// goes to the registered address (or DEV_EMAIL, without a token, in development mode).
export const requestFreshLink = async (c: any) => {
  const body = await c.req.json().catch(() => ({}));
  const customerId = body?.customerId;
  if (!isStripeId(customerId)) {
    return c.json({ error: 'Customer ID is required' }, 400);
  }
  c.executionCtx.waitUntil(sendFreshLink(c, customerId));
  return c.json({ message: 'If this account exists, a fresh link is on its way to the email on file' }, 202);
};

export async function sendFreshLink(c: any, customerId: string): Promise<void> {
  try {
    const customerData = await getCustomerData(c, customerId);
    const recipientEmail = resolveRecipient(c.env, customerData.email);
    if (!recipientEmail) {
      console.log('No recipient for a fresh billing link');
      return;
    }
    const devMode = isDevMode(c.env);
    // Without the signing key the link would carry no token and only reopen this
    // same prompt, so outside development mode nothing is sent.
    if (!devMode && !c.env.INVOICE_LINK_SECRET) {
      console.log('INVOICE_LINK_SECRET is not set, not sending a fresh billing link that could not open the page');
      return;
    }
    const link = await buildBillingUrl(c, customerId, { withToken: !devMode });
    const validity = devMode
      ? 'This development mode link carries no token, so it only opens the page that offers a fresh link.'
      : 'It is valid for 30 days.';
    const emailContent = `
      <html>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1f2937; line-height: 1.5;">
          <p>Dear ${escapeHtml(customerData.name || 'Customer')},</p>
          <p>Here is a fresh link to your billing history and invoices. ${validity}</p>
          <p><a href="${link}">View billing history</a></p>
          <p>If you did not request this link, you can ignore this email.</p>
        </body>
      </html>
    `;
    await sendEmail(c, c.env.EMAIL_FROM, recipientEmail, 'Your billing history link', emailContent);
  } catch (error) {
    console.error('Error sending a fresh billing link:', (error as { type?: string })?.type ?? 'unknown');
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

// Using maskEmail utility function from utils.ts instead of defining it here

// Add function to format date in words
function formatDateInWords(date: Date): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const day = date.getDate();
  const month = months[date.getMonth()];
  const year = date.getFullYear();
  return `${month} ${day}, ${year}`;
}
