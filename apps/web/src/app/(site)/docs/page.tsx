import type { Metadata } from 'next';
import Link from 'next/link';
import { JsonLd } from '@/components/site/json-ld';
import { docGroups, docHref } from '@/lib/docs/source';
import { SITE } from '@/lib/site';

const DESCRIPTION = 'Install the Parity CLI, compare two versions of an API, write stateful workflows, and run the comparison on every pull request.';

export const metadata: Metadata = {
  title: 'Documentation',
  description: DESCRIPTION,
  alternates: { canonical: '/docs' },
  openGraph: { type: 'website', url: '/docs', title: `Documentation — ${SITE.name}`, description: DESCRIPTION },
};

export default function DocsIndex() {
  const groups = docGroups();
  return (
    <main className="max-w-[820px] py-8 lg:py-10">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: SITE.name, item: SITE.url },
            { '@type': 'ListItem', position: 2, name: 'Documentation', item: `${SITE.url}/docs` },
          ],
        }}
      />
      <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.02em] text-fg">Documentation</h1>
      <p className="mt-3 max-w-[620px] text-[15px] leading-relaxed text-fg-2">
        Parity compares how two versions of an API behave. These pages describe what the CLI does today (<span className="font-mono text-[13px]">v{SITE.version}</span>, pre-release); every command and configuration key is checked against the source.
      </p>
      <p className="mt-3 text-[14px] text-fg-2">
        New here? Start with the{' '}
        <Link href="/docs/quickstart" className="x-link text-fg">
          five-minute quickstart
        </Link>
        .
      </p>

      {groups.map((group) => (
        <section key={group.title} aria-labelledby={`group-${group.title}`} className="mt-10">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 border-b border-line-strong pb-2">
            <h2 id={`group-${group.title}`} className="text-[15px] font-semibold text-fg">
              {group.title}
            </h2>
            <p className="text-[12.5px] text-fg-3">{group.description}</p>
          </div>
          <ul>
            {group.docs.map((doc) => (
              <li key={doc.slug} className="border-b border-line">
                <Link href={docHref(doc.slug)} className="group grid gap-x-6 gap-y-0.5 py-3 sm:grid-cols-[200px_minmax(0,1fr)]">
                  <span className="text-[14px] font-medium text-fg group-hover:underline group-hover:underline-offset-4">{doc.title}</span>
                  <span className="text-[13.5px] leading-relaxed text-fg-2">{doc.description}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <p className="mt-10 text-[13px] leading-relaxed text-fg-3">
        {SITE.preLaunch ? null : (
          <>
            The documentation source is Markdown in the{' '}
            <a href={`${SITE.repository}/tree/main/docs`} rel="noopener noreferrer" className="x-link">
              repository&apos;s docs directory
            </a>
            .{' '}
          </>
        )}
        A plain-text index for language models is at{' '}
        <Link href="/llms.txt" prefetch={false} className="x-link">
          /llms.txt
        </Link>
        .
      </p>
    </main>
  );
}
