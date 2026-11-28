/**
 * Renders every template × fixture to packages/email/previews/ (gitignored):
 *   <product>-<name>[-<fixture>].html  and  .txt
 * Open the HTML in a browser and toggle the OS appearance to check light and dark.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { renderEmail, templates } from '../src/registry.ts';
import type { TemplateId } from '../src/types.ts';

const outDir = fileURLToPath(new URL('../previews/', import.meta.url));
await mkdir(outDir, { recursive: true });

for (const id of Object.keys(templates) as TemplateId[]) {
  for (const [fixture, props] of Object.entries(templates[id].fixtures)) {
    const base = `${id.replace('/', '-')}${fixture === 'default' ? '' : `-${fixture}`}`;
    const { subject, html, text } = await renderEmail(id, props);
    await writeFile(join(outDir, `${base}.html`), html, 'utf8');
    await writeFile(join(outDir, `${base}.txt`), `Subject: ${subject}\n\n${text}`, 'utf8');
    console.log(`${base}.html  —  ${subject}`);
  }
}
