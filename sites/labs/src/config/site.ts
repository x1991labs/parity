/**
 * The single source of truth for everything the website states as fact:
 * the company, its contact address, its policies and its products.
 *
 * To launch a product, change its `status` to 'available'. Nothing else needs
 * to change: the directory, the sitemap-independent structured data and the
 * link treatment all follow from this file.
 */

export type ProductStatus = 'available' | 'in-development';

export interface Product {
  name: string;
  description: string;
  /** Host name only, without a scheme. */
  domain: string;
  /**
   * 'available' renders the product as an external link.
   * 'in-development' renders a label and no link, so the site never points at
   * a page that does not exist.
   */
  status: ProductStatus;
}

export const company = {
  /** Trading name, used in prose, titles and the copyright line. */
  name: 'x1991 Labs',
  /** Lowercase typographic wordmark. */
  wordmark: 'x1991 labs.',
  /**
   * Registered legal name. Leave null until incorporation is confirmed; when
   * set, it replaces `name` in the copyright line and is added to the
   * Organization structured data.
   */
  legalName: null as string | null,
  url: 'https://x1991labs.com',
  email: 'hello@x1991labs.com',
  copyrightYear: 2026,
  title: 'x1991 Labs — Tools for people who build things',
  statement: 'x1991 Labs is an independent software company building tools for people who build things.',
  description:
    'x1991 Labs is an independent software company building thoughtfully designed developer tools for independent developers and small engineering teams.',
} as const;

/**
 * Policy pages. Set a path (for example '/privacy') only once an accurate
 * policy is published at it; null keeps the link out of the footer.
 */
export const policies = {
  privacy: null as string | null,
  terms: null as string | null,
};

export const products: readonly Product[] = [
  {
    name: 'Parity',
    description: 'Understand how your software changes.',
    domain: 'parity.x1991labs.com',
    status: 'in-development',
  },
  {
    name: 'Echo',
    description: 'Simulate the systems you depend on.',
    domain: 'echo.x1991labs.com',
    status: 'in-development',
  },
  {
    name: 'Trace',
    description: 'See where every event goes.',
    domain: 'trace.x1991labs.com',
    status: 'in-development',
  },
  {
    name: 'Fixture',
    description: 'Make application state reproducible.',
    domain: 'fixture.x1991labs.com',
    status: 'in-development',
  },
  {
    name: 'Toggle',
    description: 'Ship when you’re ready.',
    domain: 'toggle.x1991labs.com',
    status: 'in-development',
  },
  {
    name: 'Stack',
    description: 'Your entire development environment, on demand.',
    domain: 'stack.x1991labs.com',
    status: 'in-development',
  },
];

export const statusLabel: Record<ProductStatus, string> = {
  available: 'Available',
  'in-development': 'In development',
};
