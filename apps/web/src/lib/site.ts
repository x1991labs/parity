/** Facts about the public site, used for metadata, structured data and links. */
export const SITE = {
  name: 'Parity',
  tagline: 'Your code changed. Did its behaviour?',
  description: 'Parity compares how your APIs actually behave, catching unintended changes before they reach production.',
  url: process.env.NEXT_PUBLIC_SITE_URL ?? 'https://parity.x1991labs.com',
  repository: 'https://github.com/x1991labs/parity',
  company: 'x1991 Labs',
  version: '0.1.0',
} as const;
