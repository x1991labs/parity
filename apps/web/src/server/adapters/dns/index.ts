/**
 * DNS port, used only to verify that a workspace controls a host
 * (server/managed/verification.ts). Two questions: the TXT records of a name,
 * and the addresses (A and AAAA) of a host.
 *
 *   doh    DNS-over-HTTPS, JSON form (RFC 8484 servers that also speak
 *          `application/dns-json`: Cloudflare, Google). One `fetch` per record
 *          type, to the resolver and never to the host being verified. Works
 *          on Workers; needs no credentials. PARITY_MANAGED_DOH_URL names the
 *          resolver.
 *   local  an in-memory zone that starts empty: nothing verifies until a test
 *          (or a developer, through `localDnsZone`) puts a record in it. Never
 *          in production.
 *
 * Selection: PARITY_MANAGED_DNS=doh|local. Unset: `doh` in production, `local`
 * everywhere else, so no test and no development machine makes a DNS query by
 * accident.
 *
 * WHAT THIS ADAPTER MAY CONTACT (owner, 29 November 2026: "Keep DNS TXT
 * verification in the control plane, provided it uses the fixed trusted
 * resolver, validates query inputs and never connects to addresses returned
 * by DNS."):
 *
 *   - Exactly one URL: the operator's resolver. It is read from configuration,
 *     must be `https` with no credentials, no query and no fragment
 *     (`resolverEndpoint`), and a request to it never follows a redirect.
 *   - The name asked about is a QUERY PARAMETER of that URL and is validated
 *     first (`queryName`): an ASCII host name of at least two labels, each of
 *     1–63 characters from `a-z 0-9 - _`, at most 253 in all, lower-cased,
 *     and not an address in any spelling. Internationalised names are accepted
 *     only in their `xn--` form, which is what the origin parser stores; a
 *     name with any non-ASCII character is refused here rather than converted
 *     a second time by different rules. A name that fails is not asked about:
 *     the answer is "could not ask" and no request is made.
 *   - Nothing in an answer is ever connected to, fetched or looked up again.
 *     TXT data is compared as text; A and AAAA data is classified as text by
 *     the address policy. There is no code here that follows a CNAME, a
 *     redirect or an address.
 *
 * tests/managed-dns.test.ts pins all three.
 *
 * An answer is one of three things, and callers must keep them apart:
 * records, "the name has none" (a definite answer), and "could not ask"
 * (which proves nothing either way).
 */
import { config } from '../../env.ts';

export type DnsAnswer<T> =
  | { status: 'ok'; records: T[] }
  /** NXDOMAIN, or the name exists and has no record of this type. */
  | { status: 'none' }
  /** The resolver could not be asked or did not answer properly. */
  | { status: 'unavailable'; detail: string };

export interface DnsResolver {
  readonly name: 'doh' | 'local';
  /** Each record is its character strings joined, as a resolver library would present it. */
  txt(name: string): Promise<DnsAnswer<string>>;
  /** A and AAAA together. `none` only when the host has neither. */
  addresses(host: string): Promise<DnsAnswer<string>>;
}

// ---- local -------------------------------------------------------------------------------

export interface LocalDnsZone {
  txt: Map<string, string[]>;
  addresses: Map<string, string[]>;
  /** Names for which the resolver "cannot be asked" (simulates an outage). */
  unavailable: Set<string>;
  /** Every question asked, in order: `TXT name` / `ADDR host`. */
  queries: string[];
}

const zone: LocalDnsZone = { txt: new Map(), addresses: new Map(), unavailable: new Set(), queries: [] };

/** The local resolver's zone. Tests and local development write to it directly. */
export const localDnsZone = (): LocalDnsZone => zone;

export function resetLocalDns(): void {
  zone.txt.clear();
  zone.addresses.clear();
  zone.unavailable.clear();
  zone.queries.length = 0;
}

const LABEL = /^[a-z0-9_-]{1,63}$/;

/**
 * The name to put in a query, or null when it is not one this adapter asks
 * about. Lower-case; one trailing dot dropped. See the header for the rules.
 */
export function queryName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // No trimming of anything but the root dot: whitespace in a name is a malformed name, not padding.
  const name = (raw.endsWith('.') ? raw.slice(0, -1) : raw).toLowerCase();
  if (name.length === 0 || name.length > 253) return null;
  // Labels are checked one by one: anything outside the set (a space, a slash, `?`, `#`, `&`, `=`, `%`, `:`, `@`,
  // `*`, a control character, any non-ASCII character) refuses the whole name.
  const labels = name.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  // An address in any spelling is not a name: dotted decimal, a bare number, hexadecimal or octal parts.
  const last = labels[labels.length - 1]!;
  if (/^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/.test(last)) return null;
  return name;
}

/**
 * The resolver's URL, or null when the configured value is not one this
 * adapter will send a query to. Only `https`; no credentials; no query or
 * fragment of its own, so the two parameters this adapter sets are the only
 * ones.
 */
