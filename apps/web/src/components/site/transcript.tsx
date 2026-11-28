import type { ReactNode } from 'react';
import { cn } from '@x1991/ui';
import { CopyButton } from './copy-button';

/**
 * A terminal transcript. Lines starting with an outcome glyph are toned the
 * way the CLI tones them (✗ changed, ! error, ? inconclusive, ✓ pass); the
 * rest is plain. Output shown with this component is copied from real runs.
 */
function tone(line: string): ReactNode {
  const match = /^(\s*)([✗!?✓○–])(\s.*)$/u.exec(line);
  if (match) {
    const cls = match[2] === '✗' || match[2] === '!' ? 'term-bad' : match[2] === '?' ? 'term-warn' : match[2] === '✓' ? 'term-ok' : 'term-dim';
    return (
      <>
        {match[1]}
        <span className={cls}>{match[2]}</span>
        {match[3]}
      </>
    );
  }
  if (/^\s*(…|policy:|warning:|note:|report |view )/.test(line)) return <span className="term-dim">{line}</span>;
  return line;
}

export function Transcript({ command, output, title, className }: { command: string; output: string; title?: ReactNode; className?: string }) {
  const lines = output.replace(/^\n+|\n+$/g, '').split('\n');
  return (
    <figure className={cn('min-w-0 overflow-hidden rounded-[8px] border border-line bg-surface', className)}>
      <figcaption className="flex h-9 items-center justify-between gap-3 border-b border-line pl-3.5 pr-1.5">
        <span className="min-w-0 truncate font-mono text-[11.5px] text-fg-3">{title ?? 'Terminal'}</span>
        <CopyButton text={command} label="Copy command" />
      </figcaption>
      <pre tabIndex={0} className="overflow-x-auto px-3.5 py-3 font-mono text-[12px] leading-[1.65] text-fg-2 outline-none focus-visible:outline-1" aria-label={`Output of ${command}`}>
        <span className="text-fg-3">$ </span>
        <span className="text-fg">{command}</span>
        {'\n\n'}
        {lines.map((line, index) => (
          <span key={index}>
            {tone(line)}
            {'\n'}
          </span>
        ))}
      </pre>
    </figure>
  );
}
