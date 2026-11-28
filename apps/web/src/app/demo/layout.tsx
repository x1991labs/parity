import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DemoShell } from './shell';

export const metadata: Metadata = {
  title: 'Interactive demo',
  description: 'Explore the Parity workspace with demonstration data: seven real comparison runs of the Shop API example, including the regressions Parity found.',
  alternates: { canonical: '/demo' },
};

export default function DemoLayout({ children }: { children: ReactNode }) {
  return <DemoShell>{children}</DemoShell>;
}