export function resolverEndpoint(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || /[?#]/.test(raw)) return null;
  return url;
}

function createLocalResolver(): DnsResolver {
  const answer = (kind: 'TXT' | 'ADDR', table: Map<string, string[]>, name: string): DnsAnswer<string> => {
    // The same rule as the real resolver: a name that is not a host name is not asked about.
    const key = queryName(name);
    if (key === null) return { status: 'unavailable', detail: 'the name is not a host name this service looks up' };
    zone.queries.push(`${kind} ${key}`);
    if (zone.unavailable.has(key)) return { status: 'unavailable', detail: 'the local resolver was told to fail for this name' };
    const records = table.get(key);
    return records && records.length > 0 ? { status: 'ok', records: [...records] } : { status: 'none' };
  };
  return {
    name: 'local',
    txt: async (name) => answer('TXT', zone.txt, name),
    addresses: async (host) => answer('ADDR', zone.addresses, host),
  };
}

// ---- DNS over HTTPS ------------------------------------------------------------------------

const TYPE = { A: 1, AAAA: 28, TXT: 16 } as const;
const DOH_TIMEOUT_MS = 5_000;
const DOH_MAX_BYTES = 64 * 1024;

interface DohJson {
  Status?: number;
  Answer?: { name?: string; type?: number; data?: string }[];
}

/** `"abc" "def"` (the presentation form of a TXT record) → `abcdef`. Unquoted data is taken as it is. */
export function parseTxtData(data: string): string {
  const parts: string[] = [];
  const pattern = /"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(data)) !== null) {
    parts.push(match[1]!.replace(/\\([0-9]{3})/g, (_m, d: string) => String.fromCharCode(Number(d))).replace(/\\(.)/g, '$1'));
  }
  return parts.length > 0 ? parts.join('') : data;
}

/** Reads one DoH JSON answer. Exported for tests: the parsing is the part that can be wrong. */
export function readDohAnswer(body: unknown, type: keyof typeof TYPE): DnsAnswer<string> {
  const json = body as DohJson | null;
  if (!json || typeof json.Status !== 'number') return { status: 'unavailable', detail: 'the resolver did not return a DNS answer' };
  // 0 NOERROR, 3 NXDOMAIN. Anything else (SERVFAIL, REFUSED) is a failure to answer.
  if (json.Status === 3) return { status: 'none' };
  if (json.Status !== 0) return { status: 'unavailable', detail: `the resolver answered with DNS status ${json.Status}` };
  const records = (Array.isArray(json.Answer) ? json.Answer : [])
    .filter((record) => record?.type === TYPE[type] && typeof record.data === 'string')
    .map((record) => (type === 'TXT' ? parseTxtData(record.data!) : record.data!.trim()));
  return records.length > 0 ? { status: 'ok', records } : { status: 'none' };
}

function createDohResolver(endpoint: string, fetcher: typeof fetch = fetch): DnsResolver {
  const ask = async (name: string, type: keyof typeof TYPE): Promise<DnsAnswer<string>> => {
    // Both checks come before anything is sent. A failure of either proves nothing about the name.
    const resolver = resolverEndpoint(endpoint);
    if (!resolver) return { status: 'unavailable', detail: 'this service\'s DNS resolver is misconfigured' };
    const asked = queryName(name);
    if (asked === null) return { status: 'unavailable', detail: 'the name is not a host name this service looks up' };
    if (!Object.hasOwn(TYPE, type)) return { status: 'unavailable', detail: 'the record type is not one this service looks up' };
    const url = new URL(resolver);
    url.searchParams.set('name', asked);
    url.searchParams.set('type', type);
    try {
      const response = await fetcher(url, { headers: { accept: 'application/dns-json' }, redirect: 'error', signal: AbortSignal.timeout(DOH_TIMEOUT_MS) });
      if (!response.ok) return { status: 'unavailable', detail: `the resolver answered HTTP ${response.status}` };
      const text = await response.text();
      if (text.length > DOH_MAX_BYTES) return { status: 'unavailable', detail: 'the resolver returned an oversized answer' };
      return readDohAnswer(JSON.parse(text), type);
    } catch {
      return { status: 'unavailable', detail: 'the resolver could not be reached' };
    }
  };
  return {
    name: 'doh',
    txt: (name) => ask(name, 'TXT'),
    async addresses(host) {
      const [a, aaaa] = await Promise.all([ask(host, 'A'), ask(host, 'AAAA')]);
      // Half an answer is not an answer: a refused address could be in the half that is missing.
      if (a.status === 'unavailable') return a;
      if (aaaa.status === 'unavailable') return aaaa;
      const records = [...(a.status === 'ok' ? a.records : []), ...(aaaa.status === 'ok' ? aaaa.records : [])];
      return records.length > 0 ? { status: 'ok', records } : { status: 'none' };
    },
  };
}

export { createDohResolver };

// ---- selection -------------------------------------------------------------------------------

let override: DnsResolver | null = null;
let local: DnsResolver | null = null;

export function setDnsResolverForTests(resolver: DnsResolver | null): void {
  override = resolver;
}

export function getDnsResolver(): DnsResolver {
  if (override) return override;
  if (config.managed.dnsProvider === 'local') return (local ??= createLocalResolver());
  return createDohResolver(config.managed.dohUrl);
}
