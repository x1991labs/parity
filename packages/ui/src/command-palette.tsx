'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn } from './cn';
import { Kbd } from './primitives';

export interface Command {
  id: string;
  title: string;
  /** Group heading, e.g. "Navigate". */
  group?: string;
  /** Secondary text shown after the title. */
  hint?: string;
  /** Extra words to match against. */
  keywords?: string;
  shortcut?: string[];
  run: () => void;
}

/** Subsequence match with a bonus for contiguous and word-start hits. Returns -1 for no match. */
export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let score = 0;
  let ti = 0;
  let streak = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi]!;
    const found = t.indexOf(ch, ti);
    if (found === -1) return -1;
    streak = found === ti ? streak + 1 : 0;
    score += 1 + streak * 2 + (found === 0 || /[\s/._:-]/.test(t[found - 1] ?? '') ? 3 : 0) - Math.min(found - ti, 5) * 0.2;
    ti = found + 1;
  }
  return score - t.length * 0.01;
}

export function CommandPalette({ open, onClose, commands, placeholder = 'Type a command or search…', emptyText = 'No matching commands.', footer }: { open: boolean; onClose: () => void; commands: Command[]; placeholder?: string; emptyText?: string; footer?: ReactNode }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) {
      setQuery('');
      setActive(0);
      node.showModal();
      input.current?.focus();
    }
    if (!open && node.open) node.close();
  }, [open]);

  const results = useMemo(() => {
    if (!query.trim()) return commands;
    return commands
      .map((command) => ({ command, score: Math.max(fuzzyScore(query, command.title), fuzzyScore(query, `${command.group ?? ''} ${command.keywords ?? ''} ${command.hint ?? ''}`) - 2) }))
      .filter((entry) => entry.score > -1)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.command);
  }, [commands, query]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  let lastGroup: string | undefined;
  return (
    <dialog
      ref={dialog}
      aria-label="Command palette"
      onClose={onClose}
      onMouseDown={(event) => {
        if (event.target === dialog.current) onClose();
      }}
      className="x-dialog mx-auto mt-[14vh] w-[560px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[10px] border border-line bg-raised p-0 text-fg shadow-[var(--x-shadow-pop)] backdrop:bg-[var(--x-overlay)]"
    >
      {open ? (
        <div
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) {
              event.preventDefault();
              setActive((i) => Math.min(results.length - 1, i + 1));
            } else if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) {
              event.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              run(results[active]);
            }
          }}
        >
          <input
            ref={input}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholder}
            role="combobox"
            aria-expanded="true"
            aria-controls="x-command-list"
            aria-activedescendant={results[active] ? `x-command-${results[active]!.id}` : undefined}
            autoComplete="off"
            spellCheck={false}
            className="h-12 w-full border-b border-line bg-transparent px-4 text-[14px] text-fg placeholder:text-fg-3 focus:outline-none"
          />
          <div ref={list} id="x-command-list" role="listbox" className="max-h-[340px] overflow-auto p-1.5">
            {results.length === 0 ? <p className="px-3 py-6 text-center text-[13px] text-fg-3">{emptyText}</p> : null}
            {results.map((command, index) => {
              const heading = !query.trim() && command.group !== lastGroup ? command.group : undefined;
              lastGroup = command.group;
              return (
                <div key={command.id}>
                  {heading ? <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{heading}</div> : null}
                  <button
                    type="button"
                    id={`x-command-${command.id}`}
                    role="option"
                    aria-selected={index === active}
                    data-active={index === active}
                    onMouseMove={() => setActive(index)}
                    onClick={() => run(command)}
                    className={cn('flex h-8 w-full items-center gap-2 rounded-[5px] px-2.5 text-left text-[13px]', index === active ? 'bg-selected text-fg' : 'text-fg-2')}
                  >
                    <span className="truncate">{command.title}</span>
                    {command.hint ? <span className="truncate text-fg-3">{command.hint}</span> : null}
                    {command.shortcut ? (
                      <span className="ml-auto flex shrink-0 items-center gap-1">
                        {command.shortcut.map((key) => (
                          <Kbd key={key}>{key}</Kbd>
                        ))}
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })}
          </div>
          <div className="flex items-center gap-3 border-t border-line bg-surface px-3 py-1.5 text-[11.5px] text-fg-3">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> navigate
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd> run
            </span>
            <span className="flex items-center gap-1">
              <Kbd>esc</Kbd> close
            </span>
            {footer ? <span className="ml-auto">{footer}</span> : null}
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
