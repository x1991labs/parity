// Syntax highlighting with Shiki, rendered at build time. Two monochrome themes
// are emitted as CSS variables (`--shiki-light` / `--shiki-dark`, wired up in
// globals.css), so switching theme never re-highlights.
import { createHighlighter, type Highlighter, type ThemeRegistration } from 'shiki';

const LANGUAGES = ['bash', 'yaml', 'json', 'rust', 'ts', 'xml', 'markdown'] as const;
const ALIASES: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', yml: 'yaml', typescript: 'ts', md: 'markdown', console: 'text', txt: 'text', '': 'text' };

function theme(name: string, type: 'light' | 'dark', fg: string, fg2: string, fg3: string): ThemeRegistration {
  return {
    name,
    type,
    colors: { 'editor.foreground': fg, 'editor.background': '#00000000' },
    tokenColors: [
      { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: fg3 } },
      { scope: ['string', 'string.unquoted', 'constant.other.symbol', 'markup.inline.raw'], settings: { foreground: fg2 } },
      { scope: ['punctuation', 'meta.brace', 'keyword.operator'], settings: { foreground: fg3 } },
      { scope: ['entity.name.tag', 'support.type.property-name', 'entity.name.function', 'entity.name.command', 'keyword', 'storage', 'constant.numeric', 'constant.language', 'variable'], settings: { foreground: fg } },
    ],
  };
}

const LIGHT = theme('x-light', 'light', '#1a1917', '#5f5c55', '#6f6b63');
const DARK = theme('x-dark', 'dark', '#ededeb', '#a1a19c', '#8a8a85');

let pending: Promise<Highlighter> | undefined;

function highlighter(): Promise<Highlighter> {
  pending ??= createHighlighter({ themes: [LIGHT, DARK], langs: [...LANGUAGES] });
  return pending;
}

export function normaliseLanguage(lang: string | undefined): string {
  const name = (lang ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
  const resolved = ALIASES[name] ?? name;
  return (LANGUAGES as readonly string[]).includes(resolved) ? resolved : 'text';
}

/** Returns `<pre class="shiki …"><code>…</code></pre>`. Unknown languages render as plain text. */
export async function highlight(code: string, lang?: string): Promise<string> {
  const shiki = await highlighter();
  return shiki.codeToHtml(code.replace(/\n+$/, ''), {
    lang: normaliseLanguage(lang),
    themes: { light: 'x-light', dark: 'x-dark' },
    defaultColor: false,
  });
}
