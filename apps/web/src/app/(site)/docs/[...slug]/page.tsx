import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, permanentRedirect } from 'next/navigation';
import { DocArticle } from '@/components/site/doc-article';
import { DocsToc } from '@/components/site/docs-toc';
import { JsonLd } from '@/components/site/json-ld';
import { renderDoc } from '@/lib/docs/render';
import { allDocs, docHref, editUrl, getDoc, neighbours, rawHref } from '@/lib/docs/source';
import { SITE } from '@/lib/site';

export const dynamicParams = false;

interface Params {
  slug: string[];
}

// Every doc is generated twice: its page, and `<slug>.md`, which redirects to the raw Markdown.
export function generateStaticParams(): Params[] {
  return allDocs().flatMap((doc) => {
    const parts = doc.slug.split('/');
    return [{ slug: parts }, { slug: [...parts.slice(0, -1), `${parts[parts.length - 1]}.md`] }];
  });
}

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { slug } = await params;
  const doc = getDoc(slug.join('/'));
  if (!doc) return {};
  const url = docHref(doc.slug);
  return {
    title: doc.title,
    description: doc.description,
    alternates: { canonical: url, types: { 'text/markdown': rawHref(doc.slug) } },
    openGraph: { type: 'article', url, title: `${doc.title} — ${SITE.name}`, description: doc.description, modifiedTime: doc.modified.toISOString() },
  };
}

export default async function DocPage({ params }: { params: Promise<Params> }) {
  const { slug } = await params;
  const path = slug.join('/');
  if (path.endsWith('.md')) {
    const target = getDoc(path.slice(0, -3));
    if (!target) notFound();
    permanentRedirect(rawHref(target.slug));
  }
  const doc = getDoc(path);
  if (!doc) notFound();
  const { html, toc } = await renderDoc(doc);
  const { previous, next } = neighbours(doc.slug);
  const url = `${SITE.url}${docHref(doc.slug)}`;

  return (
    <div className="xl:grid xl:grid-cols-[minmax(0,1fr)_208px] xl:gap-x-10">
      <JsonLd
        data={[
          {
            '@context': 'https://schema.org',
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: SITE.name, item: SITE.url },
              { '@type': 'ListItem', position: 2, name: 'Documentation', item: `${SITE.url}/docs` },
              { '@type': 'ListItem', position: 3, name: doc.title, item: url },
            ],
          },
          {
            '@context': 'https://schema.org',
            '@type': 'TechArticle',
            headline: doc.title,
            description: doc.description,
            url,
            mainEntityOfPage: url,
            dateModified: doc.modified.toISOString(),
            inLanguage: 'en',
            articleSection: doc.section,
            author: { '@type': 'Organization', name: SITE.company },
            publisher: { '@type': 'Organization', name: SITE.company },
            about: { '@type': 'SoftwareApplication', name: SITE.name, applicationCategory: 'DeveloperApplication', softwareVersion: SITE.version },
          },
        ]}
      />
      <main className="min-w-0 max-w-[780px] py-8 lg:py-10">
        <nav aria-label="Breadcrumb" className="mb-4 hidden items-center gap-1.5 text-[12.5px] text-fg-3 lg:flex">
          <Link href="/docs" className="hover:text-fg">
            Docs
          </Link>
          <span aria-hidden>/</span>
          <span>{doc.section}</span>
        </nav>
        <article>
          <header className="mb-8 border-b border-line pb-6">
            <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.02em] text-fg">{doc.title}</h1>
            {doc.description ? <p className="mt-2.5 text-[15.5px] leading-relaxed text-fg-2">{doc.description}</p> : null}
          </header>
          <DocArticle html={html} />
        </article>

        <footer className="mt-14">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line pt-4 text-[12.5px] text-fg-3">
            <span>
              Last updated <time dateTime={doc.modified.toISOString()}>{doc.modified.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}</time>
            </span>
            <span className="flex items-center gap-4">
              <a href={rawHref(doc.slug)} className="hover:text-fg">
                View as Markdown
              </a>
              <a href={editUrl(doc)} rel="noopener noreferrer" className="hover:text-fg">
                Edit on GitHub
              </a>
            </span>
          </div>
          <nav aria-label="Previous and next pages" className="mt-6 grid gap-3 sm:grid-cols-2">
            {previous ? (
              <Link href={docHref(previous.slug)} className="rounded-[8px] border border-line px-4 py-3 hover:border-line-strong hover:bg-surface">
                <span className="block text-[12px] text-fg-3">Previous</span>
                <span className="mt-0.5 block text-[14px] font-medium text-fg">{previous.title}</span>
              </Link>
            ) : (
              <span className="hidden sm:block" />
            )}
            {next ? (
              <Link href={docHref(next.slug)} className="rounded-[8px] border border-line px-4 py-3 text-right hover:border-line-strong hover:bg-surface">
                <span className="block text-[12px] text-fg-3">Next</span>
                <span className="mt-0.5 block text-[14px] font-medium text-fg">{next.title}</span>
              </Link>
            ) : null}
          </nav>
        </footer>
      </main>
      <aside className="hidden xl:block">
        <div className="sticky top-12 max-h-[calc(100dvh-48px)] overflow-y-auto py-10">
          <DocsToc entries={toc} />
        </div>
      </aside>
    </div>
  );
}
