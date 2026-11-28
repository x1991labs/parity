'use client';

import { useRef, type MouseEvent } from 'react';
import { copyText } from './copy-button';

/**
 * Rendered Markdown. The HTML is produced at build time by lib/docs/render
 * (raw HTML escaped, links restricted); the only behaviour added here is the
 * copy button on code blocks, handled by one delegated listener.
 */
export function DocArticle({ html }: { html: string }) {
  const timers = useRef(new WeakMap<Element, ReturnType<typeof setTimeout>>());
  const onClick = async (event: MouseEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-copy]');
    if (!button) return;
    const code = button.parentElement?.querySelector('pre');
    const label = button.querySelector<HTMLElement>('[data-copy-label]');
    if (!code || !label) return;
    const ok = await copyText(code.textContent ?? '');
    label.textContent = ok ? 'Copied' : 'Press ⌘C';
    clearTimeout(timers.current.get(button));
    timers.current.set(
      button,
      setTimeout(() => {
        label.textContent = 'Copy';
      }, 1600),
    );
  };
  return <div className="x-prose" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
