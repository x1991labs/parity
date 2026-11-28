'use client';

import { useEffect, useRef } from 'react';

export interface Hotkey {
  /** e.g. `j`, `shift+/`, `mod+k` (mod = ⌘ on macOS, Ctrl elsewhere), or a sequence `g p`. */
  keys: string;
  handler: (event: KeyboardEvent) => void;
  /** Fire even while typing in an input. Default false. */
  inInputs?: boolean;
  description?: string;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function chord(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.metaKey || event.ctrlKey) parts.push('mod');
  if (event.altKey) parts.push('alt');
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key.toLowerCase();
  // Shift is implied by the character for printable keys (`?`), explicit for the rest.
  if (event.shiftKey && key.length > 1) parts.push('shift');
  parts.push(key === ' ' ? 'space' : key);
  return parts.join('+');
}

/**
 * Keyboard shortcuts for the lifetime of a component. Single chords and
 * two-key sequences (`g p`) are supported; sequences time out after 900 ms.
 */
export function useHotkeys(hotkeys: Hotkey[], enabled = true) {
  const ref = useRef(hotkeys);
  ref.current = hotkeys;
  useEffect(() => {
    if (!enabled) return;
    let pending: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const typing = isTyping(event.target);
      const current = chord(event);
      const candidates = ref.current.filter((h) => !typing || h.inInputs);
      if (pending) {
        const sequence = `${pending} ${current}`;
        pending = null;
        clearTimeout(timer);
        const match = candidates.find((h) => h.keys === sequence);
        if (match) {
          event.preventDefault();
          match.handler(event);
          return;
        }
      }
      const direct = candidates.find((h) => h.keys === current);
      if (direct) {
        event.preventDefault();
        direct.handler(event);
        return;
      }
      if (!typing && candidates.some((h) => h.keys.startsWith(`${current} `))) {
        pending = current;
        timer = setTimeout(() => (pending = null), 900);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      clearTimeout(timer);
    };
  }, [enabled]);
}
