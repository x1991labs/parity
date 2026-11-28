/**
 * Production identity: Clerk (`@clerk/nextjs/server`), shared by all x1991
 * products. `auth()` reads the session verified by the Clerk proxy
 * (src/proxy.ts); display data is fetched from Clerk's Backend API only when a
 * user or organisation is first seen (webhooks keep the mirror fresh after).
 */
import type { IdentityProvider, IdentitySession } from './types.ts';

/** The slice of Clerk this adapter needs; injectable so tests never reach Clerk. */
export interface ClerkBackend {
  auth(): Promise<{ userId: string | null; orgId?: string | null; orgSlug?: string | null; orgRole?: string | null }>;
  getUser(id: string): Promise<{ email: string; name: string }>;
  getOrganization(id: string): Promise<{ name: string; slug: string | null }>;
}

async function realBackend(): Promise<ClerkBackend> {
  const { auth, clerkClient } = await import('@clerk/nextjs/server');
  return {
    auth: async () => {
      const a = await auth();
      return { userId: a.userId, orgId: a.orgId, orgSlug: a.orgSlug, orgRole: a.orgRole };
    },
    async getUser(id) {
      const user = await (await clerkClient()).users.getUser(id);
      const email =
        user.primaryEmailAddress?.emailAddress ?? user.emailAddresses[0]?.emailAddress ?? '';
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || '';
      return { email, name };
    },
    async getOrganization(id) {
      const org = await (await clerkClient()).organizations.getOrganization({ organizationId: id });
      return { name: org.name, slug: org.slug ?? null };
    },
  };
}

export function createClerkIdentity(backend?: ClerkBackend): IdentityProvider {
  let resolved: Promise<ClerkBackend> | null = backend ? Promise.resolve(backend) : null;
  const get = () => (resolved ??= realBackend());
  return {
    name: 'clerk',
    async authenticate(): Promise<IdentitySession | null> {
      const clerk = await get();
      const session = await clerk.auth();
      if (!session.userId) return null;
      const userId = session.userId;
      const orgId = session.orgId ?? null;
      return {
        userId,
        org: orgId ? { id: orgId, slug: session.orgSlug ?? null, role: session.orgRole ?? 'org:member' } : null,
        // A Clerk outage while mirroring must not take the API down: fall back to placeholders.
        loadUser: () => clerk.getUser(userId).catch(() => ({ email: '', name: '' })),
        loadOrg: () =>
          orgId
            ? clerk.getOrganization(orgId).catch(() => ({ name: session.orgSlug ?? orgId, slug: session.orgSlug ?? null }))
            : Promise.resolve({ name: '', slug: null }),
      };
    },
  };
}
