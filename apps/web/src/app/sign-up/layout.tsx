import type { ReactNode } from 'react';
import { ClerkBoundary } from '@/components/auth/clerk-boundary';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return <ClerkBoundary>{children}</ClerkBoundary>;
}
