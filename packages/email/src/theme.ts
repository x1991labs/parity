/**
 * Email design tokens. Mirrors the product UI (monochrome, warm off-white / near-black) but is
 * deliberately self-contained: email needs literal hex values inline, not CSS variables.
 *
 * Client-behaviour assumptions behind these choices:
 *  - Inline styles carry the LIGHT theme, so clients that ignore <style> / prefers-color-scheme
 *    (Gmail web, Outlook for Windows) show a complete, correct light email.
 *  - Clients that honour prefers-color-scheme (Apple Mail, iOS Mail, Outlook for Mac, Samsung
 *    Mail, Thunderbird…) get the designed dark palette through the `em-*` class hooks below.
 *  - Clients that force-invert instead (Gmail iOS fully, Gmail Android / Outlook Windows dark
 *    partially) derive colours from the light theme. Warm off-white and near-black invert to a
 *    dark grey / soft white pair, and the semantic colours are mid-luminance so they stay
 *    readable either way. The only pure value is the #FFFFFF card surface, always paired with
 *    #1A1917 text (never pure black), so a partial inversion cannot produce white-on-white.
 *  - No images, so there is nothing that can fail to invert or be blocked.
 */

export interface Palette {
  bg: string;
  surface: string;
  border: string;
  text: string;
  text2: string;
  text3: string;
  green: string;
  red: string;
  amber: string;
  buttonBg: string;
  buttonText: string;
}

export const light: Palette = {
  bg: '#FBFAF7',
  surface: '#FFFFFF',
  border: '#E4E1D9',
  text: '#1A1917',
  text2: '#5F5C55',
  text3: '#8E8A81',
  green: '#2F7D4F',
  red: '#B93A32',
  amber: '#A66A00',
  buttonBg: '#1A1917',
  buttonText: '#FBFAF7',
};

export const dark: Palette = {
  bg: '#0A0A0B',
  surface: '#111113',
  border: '#232326',
  text: '#EDEDEB',
  text2: '#A1A19C',
  text3: '#6E6E69',
  green: '#4CC38A',
  red: '#F2675F',
  amber: '#E2A336',
  buttonBg: '#EDEDEB',
  buttonText: '#0A0A0B',
};

export const font = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Helvetica, Arial, sans-serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

export const radius = { sm: 6, md: 8 };
export const maxWidth = 560;

/** Class hooks. Every element with a themed colour carries the inline light value AND one of these. */
export const cls = {
  bg: 'em-bg',
  surface: 'em-surface',
  border: 'em-border',
  text: 'em-text',
  text2: 'em-text-2',
  text3: 'em-text-3',
  green: 'em-green',
  red: 'em-red',
  amber: 'em-amber',
  button: 'em-button',
  outer: 'em-outer',
  card: 'em-card',
  stat: 'em-stat',
} as const;

export type Tone = 'text' | 'text2' | 'text3' | 'green' | 'red' | 'amber';

function darkRules(prefix: string): string {
  const p = prefix;
  return [
    `${p}.${cls.bg}{background-color:${dark.bg} !important}`,
    `${p}.${cls.surface}{background-color:${dark.surface} !important}`,
    `${p}.${cls.border}{border-color:${dark.border} !important}`,
    `${p}.${cls.text}{color:${dark.text} !important}`,
    `${p}.${cls.text2}{color:${dark.text2} !important}`,
    `${p}.${cls.text3}{color:${dark.text3} !important}`,
    `${p}.${cls.green}{color:${dark.green} !important}`,
    `${p}.${cls.red}{color:${dark.red} !important}`,
    `${p}.${cls.amber}{color:${dark.amber} !important}`,
    `${p}.${cls.button}{background-color:${dark.buttonBg} !important;color:${dark.buttonText} !important}`,
  ].join('');
}

/** Base rules every client may read. Kept in its own <style> so a parser choking on a later block cannot drop it. */
export const baseCss =
  `:root{color-scheme:light dark;supported-color-schemes:light dark}` +
  `body{margin:0;padding:0;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}` +
  `@media only screen and (max-width:480px){` +
  `.${cls.outer}{padding:20px 8px 28px !important}` +
  `.${cls.card}{padding:22px 18px !important}}` +
  `@media only screen and (max-width:359px){` +
  `.${cls.stat}{display:inline-block !important;width:50% !important;box-sizing:border-box !important;padding-bottom:10px !important}}`;

/** Designed dark theme for clients that honour prefers-color-scheme. */
export const darkCss = `@media (prefers-color-scheme:dark){${darkRules('')}}`;

/**
 * Outlook.com / Outlook mobile rewrite colours in dark mode and expose these attributes instead of
 * the media query: [data-ogsc] for text colours, [data-ogsb] for backgrounds. Separate <style>
 * block because some clients discard a whole block when they meet an attribute selector.
 */
export const outlookDarkCss = darkRules('[data-ogsc] ') + darkRules('[data-ogsb] ');
