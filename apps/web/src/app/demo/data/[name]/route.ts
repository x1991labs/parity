// Demonstration data for the public demo and the landing page. Every file is a
// real engine report produced against the Shop API example (see
// scripts/make-fixtures.mjs). Rendered once at build time; nothing here reads
// user data or requires a session.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Report } from '@x1991/parity-report';
import { runMetaFromReport } from '@/components/workspace/model';

export const dynamic = 'force-static';
export const dynamicParams = false;

const DIR = path.join(process.cwd(), 'fixtures/reports');

function names(): string[] {
  try {
    return readdirSync(DIR)
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.replace(/\.json$/, ''))
      .sort();
  } catch {
    return [];
  }
}

export function generateStaticParams() {
  return [{ name: 'index.json' }, ...names().map((name) => ({ name: `${name}.json` }))];
}

export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' };
  if (name === 'index.json') {
    const runs = names()
      .map((file) => runMetaFromReport(JSON.parse(readFileSync(path.join(DIR, `${file}.json`), 'utf8')) as Report, file))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return new Response(JSON.stringify({ runs }), { headers });
  }
  const file = name.replace(/\.json$/, '');
  if (!names().includes(file)) return new Response('{"error":{"code":"not_found","message":"No such demo report"}}', { status: 404, headers });
  return new Response(readFileSync(path.join(DIR, `${file}.json`), 'utf8'), { headers });
}
