/**
 * Identity port. Users and organisations live in the identity provider
 * (Clerk); Parity only ever sees "who is calling and which organisation is
 * active". Membership and invitations are managed there, never here.
 */
export interface IdentitySession {
  userId: string;
  /** The caller's ACTIVE organisation, if any, and their role in it (provider vocabulary, e.g. `org:admin`). */
  org: { id: string; slug: string | null; role: string } | null;
  /** Display data for the mirror. Only called the first time a user / organisation is seen. */
  loadUser(): Promise<{ email: string; name: string }>;
  loadOrg(): Promise<{ name: string; slug: string | null }>;
}

export interface IdentityProvider {
  readonly name: 'clerk' | 'local';
  /** null = not signed in. */
  authenticate(req: Request): Promise<IdentitySession | null>;
}
