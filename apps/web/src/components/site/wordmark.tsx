import { cn } from '@x1991/ui';

/** The Parity mark: two bars, a baseline and a candidate. The candidate takes the brand colour. */
export function Wordmark({ className, size = 'site' }: { className?: string; size?: 'site' | 'app' }) {
  const px = size === 'site' ? 20 : 16;
  return (
    <span className={cn('flex items-center gap-2 font-semibold tracking-[-0.01em] text-fg', size === 'site' ? 'text-[17px]' : 'text-[13.5px]', className)}>
      <svg width={px} height={px} viewBox="0 0 16 16" aria-hidden className="shrink-0">
        <rect x="1.5" y="3" width="13" height="3.5" rx="1" fill="currentColor" />
        <rect x="1.5" y="9.5" width="13" height="3.5" rx="1" fill="var(--x-accent)" />
      </svg>
      Parity
    </span>
  );
}
