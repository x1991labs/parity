/**
 * HTTP probe port: the ONE place the control plane makes a request to a host a
 * customer named, and it makes exactly one kind: a GET of the well-known
 * challenge URL, to check a verification (server/managed/verification.ts).
 *
 *   fetch  the platform's `fetch`. https only, no redirect followed, no
 *          cookies or credentials, a fixed User-Agent, a short timeout and a
 *          small cap on the body, read while streaming.
 *   local  an in-memory table of URL → response that starts empty. Tests and
 *          local development. Never in production.
 *
 * Selection: PARITY_MANAGED_HTTP_PROBE=fetch|local. Unset: `fetch` in
 * production, `local` everywhere else, so nothing leaves a development
 * machine or a test by accident.
 *
 * WHAT `fetch` DOES NOT DO: connect to the address that was validated. The
 * caller resolves the host and refuses non-public answers first, but `fetch`
 * resolves the name again by itself, so a name that changes its answer in
 * between is not caught here. That is the gap MANAGED_EXECUTION.md §5.3
 * describes for Workers; the executor closes it for runs, this probe does not
 * close it for verification. What the gap exposes is small and is stated in
 * MANAGED_EXECUTION.md §5.1: one GET of a fixed path, no credentials, the
 * response compared with a secret and never shown to anyone.
 */
import { config } from '../../env.ts';

export const PROBE_TIMEOUT_MS = 5_000;
/** A challenge body is a token of about fifty characters. */
export const PROBE_MAX_BYTES = 1024;
export const PROBE_USER_AGENT = 'parity-verification/1 (+https://parity.x1991labs.com; destination ownership check)';

export type ProbeResult =
  | { status: 'response'; httpStatus: number; contentType: string | null; body: string; truncated: boolean }
  /** Nothing answered: refused, timed out, TLS failed, name did not resolve. */
  | { status: 'unreachable'; detail: string };

export interface HttpProbe {
  readonly name: 'fetch' | 'local';
  /** One GET. Never follows a redirect: a 3xx is returned as the response it is. */
  get(url: string): Promise<ProbeResult>;
}

// ---- local ----------------------------------------------------------------------------------

export interface LocalProbeResponse {
  status: number;
  contentType?: string | null;
  body?: string;
  headers?: Record<string, string>;
}

export interface LocalProbeWeb {
  responses: Map<string, LocalProbeResponse | 'unreachable'>;
  /** Every URL requested, in order. */
  requests: string[];
}

const web: LocalProbeWeb = { responses: new Map(), requests: [] };
export const localProbeWeb = (): LocalProbeWeb => web;
export function resetLocalProbe(): void {
  web.responses.clear();
  web.requests.length = 0;
}

function createLocalProbe(): HttpProbe {
  return {
    name: 'local',
    async get(url) {
      web.requests.push(url);
      const entry = web.responses.get(url);
      if (entry === undefined || entry === 'unreachable') return { status: 'unreachable', detail: 'nothing answers at that address (local probe)' };
      const body = entry.body ?? '';
      return { status: 'response', httpStatus: entry.status, contentType: entry.contentType === undefined ? 'text/plain' : entry.contentType, body: body.slice(0, PROBE_MAX_BYTES), truncated: body.length > PROBE_MAX_BYTES };
    },
  };
}

// ---- fetch ------------------------------------------------------------------------------------

export function createFetchProbe(fetcher: typeof fetch = fetch): HttpProbe {
  return {
    name: 'fetch',
    async get(url) {
      if (!url.startsWith('https://')) return { status: 'unreachable', detail: 'only https is probed' };
      try {
        const response = await fetcher(url, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          headers: { 'user-agent': PROBE_USER_AGENT, accept: 'text/plain' },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        } as RequestInit);
        const bytes: Uint8Array[] = [];
        let total = 0;
        let truncated = false;
        const reader = response.body?.getReader();
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (total + value.byteLength > PROBE_MAX_BYTES) {
              truncated = true;
              await reader.cancel().catch(() => {});
              break;
            }
            bytes.push(value);
            total += value.byteLength;
          }
        }
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of bytes) {
          joined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { status: 'response', httpStatus: response.status, contentType: response.headers.get('content-type'), body: new TextDecoder().decode(joined), truncated };
      } catch {
        // No detail from the error: it can quote the URL, and the URL names a customer's host.
        return { status: 'unreachable', detail: 'the host did not answer over TLS within the time allowed' };
      }
    },
  };
}

// ---- selection ----------------------------------------------------------------------------------

let override: HttpProbe | null = null;
let local: HttpProbe | null = null;

export function setHttpProbeForTests(probe: HttpProbe | null): void {
  override = probe;
}

export function getHttpProbe(): HttpProbe {
  if (override) return override;
  if (config.managed.httpProbe === 'local') return (local ??= createLocalProbe());
  return createFetchProbe();
}
