# Invoice Sender

This Cloudflare Worker automates the process of sending invoices to customers after a successful charge via Stripe.

<a href="https://deploy.workers.cloudflare.com/?url=https://github.com/Cap-go/worker-invoices" target="_blank"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>

## Overview

This project uses Cloudflare Workers to listen for Stripe webhooks, specifically for `charge.succeeded` events, and automatically sends an invoice email to the customer with a PDF attachment. It also provides a billing history page for customers to view past charges and resend invoices.

A homepage is available at the root URL (`/`) of your deployed worker, which helps you check the configuration status, including environment variables, webhook setup, and legally required company information in stripe are properly setup.

## Purpose and Benefits

This project has been developed to help businesses avoid the additional costs associated with Stripe's invoicing feature. By using this Cloudflare Worker, you can save on Stripe invoice fees while gaining more flexibility to allow your users to update their Stripe information and receive updated invoices directly through your system.

The project is primarily designed for subscription-based businesses and SaaS (Software as a Service) companies, providing automated invoicing solutions tailored to recurring billing models.

## Technical Details

- **No Database**: This project does not use a database to store information. Instead, invoice numbers are generated dynamically using the Stripe `chargeId` combined with date information to ensure uniqueness.
- **Minimal Billing Portal**: The billing portal for users displays only essential information to prevent data leakage. It allows users to resend invoices to their registered email address, ensuring that sensitive data is not exposed.

## Features

- Automatically sends invoices via email upon successful Stripe charges.
- Generates PDF invoices using Puppeteer from Cloudflare.
- Provides a billing history page for customers.
- Allows manual invoice sending via API endpoints.
- Checks for mandatory legal information before generating invoices.

## Setup

