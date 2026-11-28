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

const canonical = (name: string): string => name.trim().replace(/\.$/, '').toLowerCase();

function createLocalResolver(): DnsResolver {
  const answer = (kind: 'TXT' | 'ADDR', table: Map<string, string[]>, name: string): DnsAnswer<string> => {
    const key = canonical(name);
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
    const url = new URL(endpoint);
    url.searchParams.set('name', canonical(name));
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
