'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn } from './cn';

interface ToastItem {
  id: number;
  message: ReactNode;
  tone: 'neutral' | 'bad';
}

const ToastContext = createContext<(message: ReactNode, tone?: 'neutral' | 'bad') => void>(() => {});

/** Brief, non-blocking confirmation. Announced politely to assistive technology. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const push = useCallback((message: ReactNode, tone: 'neutral' | 'bad' = 'neutral') => {
    const id = next.current++;
    setItems((current) => [...current.slice(-2), { id, message, tone }]);
    setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), tone === 'bad' ? 6000 : 3200);
  }, []);
  const value = useMemo(() => push, [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2">
        {items.map((item) => (
          <div
            key={item.id}
            role="status"
            className={cn(
              'x-toast pointer-events-auto max-w-sm rounded-[var(--x-radius)] border border-line bg-raised px-3 py-2 text-[13px] shadow-[var(--x-shadow-pop)]',
              item.tone === 'bad' ? 'text-bad' : 'text-fg',
            )}
          >
            {item.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