1. **Clone the Repository**: Clone this repository to your local machine.
2. **Install Dependencies**: Run `bun install` to install the necessary dependencies.
3. **Configure Environment Variables**: Set up the required environment variables in your Cloudflare Worker dashboard or in a `.env` file for local development.
   - `STRIPE_API_KEY`: Your Stripe API key. <a href="https://dashboard.stripe.com/apikeys" target="_blank">Go to Stripe API keys dashboard (create an unrestricted key for full access)</a>
   - `RESEND_API_KEY`: Your Resend API key for sending emails. <a href="https://resend.com/api-keys" target="_blank">Go to Resend API keys dashboard</a>
   - `CF_WORKER_DOMAIN`: Your Cloudflare Worker domain.
   - `DEV_MODE`: Off unless set to `true`. In development mode every customer email goes to `DEV_EMAIL` instead of the customer, links in those emails carry no customer token, billing link emails get the plain billing page instead of a Stripe portal session, and nothing is sent when `DEV_EMAIL` is unset (the webhook acknowledges the event and logs the charge ID, so a later redelivery cannot reach a customer after the switch to live delivery).
   - `DEV_EMAIL`: Test mailbox used only when `DEV_MODE` is `true`. Set it as a secret with `wrangler secret put DEV_EMAIL`, not in the dashboard or `wrangler.json` vars: `wrangler deploy` overwrites dashboard values for vars declared in the config, while secrets survive deploys. While `DEV_MODE` is on, every invoice goes to this mailbox and never to the customer, yet `/webhook/stripe` still answers 200, so Stripe treats the event as delivered and will not retry it. Setting `DEV_EMAIL` does not restore customer delivery; only turning `DEV_MODE` off does. When `DEV_EMAIL` is empty the webhook answers 200, sends nothing and logs `DEV_MODE is on but DEV_EMAIL is not set, not sending invoice for charge <charge_id>`; Stripe does not retry, and those charges are recovered by hand as below.
   - Recovering development mode invoices for customers: after live delivery is approved and `DEV_MODE` is off, take the list of charges from Stripe, not from the `DEV_EMAIL` mailbox. The mailbox is incomplete (a send that fails after the webhook already answered 200 is not retried by Stripe and leaves no email there), and an invoice number with its amount does not identify one charge (the same customer can have equal charges on the same day). Use the `charge.succeeded` events in the webhook endpoint's Event deliveries tab in the Stripe Dashboard, or the Payments list for that period, and work from each exact event ID or charge ID. Every invoice and legal notification email carries two Resend tags: `charge_id` with the exact charge ID, and `email_kind`, which is `customer_invoice` for an invoice sent to the customer in live delivery, `dev_invoice` for an invoice sent to `DEV_EMAIL` in development mode, and `legal_notice` for a missing legal information alert sent to the company. A charge is only done when there is an accepted `customer_invoice` for it: a `dev_invoice` or `legal_notice` with the same `charge_id` does not count, and the customer still needs the invoice. Before turning `DEV_MODE` off, check Event deliveries for `charge.succeeded` events still pending a retry (for example ones rejected while `STRIPE_WEBHOOK_SECRET` was unset): after the switch such a retry sends to the customer, so let it finish while `DEV_MODE` is still on, or treat it as part of the approved recovery set. For each charge:
     0. In the Resend dashboard, look for an email tagged `charge_id` with that exact ID and `email_kind` `customer_invoice`, sent to the customer's address. If one was accepted (for example by a Stripe retry that already ran after the switch), the charge is done: do not send it again. Ignore `dev_invoice` and `legal_notice` emails for this check.
     1. In Event deliveries, check whether Stripe still has a retry pending for that event (for example after a 500 from the Worker; live events are retried for up to three days). If a retry is pending, let it deliver the invoice and do not send it by hand, or the customer gets it twice.
     2. Once Stripe has stopped retrying, send it with `POST /api/send-invoice` (`customerId` and `chargeId`), or resend the event from the Dashboard up to 15 days after it, or with `stripe events resend <event_id> --webhook-endpoint=<endpoint_id> --live` up to 30 days after it (the Stripe CLI uses test mode unless `--live` is given). Past 30 days, `POST /api/send-invoice` is the only way.
     3. Both routes answer 200 before the email goes out, so check the Worker logs (for example with `wrangler tail`) for lines that carry that exact charge ID. `Invoice sent for charge <charge_id> (customer_invoice)` means the customer invoice was accepted; the same line with `(dev_invoice)` went to `DEV_EMAIL` and does not count, and a `Notification email sent` line is the legal alert, which does not count either. `Customer has no email, not sending invoice charge <charge_id>` means there is no address on file: add the customer's email in Stripe and send again. `Invoice send failed for charge <charge_id>`, any other error, or no outcome line at all means the outcome is unknown, not that nothing was delivered: Resend may have accepted the email before the error or before the Worker stopped. Before sending again, look the send up in the Resend dashboard by the `charge_id` tag with that exact ID and `email_kind` `customer_invoice` (a success line also logs the Resend id). Recipient, subject, amount or invoice number alone can match two charges; if only such an ambiguous match exists, leave the charge unresolved instead of counting it as recovered or sending again. If Resend shows an accepted `customer_invoice` for that charge, do not send again, or the customer gets the invoice twice; a `dev_invoice` or `legal_notice` alone is not delivery to the customer. If Resend shows nothing, diagnose the error and fix its cause (for example an invalid `RESEND_API_KEY` or a Resend rate limit, which a new customer email would not fix), then send again. Count the charge as recovered only after its `Invoice sent for charge <charge_id> (customer_invoice)` line or an accepted Resend email tagged with its exact `charge_id` and `email_kind` `customer_invoice`, sent to the customer.
   - `API_SECRET`: Admin bearer token for `/api/send-invoice`, set with `wrangler secret put API_SECRET`. When it is unset, only customer link tokens are accepted.
   - `INVOICE_LINK_SECRET`: Separate key that signs customer billing links and Send Invoice buttons, set with `wrangler secret put INVOICE_LINK_SECRET`. Never reuse `API_SECRET` here. When it is unset, links carry no token and the billing page only offers to email a fresh link. Invoice emails are still sent.
   - `STRIPE_WEBHOOK_SECRET`: Signing secret (`whsec_...`) of the Stripe webhook endpoint that points to `/webhook/stripe`, set with `wrangler secret put STRIPE_WEBHOOK_SECRET`. Copy it from the endpoint in the Stripe Dashboard. When it is unset, every webhook is rejected and no automatic invoice is sent.
4. **Deploy to Cloudflare**: Use `wrangler deploy` to deploy the worker to Cloudflare.

## Usage

- **Automatic Invoice Sending**: Once deployed, the worker will listen for Stripe `charge.succeeded` events and send invoices automatically.
- **Manual Invoice Sending**: Send a POST request to `/api/send-invoice` with `Authorization: Bearer <API_SECRET>`. Parameters required are `customerId` and `chargeId`. The charge must belong to that customer.
- **Billing History Page**: Customers open their billing history from the signed link in their invoice emails, `https://your-worker-domain/billing/<customer-id>?token=<view-token>`. A link without a valid token (including links sent before tokens existed) shows no customer data and offers to email a fresh link to the address on file.

## Providing Customers with Invoice URL

To give customers access to their billing history and invoices, you can provide them with a direct link to their billing page. The URL format is `https://your-worker-domain/billing/<customer-id>?token=<view-token>`. Here's how you can generate and send this link:

1. **The Customer ID**: Use the Stripe customer ID as main identifier
2. **Construct the URL**: Use the links the worker generates (invoice emails, fresh link emails and the billing portal return URL already include them). The token is `<expiry>.<signature>`, an HMAC-SHA256 keyed with `INVOICE_LINK_SECRET` over the customer id and the expiry, valid for 30 days (see `signLinkToken` and `billingUrl` in `src/auth.ts`). Compute it server-side only, never in customer-facing code. An expired or invalid link shows no data and offers a fresh link instead.
3. **Send the URL**: Include this URL in your communications with the customer, such as in the invoice email (which is already implemented in this project), or through other channels like a customer portal or notification system.

