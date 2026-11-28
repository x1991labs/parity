import type { APIRoute } from 'astro';
import { company, policies } from '../config/site';

/** Every indexable page. Policy pages appear once they are configured. */
const paths = ['/', policies.privacy, policies.terms].filter((path): path is string => path !== null);

export const GET: APIRoute = () => {
  const urls = paths.map((path) => `  <url><loc>${new URL(path, company.url).href}</loc></url>`).join('\n');
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
};
