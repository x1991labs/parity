import type { Product } from './types.ts';

/**
 * Product-specific sender identities. All products share one Resend account and the verified
 * sending domain `mail.x1991labs.com`; each product has its own display name and local part,
 * overridable per environment.
 *
 * To add a product: extend `Product` in types.ts and add an entry here.
 */
export const senders: Record<Product, { envVar: string; defaultFrom: string }> = {
  parity: { envVar: 'PARITY_EMAIL_FROM', defaultFrom: 'Parity <notifications@mail.x1991labs.com>' },
};

export function defaultEnv(): Record<string, string | undefined> {
  return typeof process !== 'undefined' && process.env ? process.env : {};
}

export function senderFor(product: Product, env: Record<string, string | undefined> = defaultEnv()): string {
  const sender = senders[product];
  if (!sender) throw new Error(`Unknown product "${String(product)}": no sender identity is registered`);
  const override = env[sender.envVar]?.trim();
  return override ? override : sender.defaultFrom;
}
