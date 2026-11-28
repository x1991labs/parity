/**
 * Which origins a workspace may ask to verify, and how strongly each must be
 * verified. No network: syntax and names only. Addresses are checked by
 * address-policy.ts when a verification is attempted, and by the executor on
 * every connection.
 *
 * Scope of a destination is EXACT: one scheme, one host name, one port. No
 * wildcards, no sub-domains, no parent domain, no address literals.
 *
 * The name rules are the executor's (`destination.rs::HostRules`) plus three
 * that only make sense before verification:
 *
 *   - the name must sit under a suffix on the Public Suffix List (a name that
 *     cannot exist in the public DNS cannot be a public API);
 *   - the name must not itself be a public suffix (`co.uk`, `github.io`);
 *   - a name under a PRIVATE-section suffix of that list (a platform that
 *     hands out sub-domains to its customers: `*.github.io`, `*.vercel.app`,
 *     `*.herokuapp.com`, tunnel services) can only be verified by DNS.
 *
 * The list is the snapshot bundled with the `tldts` package; an operator adds
 * to both lists by configuration.
 */
import { parse as parseDomain } from 'tldts';
import { parseAddress } from './address-policy.ts';

export type Scheme = 'https' | 'http';
export type VerificationMethod = 'dns' | 'http';

export interface Origin {
  scheme: Scheme;
  /** Lower-case ASCII host name (IDNs in their `xn--` form). Never an address. */
  host: string;
  port: number;
}

export const originText = (o: Origin): string => `${o.scheme}://${o.host}:${o.port}`;
/** The origin as a URL would write it (default ports omitted). */
export function originUrl(o: Origin): string {
  const standard = (o.scheme === 'https' && o.port === 443) || (o.scheme === 'http' && o.port === 80);
  return `${o.scheme}://${o.host}${standard ? '' : `:${o.port}`}`;
}

export type OriginRefusalCode =
  | 'malformed_url'
  | 'scheme'
  | 'userinfo'
  | 'not_an_origin'
  | 'address_literal'
  | 'denied_host_name'
  | 'not_a_public_name'
  | 'public_suffix';

export class OriginRefusal extends Error {
  readonly code: OriginRefusalCode;
  constructor(code: OriginRefusalCode, message: string) {
    super(message);
    this.name = 'OriginRefusal';
    this.code = code;
  }
}

/**
 * Names that never denote a customer's public API. The executor's list
 * (`destination.rs::DENIED_HOST_SUFFIXES`) and Parity's own domain; a test
 * pins that this list contains every entry of the executor's.
 */
export const DENIED_HOST_SUFFIXES: readonly string[] = [
  'localhost',
  'local',
  'internal',
  'test',
  'invalid',
  'example',
  'onion',
  'alt',
  'lan',
  'home',
  'corp',
  'intranet',
  'private',
  'home.arpa',
  'in-addr.arpa',
  'ip6.arpa',
  'metadata.azure.com',
  'metadata.goog',
  // Ours. The application's own host and the operator's additions are added at run time.
  'x1991labs.com',
];

export interface HostPolicy {
  /** Suffixes refused in addition to the built-in list (the operator's, and this application's own host). */
  deniedSuffixes?: readonly string[];
  /** Suffixes treated as shared platforms in addition to the Public Suffix List's private section. */
  sharedSuffixes?: readonly string[];
}

const normaliseSuffixes = (list: readonly string[] | undefined): string[] =>
  (list ?? []).map((s) => s.trim().replace(/^\.+|\.+$/g, '').toLowerCase()).filter(Boolean);

const under = (host: string, suffix: string): boolean => host === suffix || host.endsWith(`.${suffix}`);

/** The executor's name rules. `host` is lower-case, as the URL parser leaves it. Throws OriginRefusal. */
export function checkHostName(host: string, policy: HostPolicy = {}): void {
  const refuse = (why: string): never => {
    throw new OriginRefusal('denied_host_name', `Host \`${host.slice(0, 80)}\` is refused: ${why}.`);
  };
  if (host.length === 0 || host.length > 253) refuse('it is not a valid host name');
  if (host.endsWith('.')) refuse('a trailing dot is not accepted');
  if (!host.includes('.')) refuse('single-label names only exist on private networks');
  if (!host.split('.').every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9_-]+$/.test(label))) refuse('it is not a valid host name');
  const last = host.slice(host.lastIndexOf('.') + 1);
  if (/^[0-9]+$/.test(last) || last.startsWith('0x')) refuse('it is an address spelling, not a name');
  for (const suffix of [...DENIED_HOST_SUFFIXES, ...normaliseSuffixes(policy.deniedSuffixes)]) {
    if (under(host, suffix)) refuse(`\`${suffix}\` names are never a managed-execution destination`);
  }
}

export interface NameFacts {
  /** The registrable domain (`acme-shop.com` for `api.acme-shop.com`). */
  registrableDomain: string;
  publicSuffix: string;
  /**
   * The name sits under a suffix that a platform hands out to its customers:
   * who serves a file there today says little about who controls the name.
   */
  sharedPlatform: boolean;
}

