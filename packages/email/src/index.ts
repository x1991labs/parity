export type {
  EmailMessage,
  EmailProvider,
  Product,
  RunFailedProps,
  TemplateId,
  TemplateProps,
} from './types.ts';

export { renderEmail, templateIds } from './registry.ts';
export { senderFor } from './senders.ts';
export { createEmailProvider } from './providers/index.ts';
export { localOutbox, clearLocalOutbox } from './providers/local.ts';
export type { LocalOutboxEntry } from './providers/local.ts';
export { verifyResendWebhook } from './webhook.ts';
export { listUnsubscribeHeaders } from './unsubscribe.ts';
export { PermanentEmailError, RetryableEmailError, WebhookVerificationError } from './errors.ts';
export type { WebhookVerificationReason } from './errors.ts';
