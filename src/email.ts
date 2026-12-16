import { Resend } from 'resend';
import { throwOnResendError } from './email-result';

export type EmailTag = { name: string; value: string };

// Resend tag values only allow ASCII letters, numbers, underscores and dashes.
export function chargeTag(chargeId: string): EmailTag {
  return { name: 'charge_id', value: chargeId.replace(/[^A-Za-z0-9_-]/g, '_') };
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
