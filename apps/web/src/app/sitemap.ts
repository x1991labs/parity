import { statSync } from 'node:fs';
import path from 'node:path';
import type { MetadataRoute } from 'next';
import { allDocs, docHref } from '@/lib/docs/source';
import { SITE } from '@/lib/site';

export const dynamic = 'force-static';

/** Modification time of a source file under apps/web/src, when it can be read. */
function modified(relative: string): Date | undefined {
  try {
    return statSync(path.join(process.cwd(), 'src', relative)).mtime;
  } catch {
    return undefined;
  }
}

export default function sitemap(): MetadataRoute.Sitemap {
  const docs = allDocs();
  const newestDoc = docs.reduce<Date | undefined>((latest, doc) => (!latest || doc.modified > latest ? doc.modified : latest), undefined);
  return [
    { url: SITE.url, lastModified: modified('app/(site)/page.tsx'), changeFrequency: 'weekly', priority: 1 },
    { url: `${SITE.url}/pricing`, lastModified: modified('components/site/pricing-data.ts'), changeFrequency: 'monthly', priority: 0.7 },
    { url: `${SITE.url}/demo`, lastModified: modified('app/demo/page.tsx'), changeFrequency: 'monthly', priority: 0.6 },
    { url: `${SITE.url}/docs`, lastModified: newestDoc, changeFrequency: 'weekly', priority: 0.9 },
    ...docs.map((doc) => ({ url: `${SITE.url}${docHref(doc.slug)}`, lastModified: doc.modified, changeFrequency: 'weekly' as const, priority: 0.8 })),
  ];
}
