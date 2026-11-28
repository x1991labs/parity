// https://llmstxt.org — a plain-text map of the documentation for language models.
import { docGroups, rawHref } from '@/lib/docs/source';
import { SITE } from '@/lib/site';

export const dynamic = 'force-static';

export function GET() {
  const lines = [
    `# ${SITE.name}`,
    '',
    `> ${SITE.description} Parity is a command-line tool by ${SITE.company} that sends the same scenarios to two versions of an API (a baseline and a candidate), compares the responses under configurable rules, and reports behavioural changes, environment errors and inconclusive results as three separate outcomes.`,
    '',
    `Parity is pre-release (v${SITE.version}). It is proprietary and not distributed publicly yet; prebuilt binaries are planned for the first public release. Today it runs on the user's machine or CI runner and needs no account; managed cloud execution is planned. It compares the scenarios it is given and does not prove that two versions are equivalent. An optional hosted workspace receives redacted reports only.`,
    '',
  ];
  for (const group of docGroups()) {
    lines.push(`## ${group.title}`, '');
    for (const doc of group.docs) lines.push(`- [${doc.title}](${SITE.url}${rawHref(doc.slug)}): ${doc.description}`);
    lines.push('');
  }
  lines.push('## Optional', '', `- [Interactive demo](${SITE.url}/demo): the hosted workspace on demonstration data`, `- [Pricing](${SITE.url}/pricing): the CLI is free; hosted plans and their status`, '');
  return new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300' } });
}
