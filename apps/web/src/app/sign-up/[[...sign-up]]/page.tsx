import type { Metadata } from 'next';
import Link from 'next/link';
import { SignUp } from '@clerk/nextjs';
import { Suspense } from 'react';

export const metadata: Metadata = { title: 'Create a workspace', robots: { index: false } };

export default function Page() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg px-4 py-10">
      <Link href="/" className="text-[14px] font-semibold tracking-[-0.01em] text-fg">
        Parity
      </Link>
      <Suspense>
        <SignUp />
      </Suspense>
      <p className="max-w-xs text-center text-[12px] leading-relaxed text-fg-3">
        The CLI needs no account.{' '}
        <Link href="/docs/quickstart" className="x-link text-fg-2">
          Run Parity locally
        </Link>
      </p>
    </div>
  );
}