/** Public-suffix facts about a name that already passed `checkHostName`. Throws OriginRefusal. */
export function nameFacts(host: string, policy: HostPolicy = {}): NameFacts {
  const parsed = parseDomain(host, { allowPrivateDomains: true, extractHostname: false, validateHostname: false });
  if (parsed.isIp) throw new OriginRefusal('address_literal', 'An address cannot be verified; give the host name.');
  if (!parsed.publicSuffix || (!parsed.isIcann && !parsed.isPrivate)) {
    throw new OriginRefusal('not_a_public_name', `Host \`${host}\` is not under a public domain suffix, so it cannot be a public API.`);
  }
  if (parsed.publicSuffix === host || !parsed.domain) {
    throw new OriginRefusal('public_suffix', `\`${host}\` is a public suffix, not a host anyone controls as a whole. Verify a host under it.`);
  }
  const extra = normaliseSuffixes(policy.sharedSuffixes).find((suffix) => under(host, suffix));
  if (extra === host) throw new OriginRefusal('public_suffix', `\`${host}\` is a shared platform's own name, not a host under it.`);
  return { registrableDomain: parsed.domain, publicSuffix: parsed.publicSuffix, sharedPlatform: parsed.isPrivate === true || extra !== undefined };
}

/**
 * Reads an origin from what a person typed: `https://api.example.com` or
 * `https://api.example.com:8443`. A path, query or fragment is refused rather
 * than dropped, so nobody believes a path was verified.
 */
export function parseOrigin(raw: string, policy: HostPolicy = {}): Origin {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) throw new OriginRefusal('malformed_url', 'Give the origin as a URL, for example https://api.example.com.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f\\]/.test(raw)) throw new OriginRefusal('malformed_url', 'The URL contains whitespace, a control character or a backslash.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OriginRefusal('malformed_url', 'That is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new OriginRefusal('scheme', 'Only https origins can be verified (http only for a host that explicitly opts in).');
  const authority = raw.slice(raw.indexOf('://') + 3).split(/[/?#]/)[0] ?? '';
  if (url.username !== '' || url.password !== '' || authority.includes('@')) throw new OriginRefusal('userinfo', 'The URL carries credentials before the host. Remove them.');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '' || /[?#]/.test(raw)) {
    throw new OriginRefusal('not_an_origin', 'Verification covers a whole origin: scheme, host and port. Remove the path and anything after it.');
  }
  const host = url.hostname.toLowerCase();
  // The parser turns every spelling of an IPv4 address (decimal, octal, hexadecimal, shortened) into dotted form.
  if (host.startsWith('[') || parseAddress(host) !== null) throw new OriginRefusal('address_literal', 'An address cannot be verified; give the host name.');
  checkHostName(host, policy);
  nameFacts(host, policy);
  const scheme: Scheme = url.protocol === 'https:' ? 'https' : 'http';
  const port = url.port === '' ? (scheme === 'https' ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OriginRefusal('malformed_url', 'The port is not valid.');
  return { scheme, host, port };
}

export interface MethodPolicy {
  /** Methods that can verify this origin. Never empty: DNS always can. */
  allowed: VerificationMethod[];
  /** Why the HTTP method is not offered, when it is not. */
  httpRefusal: string | null;
  sharedPlatform: boolean;
}

/**
 * Which methods may verify an origin.
 *
 * The well-known HTTP token proves that whoever answers on that origin today
 * cooperates. That is enough for a name whose DNS the customer's organisation
 * controls, over TLS. It is NOT accepted where a third party could be the one
 * answering:
 *
 *   - plain `http`: anyone on the network path can answer;
 *   - a name under a shared-platform suffix: names are handed out first come,
 *     first served, and re-issued to someone else after they are released, and
 *     tunnel names front whatever machine runs the tunnel today.
 *
 * Those need the DNS record. On most shared platforms a customer cannot
 * publish one, which means such a name cannot be a managed destination until
 * the customer puts a domain of their own in front of it. That is deliberate.
 */
export function methodPolicy(origin: Origin, policy: HostPolicy = {}): MethodPolicy {
  const facts = nameFacts(origin.host, policy);
  if (origin.scheme !== 'https') {
    return { allowed: ['dns'], httpRefusal: 'The well-known HTTP token is only accepted over TLS. An http origin needs the DNS record.', sharedPlatform: facts.sharedPlatform };
  }
  if (facts.sharedPlatform) {
    return {
      allowed: ['dns'],
      httpRefusal: `\`${origin.host}\` is a name under a shared platform (\`${facts.publicSuffix}\`), which can hand the same name to someone else. It needs the DNS record; use a domain of your own.`,
      sharedPlatform: true,
    };
  }
  return { allowed: ['dns', 'http'], httpRefusal: null, sharedPlatform: false };
}

export const CHALLENGE_DNS_LABEL = '_parity-challenge';
export const CHALLENGE_DNS_PREFIX = 'parity-challenge=';
export const CHALLENGE_HTTP_PATH = '/.well-known/parity-challenge/';

/** Where the DNS record goes and what it must hold. */
export const dnsChallenge = (origin: Origin, token: string): { name: string; type: 'TXT'; value: string } => ({
  name: `${CHALLENGE_DNS_LABEL}.${origin.host}`,
  type: 'TXT',
  value: `${CHALLENGE_DNS_PREFIX}${token}`,
});

/** Where the HTTP token is fetched from. The URL names the challenge; the BODY must be the token. */
export const httpChallengeUrl = (origin: Origin, challengeId: string): string => `${originUrl(origin)}${CHALLENGE_HTTP_PATH}${challengeId}`;
