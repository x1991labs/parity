/** Facts about the public site, used for metadata, structured data and links. */
export const SITE = {
  name: 'Parity',
  tagline: 'Behavioural testing for modern software teams',
  description: 'Compare API implementations, understand regressions and review behavioural changes before merging.',
  url: process.env.NEXT_PUBLIC_SITE_URL ?? 'https://parity.x1991labs.com',
  company: 'x1991 Labs',
  version: '0.1.0',
  /**
   * Pre-launch, site-only deployment (NEXT_PUBLIC_PARITY_SITE_ONLY=1 at build
   * time): the public pages are served, the workspace and the API are not, the
   * repository is still private. Links to things a visitor cannot reach are
   * hidden and a notice says so.
   */
  preLaunch: process.env.NEXT_PUBLIC_PARITY_SITE_ONLY === '1',
} as const;
