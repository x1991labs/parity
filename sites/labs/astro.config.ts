import { defineConfig } from 'astro/config';
import { company } from './src/config/site';

// Fully static: every page is HTML at build time and ships no client JavaScript.
export default defineConfig({
  site: company.url,
  output: 'static',
  trailingSlash: 'ignore',
  compressHTML: true,
  build: { inlineStylesheets: 'always', assets: 'assets' },
  devToolbar: { enabled: false },
});
