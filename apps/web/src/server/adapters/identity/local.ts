/**
 * Local substitute for Clerk — development and tests ONLY (refused in
 * production by config.authMode). A signed, HttpOnly cookie names a fake
 * user, organisation and Clerk-style role. There are no passwords: anyone who
 * can reach a server in this mode can become anyone, which is the point.
 */
import { derivedSecret, hmacHex, safeEqual } from '../../crypto.ts';
import { config } from '../../env.ts';
import type { IdentityProvider, IdentitySession } from './types.ts';

export const DEV_COOKIE = 'parity_dev_session';
const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export interface DevSessionData {
  user: { id: string; email: string; name: string };
  org: { id: string; slug: string; name: string } | null;
  /** Clerk-style organisation role. */
  role: string;
  iat: number;
}

export interface DevIdentity {
  key: string;
  user: { id: string; email: string; name: string };
  org: { id: string; slug: string; name: string };
  role: 'org:admin' | 'org:member';
  /** Parity role override the seed script applies (demonstrates product-specific permissions). */
  parity_role?: 'viewer';
}

const ACME = { id: 'org_dev_acme', slug: 'acme', name: 'Acme (demo data)' };
const GLOBEX = { id: 'org_dev_globex', slug: 'globex', name: 'Globex (isolation demo)' };

/** The fake people the seed script creates. */
export const DEV_IDENTITIES: DevIdentity[] = [
  { key: 'admin', user: { id: 'user_dev_admin', email: 'ada.admin@acme.example', name: 'Ada Admin' }, org: ACME, role: 'org:admin' },
  { key: 'member', user: { id: 'user_dev_member', email: 'milo.member@acme.example', name: 'Milo Member' }, org: ACME, role: 'org:member' },
  { key: 'viewer', user: { id: 'user_dev_viewer', email: 'vera.viewer@acme.example', name: 'Vera Viewer' }, org: ACME, role: 'org:member', parity_role: 'viewer' },
  { key: 'outsider', user: { id: 'user_dev_outsider', email: 'olga@globex.example', name: 'Olga Outsider' }, org: GLOBEX, role: 'org:admin' },
];

const secret = (): string | Buffer => config.devSessionSecret ?? derivedSecret('dev-session');

export function signDevSession(data: DevSessionData): string {
  const body = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${body}.${hmacHex(secret(), body)}`;
}

export function verifyDevSession(value: string, now = Date.now()): DevSessionData | null {
  const dot = value.lastIndexOf('.');
  if (dot < 1) return null;
  const body = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), hmacHex(secret(), body))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as DevSessionData;
    if (typeof data?.user?.id !== 'string' || typeof data.iat !== 'number') return null;
    if (now - data.iat > MAX_AGE_SECONDS * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

export function devSessionCookie(value: string | null, secure: boolean): string {
  const flags = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  return value === null
    ? `${DEV_COOKIE}=; ${flags}; Max-Age=0`
    : `${DEV_COOKIE}=${value}; ${flags}; Max-Age=${MAX_AGE_SECONDS}`;
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export function sessionFromDevData(data: DevSessionData): IdentitySession {
  return {
    userId: data.user.id,
    org: data.org ? { id: data.org.id, slug: data.org.slug, role: data.role } : null,
    loadUser: async () => ({ email: data.user.email, name: data.user.name }),
    loadOrg: async () => ({ name: data.org?.name ?? '', slug: data.org?.slug ?? null }),
  };
}

export function createLocalIdentity(): IdentityProvider {
  return {
    name: 'local',
    async authenticate(req) {
      if (config.isStrictProduction) return null; // belt and braces; config.authMode already throws
      const raw = readCookie(req, DEV_COOKIE);
      const data = raw ? verifyDevSession(raw) : null;
      return data ? sessionFromDevData(data) : null;
    },
  };
}
