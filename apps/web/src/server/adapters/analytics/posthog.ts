/** PostHog through its public capture API (plain fetch; no SDK, works on Workers). */
import type { AnalyticsEvent, AnalyticsProvider } from './index.ts';

export function createPostHog(options: { key: string; host: string; fetch?: typeof fetch }): AnalyticsProvider {
  const doFetch = options.fetch ?? fetch;
  return {
    name: 'posthog',
    async capture(event: AnalyticsEvent): Promise<void> {
      const res = await doFetch(`${options.host}/i/v0/e/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          api_key: options.key,
          event: event.event,
          distinct_id: event.distinctId,
          timestamp: event.timestamp,
          properties: {
            ...event.properties,
            // Server-side events must not create person profiles or be geo-located by server IP.
            $process_person_profile: false,
            $geoip_disable: true,
            ...(event.orgId ? { $groups: { organization: event.orgId } } : {}),
          },
        }),
        signal: AbortSignal.timeout(5_000),
      });
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) throw new Error(`PostHog capture failed (${res.status})`);
    },
  };
}
