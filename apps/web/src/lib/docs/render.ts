// Markdown → HTML for documentation pages.
//
// The output is injected with dangerouslySetInnerHTML, so this module is the
// trust boundary: raw HTML in the source is escaped, link and image targets are
// restricted to http(s), site-relative paths and anchors, and everything else
// is produced by marked's own (escaping) renderers or by Shiki.
import { Marked, type Token, type Tokens } from 'marked';
import { SITE } from '@/lib/site';
import { highlight, normaliseLanguage } from './highlight';
import type { Doc } from './source';

export interface TocEntry {
  id: string;
  text: string;
  depth: 2 | 3;
}

export interface SearchSection {
  /** Anchor id; empty for the text before the first heading. */
  id: string;
  heading: string;
  text: string;
}

export interface RenderedDoc {
  html: string;
  toc: TocEntry[];
  sections: SearchSection[];
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

/** Visible text of inline tokens (code spans and emphasis flattened). */
function plain(tokens: Token[] | undefined, fallback = ''): string {
  if (!tokens) return fallback;
  let out = '';
  for (const token of tokens) {
    if ('tokens' in token && token.tokens) out += plain(token.tokens);
    else if (token.type === 'codespan' || token.type === 'text' || token.type === 'escape') out += unescapeEntities((token as Tokens.Text).text);
    else if (token.type === 'br') out += ' ';
  }
  return out;
}

function unescapeEntities(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/**
 * Resolves a link written in a doc. Docs link to each other with relative
 * `.md` paths so they also work on GitHub; here those become site routes, and
 * relative links that leave `docs/` point at the repository.
 * Returns undefined for anything that is not http(s), relative or an anchor.
 */
export function resolveHref(href: string, docFile: string): { href: string; external: boolean } | undefined {
  const value = href.trim();
  if (value.startsWith('#')) return { href: value, external: false };
  if (/^https?:\/\//i.test(value)) {
    const own = value.startsWith(SITE.url);
    return own ? { href: value.slice(SITE.url.length) || '/', external: false } : { href: value, external: true };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return undefined; // javascript:, data:, mailto:, protocol-relative…
  if (value.startsWith('/')) return { href: value, external: false };
  const [pathPart = '', hash = ''] = value.split('#');
  const segments = docFile.split('/').slice(0, -1);
  for (const part of pathPart.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  const resolved = segments.join('/');
  const suffix = hash ? `#${hash}` : '';
  if (resolved.startsWith('docs/') && resolved.endsWith('.md')) return { href: `/docs/${resolved.slice(5, -3)}${suffix}`, external: false };
  const kind = /\.[a-z0-9]+$/i.test(resolved) ? 'blob' : 'tree';
  return { href: `${SITE.repository}/${kind}/main/${resolved}${suffix}`, external: true };
}

interface HeadingWithId extends Tokens.Heading {
  id?: string;
}
interface CodeWithHtml extends Tokens.Code {
  highlighted?: string;
}

function collectText(token: Token): string {
  switch (token.type) {
    case 'paragraph':
    case 'text':
      return plain((token as Tokens.Paragraph).tokens, (token as Tokens.Text).text);
    case 'blockquote':
      return ((token as Tokens.Blockquote).tokens ?? []).map(collectText).join(' ');
    case 'list':
      return (token as Tokens.List).items.map((item) => item.tokens.map(collectText).join(' ')).join(' ');
    case 'table': {
      const table = token as Tokens.Table;
      return [...table.header, ...table.rows.flat()].map((cell) => plain(cell.tokens)).join(' ');
    }
    case 'code':
      // Commands and configuration keys are worth finding; long output is not.
      return (token as Tokens.Code).text.length <= 400 ? (token as Tokens.Code).text : '';
    default:
      return '';
  }
}

const COPY_ICON =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg>';

export async function renderDoc(doc: Pick<Doc, 'body' | 'file'>): Promise<RenderedDoc> {
  const marked = new Marked({ gfm: true, breaks: false });
  const tokens = marked.lexer(doc.body);

  // The page template renders the title from front matter; drop a duplicate leading h1.
  const firstContent = tokens.findIndex((token) => token.type !== 'space');
  if (firstContent !== -1 && tokens[firstContent]!.type === 'heading' && (tokens[firstContent] as Tokens.Heading).depth === 1) tokens.splice(firstContent, 1);

  const toc: TocEntry[] = [];
  const sections: SearchSection[] = [{ id: '', heading: '', text: '' }];
  const used = new Map<string, number>();
  const highlights: Promise<void>[] = [];

  for (const token of tokens) {
    if (token.type === 'heading') {
      const heading = token as HeadingWithId;
      const text = plain(heading.tokens, heading.text);
      if (heading.depth === 2 || heading.depth === 3) {
        const base = slugify(text) || 'section';
        const seen = used.get(base) ?? 0;
        used.set(base, seen + 1);
        heading.id = seen === 0 ? base : `${base}-${seen}`;
        toc.push({ id: heading.id, text, depth: heading.depth });
        sections.push({ id: heading.id, heading: text, text: '' });
      } else {
        sections[sections.length - 1]!.text += ` ${text}`;
      }
      continue;
    }
    const text = collectText(token);
    if (text) sections[sections.length - 1]!.text += ` ${text}`;
  }

  marked.walkTokens(tokens, (token) => {
    if (token.type === 'code') {
      const code = token as CodeWithHtml;
      highlights.push(
        highlight(code.text, code.lang).then((html) => {
          code.highlighted = html;
        }),
      );
    }
  });
  await Promise.all(highlights);

  marked.use({
    renderer: {
      // Raw HTML in Markdown is shown as text, never interpreted.
      html({ text }: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(text);
      },
      heading(token: Tokens.Heading) {
        const { id } = token as HeadingWithId;
        const inner = this.parser.parseInline(token.tokens);
        if (!id) return `<h${token.depth}>${inner}</h${token.depth}>\n`;
        return `<h${token.depth} id="${escapeHtml(id)}" class="doc-heading"><a href="#${escapeHtml(id)}" class="doc-anchor" aria-label="Link to this section">#</a>${inner}</h${token.depth}>\n`;
      },
      link({ href, title, tokens: children }: Tokens.Link) {
        const inner = this.parser.parseInline(children);
        const resolved = resolveHref(href, doc.file);
        if (!resolved) return inner;
        const attrs = resolved.external ? ' target="_blank" rel="noopener noreferrer"' : '';
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(resolved.href)}"${titleAttr}${attrs}>${inner}</a>`;
      },
      image({ href, title, text }: Tokens.Image) {
        const resolved = resolveHref(href, doc.file);
        if (!resolved) return escapeHtml(text);
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<img src="${escapeHtml(resolved.href)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy">`;
      },
      code(token: Tokens.Code) {
        const lang = normaliseLanguage(token.lang);
        const body = (token as CodeWithHtml).highlighted ?? `<pre><code>${escapeHtml(token.text)}</code></pre>`;
        const label = lang === 'text' ? '' : `<span class="doc-code-lang">${escapeHtml(lang)}</span>`;
        return `<div class="doc-code" data-lang="${escapeHtml(lang)}">${label}<button type="button" class="doc-copy" data-copy aria-label="Copy code">${COPY_ICON}<span data-copy-label>Copy</span></button>${body}</div>\n`;
      },
      table(token: Tokens.Table) {
        const cell = (c: Tokens.TableCell, tag: 'th' | 'td') => {
          const align = c.align ? ` style="text-align:${c.align}"` : '';
          return `<${tag}${align}>${this.parser.parseInline(c.tokens)}</${tag}>`;
        };
        const head = `<tr>${token.header.map((c) => cell(c, 'th')).join('')}</tr>`;
        const body = token.rows.map((row) => `<tr>${row.map((c) => cell(c, 'td')).join('')}</tr>`).join('\n');
        return `<div class="doc-table" tabindex="0" role="region" aria-label="Table"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>\n`;
      },
    },
  });

  const html = marked.parser(tokens);
  for (const section of sections) section.text = section.text.replace(/\s+/g, ' ').trim();
  return { html, toc, sections: sections.filter((s) => s.id || s.text) };
}

/** Serialises JSON-LD for a `<script>` tag without letting the payload close it. */
export function jsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
