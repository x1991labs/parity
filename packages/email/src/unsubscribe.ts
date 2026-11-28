import { httpUrl } from './sanitize.ts';

/**
 * Headers for RFC 8058 one-click unsubscribe. Pass the result as `EmailMessage.headers`.
 * The URL must accept a POST with body `List-Unsubscribe=One-Click` without a login and
 * without a confirmation step (mailbox providers call it directly), and should also work as a
 * GET for people who click the footer link.
 */
export function listUnsubscribeHeaders(unsubscribeUrl: string): Record<string, string> {
  const url = httpUrl(unsubscribeUrl, 'unsubscribeUrl');
  if (!url.startsWith('https:')) return { 'List-Unsubscribe': `<${url}>` }; // one-click requires https
  return { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}
