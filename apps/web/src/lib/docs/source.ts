// The documentation source: Markdown files in the repository's `docs/`
// directory. Read with `fs` at build time only — every route that imports this
// module is statically generated.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { SITE } from '@/lib/site';

/** Sections in sidebar order. A doc whose `section` is not listed is appended after these. */
export const SECTIONS: Array<{ title: string; description: string }> = [
  { title: 'Get started', description: 'Install the CLI and run a first comparison.' },
  { title: 'Scenarios', description: 'Where requests come from and how responses are compared.' },
  { title: 'Automation', description: 'Run Parity on every pull request and read its reports.' },
  { title: 'Hosted workspace', description: 'Optional run history and review on top of the CLI.' },
  { title: 'Reference', description: 'Security, data handling, troubleshooting and API reference.' },
];

const FALLBACK_SECTION = 'Reference';

export interface Doc {
  /** URL path under /docs, e.g. `quickstart` or `reference/hosted-api`. */
  slug: string;
  /** Path relative to the repository root, e.g. `docs/quickstart.md`. */
  file: string;
  title: string;
  description: string;
  section: string;
  order: number;
  /** Markdown without the front matter. */
  body: string;
  /** The file exactly as it is on disk. */
  raw: string;
  modified: Date;
}

function docsDir(): string {
  // `next build` and `next dev` run with apps/web as the working directory.
  const candidates = [path.join(process.cwd(), '../../docs'), path.join(process.cwd(), 'docs')];
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch {
      // try the next one
    }
  }
  return candidates[0]!;
}

function walk(dir: string, prefix = ''): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) out.push(...walk(full, relative));
    else if (entry.endsWith('.md')) out.push(relative);
  }
  return out;
}

/** Minimal front matter: a leading `---` block of `key: value` lines. */
export function parseFrontMatter(raw: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) return { data: {}, body: raw };
  const data: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0 || line.trimStart().startsWith('#')) continue;
    let value = line.slice(at + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    data[line.slice(0, at).trim()] = value;
  }
  return { data, body: raw.slice(match[0].length) };
}

function firstParagraph(body: string): string {
  for (const block of body.split(/\n\s*\n/)) {
    const text = block.trim();
    if (!text || text.startsWith('#') || text.startsWith('```') || text.startsWith('|') || text.startsWith('<')) continue;
    return text.replace(/\s+/g, ' ').replace(/[`*_]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').slice(0, 200);
  }
  return '';
}

function load(): Doc[] {
  const dir = docsDir();
  const docs: Doc[] = [];
  for (const relative of walk(dir)) {
    const full = path.join(dir, relative);
    const raw = readFileSync(full, 'utf8');
    const { data, body } = parseFrontMatter(raw);
    // Engineering notes that live beside the public documentation but are not part of it.
    if (data.internal === 'true') continue;
    const slug = relative.replace(/\.md$/, '');
    const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
    const order = Number(data.order);
    docs.push({
      slug,
      file: `docs/${relative}`,
      title: data.title || heading || slug,
      description: data.description || firstParagraph(body),
      section: data.section || FALLBACK_SECTION,
      order: Number.isFinite(order) && data.order !== undefined && data.order !== '' ? order : 999,
      body,
      raw,
      modified: statSync(full).mtime,
    });
  }
  const sectionIndex = (name: string) => {
    const index = SECTIONS.findIndex((s) => s.title === name);
    return index === -1 ? SECTIONS.length : index;
  };
  return docs.sort((a, b) => sectionIndex(a.section) - sectionIndex(b.section) || a.section.localeCompare(b.section) || a.order - b.order || a.title.localeCompare(b.title));
}

let cache: Doc[] | undefined;

/** Every doc, in reading order. Re-read on each call in development so edits show up. */
export function allDocs(): Doc[] {
  if (process.env.NODE_ENV !== 'production') return load();
  cache ??= load();
  return cache;
}

export function getDoc(slug: string): Doc | undefined {
  return allDocs().find((doc) => doc.slug === slug);
}

export interface DocGroup {
  title: string;
  description: string;
  docs: Doc[];
}

export function docGroups(): DocGroup[] {
  const groups: DocGroup[] = [];
  for (const doc of allDocs()) {
    let group = groups.find((g) => g.title === doc.section);
    if (!group) {
      group = { title: doc.section, description: SECTIONS.find((s) => s.title === doc.section)?.description ?? '', docs: [] };
      groups.push(group);
    }
    group.docs.push(doc);
  }
  return groups;
}

export function neighbours(slug: string): { previous?: Doc; next?: Doc } {
  const docs = allDocs();
  const index = docs.findIndex((doc) => doc.slug === slug);
  if (index === -1) return {};
  return { previous: docs[index - 1], next: docs[index + 1] };
}

export function docHref(slug: string): string {
  return `/docs/${slug}`;
}

/**
 * The Markdown source of a page. The natural address is used rather than the
 * `/docs/raw/` route it rewrites to: on Workers only the rewritten form is
 * served from the prerendered cache.
 */
export function rawHref(slug: string): string {
  return `/docs/${slug}.md`;
}


/** The serialisable shape the sidebar needs. */
export interface NavGroup {
  title: string;
  items: Array<{ title: string; href: string }>;
}

export function docsNav(): NavGroup[] {
  return docGroups().map((group) => ({ title: group.title, items: group.docs.map((doc) => ({ title: doc.title, href: docHref(doc.slug) })) }));
}
