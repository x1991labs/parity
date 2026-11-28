import { defaultEnv } from '../senders.ts';
import type { EmailProvider } from '../types.ts';
import { createLocalProvider } from './local.ts';
import { createResendProvider } from './resend.ts';

/**
 * Picks the provider from the environment, so swapping providers is a config change:
 *   EMAIL_PROVIDER=resend | local
 *   unset → resend when RESEND_API_KEY is set, otherwise local
 * Throws a plain Error (a deployment problem, not a message problem) on an unknown provider or
 * a missing key. Set EMAIL_PROVIDER=resend explicitly in production so a missing key fails
 * loudly instead of silently falling back to the local outbox.
 */
export function createEmailProvider(
  env: Record<string, string | undefined> = defaultEnv(),
  deps: { fetch?: typeof fetch } = {},
): EmailProvider {
  const requested = env.EMAIL_PROVIDER?.trim().toLowerCase();
  const choice = requested ? requested : env.RESEND_API_KEY?.trim() ? 'resend' : 'local';
  switch (choice) {
    case 'resend':
      return createResendProvider(env, deps);
    case 'local':
      return createLocalProvider(env);
    default:
      throw new Error(`Unknown EMAIL_PROVIDER "${choice.slice(0, 40)}" (expected "resend" or "local")`);
  }
}
