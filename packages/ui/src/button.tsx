import type { ButtonHTMLAttributes, AnchorHTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

const base =
  'inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--x-radius)] font-medium ' +
  'transition-[background-color,border-color,color,opacity] duration-[var(--x-fast)] ' +
  'disabled:pointer-events-none disabled:opacity-45 aria-disabled:pointer-events-none aria-disabled:opacity-45';

const variants: Record<ButtonVariant, string> = {
  primary: 'bg-fg text-fg-inverse hover:opacity-88 active:opacity-80',
  secondary: 'border border-line-strong bg-raised text-fg hover:bg-surface active:bg-sunken',
  ghost: 'text-fg-2 hover:bg-hover hover:text-fg active:bg-active',
  danger: 'border border-line-strong bg-raised text-bad hover:bg-bad-soft',
};

const sizes: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-[12.5px]',
  md: 'h-8 px-3 text-[13px]',
  lg: 'h-10 px-4 text-sm',
};

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', className?: string) {
  return cn(base, variants[variant], sizes[size], className);
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Keyboard shortcut hint rendered after the label. */
  shortcut?: ReactNode;
}

export function Button({ variant, size, className, shortcut, children, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClass(variant, size, className)} {...rest}>
      {children}
      {shortcut ? <span className="ml-0.5 font-mono text-[11px] opacity-60">{shortcut}</span> : null}
    </button>
  );
}

export interface LinkButtonProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** An anchor styled as a button. Pair with your router's link via `asChild`-free composition: pass href. */
export function LinkButton({ variant, size, className, children, ...rest }: LinkButtonProps) {
  return (
    <a className={buttonClass(variant, size, className)} {...rest}>
      {children}
    </a>
  );
}
