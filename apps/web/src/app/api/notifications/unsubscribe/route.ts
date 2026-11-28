import { route } from '@/server/http';
import { unsubscribeByToken } from '@/server/notifications';

export const runtime = 'nodejs';

const page = (title: string, body: string, status = 200): Response =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>${title} · Parity</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5">` +
      `<h1 style="font-size:1.25rem">${title}</h1>${body}</body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
  );

const ids = (req: Request) => {
  const q = new URL(req.url).searchParams;
  return { s: q.get('s') ?? '', t: q.get('t') ?? '' };
};

/**
 * The link in notification emails. GET only shows a confirmation form (mail
 * scanners follow links); POST performs the unsubscribe, which is also what
 * mailbox providers call for RFC 8058 one-click. Authenticated by the signed
 * token in the URL — no session, no cookies, so no CSRF surface.
 */
export const GET = route(
  (req) => {
    const { s, t } = ids(req);
    if (!/^[A-Za-z0-9_]{1,64}$/.test(s) || !/^[0-9a-f]{64}$/.test(t)) return page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 400);
    return page(
      'Unsubscribe from failed-run emails?',
      `<form method="post" action="?s=${s}&amp;t=${t}"><button type="submit" style="font:inherit;padding:.5rem 1rem">Unsubscribe</button></form>`,
    );
  },
  { csrf: false },
);

export const POST = route(
  async (req) => {
    const { s, t } = ids(req);
    return (await unsubscribeByToken(s, t))
      ? page('Unsubscribed', '<p>You will no longer receive failed-run emails for this project.</p>')
      : page('Link not valid', '<p>This unsubscribe link is not valid.</p>', 400);
  },
  { csrf: false },
);
