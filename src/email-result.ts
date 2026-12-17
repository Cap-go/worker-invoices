// Resend returns API errors (rate limits, bad sender, ...) as a value instead of
// throwing. Turn them into a thrown error so callers can log or report them.
// The Resend error name goes in `type`, which the callers' catch blocks log.
export function throwOnResendError(result: { error?: { message?: string; name?: string } | null } | null | undefined): void {
  const error = result?.error;
  if (error) {
    throw Object.assign(new Error(error.message || 'Email delivery failed'), { type: error.name || 'resend_error' });
  }
}
