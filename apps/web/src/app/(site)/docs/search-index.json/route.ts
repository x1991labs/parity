// The client-side search index: titles, headings and paragraph text of every
// documentation page, built once at build time.
import type { SearchIndex } from '@/components/site/docs-search';
import { renderDoc } from '@/lib/docs/render';
import { allDocs, docHref } from '@/lib/docs/source';

export const dynamic = 'force-static';

export async function GET() {
  const pages: SearchIndex['pages'] = [];
  for (const doc of allDocs()) {
    const { sections } = await renderDoc(doc);
    pages.push({ t: doc.title, h: docHref(doc.slug), d: doc.description, s: sections.map((section) => [section.id, section.heading, section.text]) });
  }
  return new Response(JSON.stringify({ pages } satisfies SearchIndex), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' },
  });
}
