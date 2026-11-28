import type { HTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { cn } from './cn';

/** A keyboard key. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-line bg-surface px-1 font-mono text-[10.5px] leading-none text-fg-2',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export type Tone = 'neutral' | 'ok' | 'bad' | 'warn';

const toneText: Record<Tone, string> = { neutral: 'text-fg-2', ok: 'text-ok', bad: 'text-bad', warn: 'text-warn' };
const toneSoft: Record<Tone, string> = { neutral: 'bg-hover', ok: 'bg-ok-soft', bad: 'bg-bad-soft', warn: 'bg-warn-soft' };

/** A small label. Tone is for meaning only; default is neutral. */
export function Badge({ tone = 'neutral', outline, className, children, ...rest }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone; outline?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 text-[11px] font-medium leading-none',
        outline ? 'border border-line text-fg-2' : cn(toneSoft[tone], toneText[tone]),
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

/**
 * Status mark. Shape carries the meaning as well as colour, so it reads
 * without colour vision: filled = settled, ring = open question, dash = not run.
 */
export function StatusDot({ tone = 'neutral', shape = 'filled', className, label }: { tone?: Tone; shape?: 'filled' | 'ring' | 'dash'; className?: string; label?: string }) {
  const color = { neutral: 'var(--x-fg-3)', ok: 'var(--x-ok)', bad: 'var(--x-bad)', warn: 'var(--x-warn)' }[tone];
  return (
    <span role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} className={cn('inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center', className)}>
      {shape === 'dash' ? (
        <span className="h-[1.5px] w-2 rounded-full" style={{ background: color }} />
      ) : (
        <span
          className="h-[7px] w-[7px] rounded-full"
          style={shape === 'ring' ? { boxShadow: `inset 0 0 0 1.5px ${color}` } : { background: color }}
        />
      )}
    </span>
  );
}

const control =
  'w-full rounded-[var(--x-radius)] border border-line-strong bg-raised px-2.5 text-[13px] text-fg placeholder:text-fg-3 ' +
  'transition-[border-color,box-shadow] duration-[var(--x-fast)] hover:border-fg-3 focus:border-fg-2 focus:outline-none ' +
  'disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-bad';

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(control, 'h-8', className)} {...rest} />;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(control, 'min-h-20 py-1.5 leading-relaxed', className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cn(control, 'h-8 appearance-none bg-[length:10px] bg-[right_10px_center] bg-no-repeat pr-7', className)} style={{ backgroundImage: 'var(--x-chevron)' }} {...rest}>
      {children}
    </select>
  );
}

/** Label + control + hint/error, wired for accessibility. */
export function Field({ label, hint, error, htmlFor, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; htmlFor?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <label htmlFor={htmlFor} className="text-[12.5px] font-medium text-fg">
        {label}
      </label>
      {children}
      {error ? <p className="text-[12px] text-bad">{error}</p> : hint ? <p className="text-[12px] leading-relaxed text-fg-3">{hint}</p> : null}
    </div>
  );
}

/** Mutually exclusive choices shown inline. */
export function Segmented<T extends string>({ value, onChange, options, size = 'md', label, className }: { value: T; onChange: (value: T) => void; options: Array<{ value: T; label: ReactNode; title?: string; disabled?: boolean }>; size?: 'sm' | 'md'; label: string; className?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('inline-flex rounded-[var(--x-radius)] border border-line bg-surface p-[2px]', className)}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.title}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded-[4px] px-2 font-medium transition-colors duration-[var(--x-fast)] disabled:opacity-40',
              size === 'sm' ? 'h-[22px] text-[11.5px]' : 'h-6 text-[12.5px]',
              active ? 'bg-raised text-fg shadow-[0_0_0_1px_var(--x-line-strong)]' : 'text-fg-2 hover:text-fg',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** What to show when there is nothing to show: say why, and what to do next. */
export function EmptyState({ title, children, action, className }: { title: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('mx-auto flex max-w-md flex-col items-start gap-2 py-16', className)}>
      <h3 className="text-[14px] font-medium text-fg">{title}</h3>
      {children ? <div className="text-[13px] leading-relaxed text-fg-2">{children}</div> : null}
      {action ? <div className="mt-2 flex items-center gap-2">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn('animate-pulse rounded-[4px] bg-hover', className)} />;
}

/** A thin section heading used above groups of settings or lists. */
export function SectionTitle({ children, aside, className }: { children: ReactNode; aside?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-baseline justify-between gap-4 border-b border-line pb-2', className)}>
      <h2 className="text-[13px] font-medium text-fg">{children}</h2>
      {aside ? <div className="text-[12px] text-fg-3">{aside}</div> : null}
    </div>
  );
}
