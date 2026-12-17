import { Resend } from 'resend';
import { throwOnResendError } from './email-result';

export type EmailTag = { name: string; value: string };

// Resend tag values only allow ASCII letters, numbers, underscores and dashes.
export function chargeTag(chargeId: string): EmailTag {
  return { name: 'charge_id', value: chargeId.replace(/[^A-Za-z0-9_-]/g, '_') };
}

export type EmailKind = 'customer_invoice' | 'dev_invoice' | 'legal_notice';

// Which message this is: only 'customer_invoice' is an invoice delivered to the
// customer. Development invoices (sent to DEV_EMAIL) and legal information
// notices (sent to the company) carry the same charge_id but are not.
export function kindTag(kind: EmailKind): EmailTag {
  return { name: 'email_kind', value: kind };
}

export const sendEmail = async (c: any, from: string, to: string, subject: string, html: string, attachments: any[] = [], tags: EmailTag[] = []) => {
    const resend = new Resend(c.env.RESEND_API_KEY);

    const result = await resend.emails.send({
      from,
      to,
      subject,
      html,
      attachments,
      ...(tags.length ? { tags } : {}),
    });
    throwOnResendError(result);
    // The Resend email ID lets an operator look the send up in Resend.
    return result?.data?.id ?? null;
}
