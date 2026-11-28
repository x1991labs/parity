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
    <main className="d-main">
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
      <h1 className="p-title">Documentation</h1>
      <p className="p-lede">
        What the CLI does today (<span className="font-mono text-[0.9em]">v{SITE.version}</span>, pre-release). Start with the{' '}
        <Link href="/docs/quickstart" className="x-link text-fg">
          quickstart
        </Link>
        .
      </p>

      {groups.map((group) => (
        <section key={group.title} aria-labelledby={`group-${group.title}`} className="d-group">
          <h2 id={`group-${group.title}`}>{group.title}</h2>
          <ul>
            {group.docs.map((doc) => (
              <li key={doc.slug}>
                <Link href={docHref(doc.slug)}>
                  <span>{doc.title}</span>
                  <span>{doc.description}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <p className="p-small" style={{ marginTop: 48 }}>
        A plain-text index for language models is at{' '}
        <Link href="/llms.txt" prefetch={false} className="x-link">
          /llms.txt
        </Link>
        .
      </p>
    </main>
  );
}
