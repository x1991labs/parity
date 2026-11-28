'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { cn } from './cn';

/**
 * Modal dialog on the native <dialog> element: focus trapping, Escape and
 * inert background come from the platform.
 */
export function Dialog({ open, onClose, title, description, children, footer, width = 440, className }: { open: boolean; onClose: () => void; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode; width?: number; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
      style={{ width }}
      className={cn(
        'x-dialog m-auto max-h-[85vh] max-w-[calc(100vw-32px)] overflow-hidden rounded-[var(--x-radius-lg)] border border-line bg-raised p-0 text-fg shadow-[var(--x-shadow-pop)] backdrop:bg-[var(--x-overlay)]',
        className,
      )}
    >
      {open ? (
        <div className="flex max-h-[85vh] flex-col">
          <header className="px-5 pt-4">
            <h2 className="text-[14px] font-medium">{title}</h2>
            {description ? <p className="mt-1 text-[13px] leading-relaxed text-fg-2">{description}</p> : null}
          </header>
          {children ? <div className="overflow-auto px-5 py-4">{children}</div> : <div className="h-4" />}
          {footer ? <footer className="flex items-center justify-end gap-2 border-t border-line bg-surface px-5 py-3">{footer}</footer> : null}
        </div>
      ) : null}
    </dialog>
  );
}
