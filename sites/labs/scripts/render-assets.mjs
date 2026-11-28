// Renders the raster brand assets that are committed under public/:
//   og.png (1200×630), icon-512.png, apple-touch-icon.png (180), favicon.ico (32)
//
// They are drawn from the same wordmark, statement, palette and typeface as the
// site, by a headless Chromium. Run it only when one of those changes:
//
//   CHROME_PATH=/path/to/chrome npm run assets
//
// CHROME_PATH may point at Chrome, Chromium or Playwright's chrome-headless-shell.
// The build does not depend on this script.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME_PATH;
if (!chrome) {
  console.error('Set CHROME_PATH to a Chrome or Chromium binary.');
  process.exit(1);
}

// Keep in step with src/config/site.ts and src/styles/tokens.css.
const WORDMARK = 'x1991 labs.';
const STATEMENT = 'An independent software company building tools for people who build things.';
const BG = '#f7f7f2';
const FG = '#191919';
const MUTED = '#686868';

const font = pathToFileURL(join(root, 'node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2')).href;
const work = mkdtempSync(join(tmpdir(), 'x1991-assets-'));

function render(name, width, height, html, { transparent = false } = {}) {
  const page = join(work, `${name}.html`);
  const out = join(work, `${name}.png`);
  writeFileSync(
    page,
    `<!doctype html><meta charset="utf-8"><style>
      @font-face { font-family: Geist; src: url('${font}') format('woff2-variations'); font-weight: 100 900; }
      html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; }
      body { font-family: Geist, sans-serif; -webkit-font-smoothing: antialiased; }
    </style>${html}`,
  );
  execFileSync(
    chrome,
    [
      '--headless',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      ...(transparent ? ['--default-background-color=00000000'] : []),
      '--virtual-time-budget=2000',
      `--screenshot=${out}`,
      pathToFileURL(page).href,
    ],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
}

/** The favicon mark: a lowercase x and a full stop. `radius` is in 32-unit space. */
const mark = (size, radius) => `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}" style="display:block">
    <rect width="32" height="32" rx="${radius}" fill="${FG}"/>
    <path d="M8.5 11.5l9 10M17.5 11.5l-9 10" fill="none" stroke="${BG}" stroke-width="2.4" stroke-linecap="round"/>
    <circle cx="23" cy="20.6" r="1.7" fill="${BG}"/>
  </svg>`;

const og = render(
  'og',
  1200,
  630,
  `<div style="box-sizing:border-box;width:1200px;height:630px;padding:76px 88px 80px;background:${BG};color:${FG};display:flex;flex-direction:column;justify-content:space-between">
     <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:27px;letter-spacing:-0.015em">
       <span style="font-weight:500">${WORDMARK}</span>
       <span style="color:${MUTED}">x1991labs.com</span>
     </div>
     <div style="max-width:900px;font-size:68px;line-height:1.12;letter-spacing:-0.03em;font-weight:400">${STATEMENT}</div>
   </div>`,
);

const icon512 = render('icon-512', 512, 512, mark(512, 7), { transparent: true });
const apple = render('apple-touch-icon', 180, 180, mark(180, 0));
const icon32 = render('icon-32', 32, 32, mark(32, 7), { transparent: true });

/** A single-image .ico that embeds the PNG as is (supported by every current browser). */
function ico(png, size) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count
  header.writeUInt8(size, 6);
  header.writeUInt8(size, 7);
  header.writeUInt8(0, 8); // palette
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // colour planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18); // offset of the image data
  return Buffer.concat([header, png]);
}

writeFileSync(join(root, 'public/og.png'), og);
writeFileSync(join(root, 'public/icon-512.png'), icon512);
writeFileSync(join(root, 'public/apple-touch-icon.png'), apple);
writeFileSync(join(root, 'public/favicon.ico'), ico(icon32, 32));
rmSync(work, { recursive: true, force: true });
console.log('Wrote public/og.png, icon-512.png, apple-touch-icon.png, favicon.ico');
