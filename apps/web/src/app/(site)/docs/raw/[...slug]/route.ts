// Raw Markdown for every documentation page: /docs/raw/<slug>.md
// (and /docs/<slug>.md, which redirects here). Generated at build time.
import { allDocs, docHref, getDoc } from '@/lib/docs/source';
import { SITE } from '@/lib/site';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return allDocs().map((doc) => {
    const parts = doc.slug.split('/');
    return { slug: [...parts.slice(0, -1), `${parts[parts.length - 1]}.md`] };
  });
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const doc = getDoc(slug.join('/').replace(/\.md$/, ''));
  if (!doc) return new Response('Not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  return new Response(doc.raw, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'public, max-age=300',
      link: `<${SITE.url}${docHref(doc.slug)}>; rel="canonical"`,
      'x-robots-tag': 'noindex',
    },
  });
}
