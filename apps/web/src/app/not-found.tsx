import type { Metadata } from 'next';
import Link from 'next/link';
import { buttonClass } from '@x1991/ui';
import { SiteFooter } from '@/components/site/site-footer';
import { SiteHeader } from '@/components/site/site-header';
import '@/components/site/site.css';

export const metadata: Metadata = { title: 'Page not found', robots: { index: false, follow: true } };

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader />
      <main id="content" className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col justify-center px-5 py-20">
        <p className="font-mono text-[12px] text-fg-3">404</p>
        <h1 className="mt-3 text-[28px] font-semibold tracking-[-0.02em] text-fg">This page does not exist</h1>
        <p className="mt-2 max-w-[480px] text-[15px] leading-relaxed text-fg-2">The address may be mistyped, or the page may have moved while Parity is pre-release.</p>
        <div className="mt-6 flex flex-wrap gap-2.5">
          <Link href="/" className={buttonClass('primary', 'lg')}>
            Go to the home page
          </Link>
          <Link href="/docs" className={buttonClass('secondary', 'lg')}>
            Browse the documentation
          </Link>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