This link will direct the customer to a page where they can view all past charges, download invoices, and access the Stripe billing portal to update their billing information.

## Development

- **Local Testing**: Use `wrangler dev` to run the worker locally for testing.
- **Environment Variables**: Ensure all environment variables are set correctly for local development.

## Troubleshooting

- **Check Logs**: Use Cloudflare logs to troubleshoot issues with webhook processing or email sending.
- **Email Issues**: Verify Resend API key and ensure the email service is configured correctly.
- **Stripe Webhook**: Ensure the webhook is correctly set up in Stripe to point to your Cloudflare Worker URL.

## License

This project is licensed under the MIT License - see the LICENSE file for details.

## Stripe Webhook Setup for Auto-Invoicing

The worker automatically sets up the necessary Stripe webhook to listen for `charge.succeeded` events. You don't need to manually configure this in the Stripe Dashboard. The worker runs a scheduled task every minute to ensure the webhook is set up correctly using the `CF_WORKER_DOMAIN` provided. If the webhook is not present, it will be created.

Every webhook request must carry a valid `Stripe-Signature` header for `STRIPE_WEBHOOK_SECRET`. Missing or invalid signatures get 400. If the scheduled task recreates the endpoint, copy the new signing secret from the Stripe Dashboard into `STRIPE_WEBHOOK_SECRET`.

## API Usage

Send a POST request to `/api/send-invoice` with the header `Authorization: Bearer <API_SECRET>` and the following JSON body for manual invoicing:

```json
{
  "customerId": "your-customer-id",
  "chargeId": "your-charge-id"
}
```

The billing page gives each Send Invoice button its own token, signed with `INVOICE_LINK_SECRET`, bound to that customer and that charge, and valid for 24 hours. Requests without the bearer secret or a matching token get 401, a charge that does not belong to the customer (or that Stripe reports missing) gets 404, and a Stripe failure while checking the charge gets 502 so the caller can retry.

The API will fetch Stripe data to brand the email and PDF with the logo and brand color.

## Stripe API Key Permissions

To fetch legally required company information (such as name, address, email, VAT ID, and branding) from Stripe, an **unrestricted API key** is necessary. Restricted keys lack the permissions to access this data, which is critical for generating compliant invoices.

**Note:** While unrestricted keys have broader access, this application is secure for use with them. The code is open and readable, and as the user, you own and control the deployment of this worker. You can verify exactly what the code does with the key.

## Visual Overview

Below are some visual representations of the key features of this platform:

- **Homepage**: Check the configuration status of your Cloudflare Worker, including environment variables and webhook setup. 
  ![Homepage](doc/homepage_api.png)

- **Billing History Page**: Customers can view past charges and download or resend invoices from this page. 
  ![Billing History](doc/billing_history_page.png)

- **Email Preview**: A preview of the invoice email sent to customers. 
  ![Email Preview](doc/email_preview.png)

- **Email**: The full invoice email with a PDF attachment sent to customers upon successful charge. 
  ![Email](doc/email.png)

- **Invoice PDF**: The generated PDF invoice attached to the email. 
  ![Invoice](doc/invoice.png)

## Stripe Configuration for Invoicing

To ensure compliance and proper invoice generation with this worker, you need to configure specific settings in your Stripe account:

- **Collect Tax ID**: In your Stripe Dashboard, go to 'Settings' > 'Tax Settings'. Enable the option to collect Tax IDs from your customers. This ensures that legally required information is captured for invoice generation.
- **Collect User Address**: In the 'Checkout Settings' or 'Payment Settings', enable the collection of billing addresses during the payment process. This information is critical for generating compliant invoices.
- **Allow User Modifications via Portal**: Enable the Stripe Billing Portal in 'Settings' > 'Billing Portal'. This allows users to update their billing information, which will be reflected in the invoices generated by this worker.
- **Fill in Company Information**: Ensure that your company details such as name, address, email, and VAT ID are updated in the 'Account Settings' under 'Business Settings'. This information will be fetched by the worker to brand invoices correctly.
- **Set Branding Details**: Update your logo, brand color, and other branding elements in Stripe under 'Settings' > 'Branding'. This worker uses a minimal setup and retrieves all company information directly from Stripe to ensure consistency in invoice branding.

## Disabling Stripe Invoicing

After setting up and testing this worker in development mode (`DEV_MODE=true`), you can disable Stripe's built-in invoicing to avoid duplicate invoices and additional costs:

1. **Test in Development Mode**: Ensure all environment variables are set, and test the worker locally or on a staging environment. Verify that invoices are being sent correctly via the worker.
2. **Disable Stripe Invoicing**: In your Stripe Dashboard, navigate to 'Settings' > 'Invoice Settings'. Turn off the option to automatically generate invoices for charges. This will prevent Stripe from sending its own invoices, allowing your Cloudflare Worker to handle all invoicing tasks.

**Note**: Only disable Stripe invoicing after thorough testing to ensure there are no disruptions in your billing process.
