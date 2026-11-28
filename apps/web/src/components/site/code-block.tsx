import type { ReactNode } from 'react';
import { cn } from '@x1991/ui';
import { highlight } from '@/lib/docs/highlight';
import { CopyButton } from './copy-button';

/**
 * A framed code sample with a title bar. Highlighted on the server; the only
 * client code is the copy button. `copy` overrides what is copied (for
 * transcripts where only the command should be).
 */
export async function CodeBlock({ code, lang, title, copy, className, aside }: { code: string; lang?: string; title?: ReactNode; copy?: string | false; className?: string; aside?: ReactNode }) {
  const html = await highlight(code, lang);
  return (
    <figure className={cn('min-w-0 overflow-hidden rounded-[8px] border border-line bg-surface', className)}>
      <figcaption className="flex h-9 items-center justify-between gap-3 border-b border-line pl-3.5 pr-1.5">
        <span className="min-w-0 truncate font-mono text-[11.5px] text-fg-3">{title}</span>
        <span className="flex shrink-0 items-center gap-2">
          {aside}
          {copy === false ? null : <CopyButton text={copy ?? code} />}
        </span>
      </figcaption>
      <div className="overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.65] [&_pre]:outline-none" dangerouslySetInnerHTML={{ __html: html }} />
    </figure>
  );
}
