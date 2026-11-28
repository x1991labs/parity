import { cn } from '@x1991/ui';

/** The Parity mark: two bars, the second one lighter — a baseline and a candidate. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-2 text-[14px] font-semibold tracking-[-0.01em] text-fg', className)}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="shrink-0">
        <rect x="1.5" y="3" width="13" height="3.5" rx="1" fill="currentColor" />
        <rect x="1.5" y="9.5" width="13" height="3.5" rx="1" fill="currentColor" opacity="0.38" />
      </svg>
      Parity
    </span>
  );
}
