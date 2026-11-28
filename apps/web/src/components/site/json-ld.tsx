import { jsonLd } from '@/lib/docs/render';

/** Structured data. The payload is escaped so it cannot terminate the script element. */
export function JsonLd({ data }: { data: unknown }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(data) }} />;
}
