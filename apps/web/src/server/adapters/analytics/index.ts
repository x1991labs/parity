/**
 * Analytics port. ANALYTICS_PROVIDER=posthog|console|none (default: posthog
 * when POSTHOG_KEY is set, otherwise none).
 *
 * Events carry ids and counts only — never report content, email addresses or
 * tokens (`sanitize` enforces the shape). Capturing never throws and never
 * delays or fails the request: it runs in the background. Best effort: at most
 * PARITY_ANALYTICS_MAX_EVENTS_PER_REQUEST (default 5) events per request, the
 * rest are dropped.
 */
import { background } from '../../background.ts';
import { takeAnalyticsSlot } from '../database/index.ts';
import { config, PRODUCT } from '../../env.ts';
import { createPostHog } from './posthog.ts';

export type AnalyticsEventName = 'run_ingested' | 'review_classified' | 'project_created' | 'checkout_started' | 'plan_changed';

export interface AnalyticsEvent {
  event: AnalyticsEventName;
  /** User id, or the organisation id for machine events. */
  distinctId: string;
  orgId: string | null;
  properties: Record<string, string | number | boolean | null>;
  timestamp: string;
}

export interface AnalyticsProvider {
  readonly name: 'posthog' | 'console' | 'none' | 'test';
  capture(event: AnalyticsEvent): Promise<void>;
}

let override: AnalyticsProvider | null = null;
let cached: { key: string; provider: AnalyticsProvider } | null = null;

export function setAnalyticsForTests(provider: AnalyticsProvider | null): void {
  override = provider;
}

const NONE: AnalyticsProvider = { name: 'none', capture: async () => {} };
const CONSOLE: AnalyticsProvider = {
  name: 'console',
  capture: async (e) => console.log(`[analytics] ${e.event} ${JSON.stringify({ distinct_id: e.distinctId, org_id: e.orgId, ...e.properties })}`),
};

export function getAnalytics(): AnalyticsProvider {
  if (override) return override;
  const { provider, posthogKey, posthogHost } = config.analytics;
  const key = `${provider}|${posthogKey}|${posthogHost}`;
  if (cached?.key === key) return cached.provider;
  let built: AnalyticsProvider = NONE;
  if (provider === 'console') built = CONSOLE;
  else if (provider === 'posthog') {
    if (posthogKey) built = createPostHog({ key: posthogKey, host: posthogHost });
    else console.warn('[parity] ANALYTICS_PROVIDER=posthog but POSTHOG_KEY is not set; analytics disabled.');
  }
  cached = { key, provider: built };
  return built;
}

/** Only short scalar values with id-like keys survive; anything else is dropped. */
function sanitize(properties: Record<string, unknown>): AnalyticsEvent['properties'] {
  const out: AnalyticsEvent['properties'] = {};
  for (const [key, value] of Object.entries(properties)) {
    if (!/^[a-z_]{1,40}$/.test(key)) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (typeof value === 'string' && value.length <= 100 && !value.includes('@')) out[key] = value;
  }
  return out;
}

export function capture(
  event: AnalyticsEventName,
  input: { userId?: string | null; orgId?: string | null; properties?: Record<string, unknown> },
): void {
  try {
    const provider = getAnalytics();
    if (provider.name === 'none') return;
    // Best effort and bounded: a request can never fan out into unbounded outbound calls.
    if (!takeAnalyticsSlot(config.limits.analyticsEventsPerRequest)) return;
    const payload: AnalyticsEvent = {
      event,
      distinctId: input.userId ?? input.orgId ?? 'server',
      orgId: input.orgId ?? null,
      properties: { product: PRODUCT, ...sanitize(input.properties ?? {}) },
      timestamp: new Date().toISOString(),
    };
    background(`analytics:${event}`, () => provider.capture(payload));
  } catch {
    /* analytics must never affect the request */
  }
}
