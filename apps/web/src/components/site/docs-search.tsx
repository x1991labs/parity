'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn, Kbd } from '@x1991/ui';

/** Compact index built at build time by /docs/search-index.json. */
export interface SearchIndex {
  pages: Array<{
    /** title */ t: string;
    /** href */ h: string;
    /** description */ d: string;
    /** sections: [anchor id, heading, text] */ s: Array<[string, string, string]>;
  }>;
}

interface Hit {
  href: string;
  page: string;
  heading: string;
  snippet: string;
  score: number;
}

const OPEN_EVENT = 'parity:docs-search';

function terms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
}

function wordStart(haystack: string, term: string): boolean {
  let at = haystack.indexOf(term);
  while (at !== -1) {
    if (at === 0 || !/[a-z0-9]/.test(haystack[at - 1]!)) return true;
    at = haystack.indexOf(term, at + 1);
  }
  return false;
}

function snippet(text: string, words: string[], fallback: string): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const word of words) {
    const found = lower.indexOf(word);
    if (found !== -1 && (at === -1 || found < at)) at = found;
  }
  if (at === -1) return (text || fallback).slice(0, 140);
  const start = Math.max(0, at - 50);
  const end = Math.min(text.length, at + 110);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

export function search(index: SearchIndex, query: string, limit = 12): Hit[] {
  const words = terms(query);
  if (words.length === 0) return [];
  const hits: Hit[] = [];
  for (const page of index.pages) {
    const title = page.t.toLowerCase();
    const entries: Array<[string, string, string]> = [['', '', page.d], ...page.s];
    for (const [id, heading, text] of entries) {
      const head = heading.toLowerCase();
      const body = text.toLowerCase();
      let score = 0;
      let all = true;
      for (const word of words) {
        let best = 0;
        // A section inherits its page title, but a hit there counts for more on the page entry itself.
        if (title.includes(word)) best = Math.max(best, (id ? 3 : 12) + (wordStart(title, word) ? 2 : 0));
        if (head.includes(word)) best = Math.max(best, 8 + (wordStart(head, word) ? 2 : 0));
        if (body.includes(word)) best = Math.max(best, 2 + (wordStart(body, word) ? 1 : 0));
        if (best === 0) {
          all = false;
          break;
        }
        score += best;
      }
      if (!all) continue;
      hits.push({ href: id ? `${page.h}#${id}` : page.h, page: page.t, heading, snippet: snippet(text, words, page.d), score });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function Highlight({ text, words }: { text: string; words: string[] }): ReactNode {
  if (words.length === 0) return text;
  const pattern = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(pattern).map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="doc-hit">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

/** The button that opens search. Any number can be rendered; the dialog is mounted once. */
export function DocsSearch({ compact }: { compact?: boolean }) {
  const open = () => window.dispatchEvent(new Event(OPEN_EVENT));
  if (compact) {
    return (
      <button type="button" onClick={open} aria-label="Search documentation" className="-mr-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-fg-2 hover:bg-hover hover:text-fg">
        <SearchIcon />
      </button>
    );
  }
  return (
    <button type="button" onClick={open} className="flex h-[36px] w-full items-center gap-2 rounded-[8px] border border-line-strong bg-raised px-3 text-left text-[14.5px] text-fg-3 hover:text-fg-2">
      <SearchIcon />
      <span className="flex-1">Search docs</span>
      <Kbd>/</Kbd>
    </button>
  );
}

function SearchIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden className="shrink-0">
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </svg>
  );
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

/** Client-side documentation search. Opens with `/` or ⌘K / Ctrl K. */
export function DocsSearchDialog() {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [index, setIndex] = useState<SearchIndex | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);

  const open = useCallback(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    input.current?.select();
    if (!index) {
      setFailed(false);
      fetch('/docs/search-index.json')
        .then((response) => (response.ok ? (response.json() as Promise<SearchIndex>) : Promise.reject(new Error(String(response.status)))))
        .then(setIndex, () => setFailed(true));
    }
  }, [index]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const palette = (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k';
      const slash = event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isTyping(event.target);
      if (palette || slash) {
        event.preventDefault();
        open();
      }
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, open);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_EVENT, open);
    };
  }, [open]);

  const words = useMemo(() => terms(query), [query]);
  const hits = useMemo(() => (index ? search(index, query) : []), [index, query]);
  useEffect(() => setSelected(0), [query]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const go = (hit: Hit | undefined) => {
    if (!hit) return;
    dialog.current?.close();
    router.push(hit.href);
  };

  return (
    <dialog
      ref={dialog}
      aria-label="Search documentation"
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current?.close();
      }}
      className="x-dialog m-0 mx-auto mt-[12dvh] w-[min(600px,calc(100vw-24px))] max-w-none overflow-hidden rounded-[10px] border border-line-strong bg-raised p-0 text-fg shadow-[var(--x-shadow-pop)] backdrop:bg-[var(--x-overlay)]"
    >
      <div className="flex h-12 items-center gap-2.5 border-b border-line px-3.5 text-fg-3">
        <SearchIcon />
        <input
          ref={input}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSelected((value) => Math.min(value + 1, Math.max(hits.length - 1, 0)));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSelected((value) => Math.max(value - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              go(hits[selected]);
            }
          }}
          type="search"
          role="combobox"
          aria-expanded={hits.length > 0}
          aria-controls="docs-search-results"
          aria-activedescendant={hits.length > 0 ? `docs-hit-${selected}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search the documentation"
          className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-fg-3 [&::-webkit-search-cancel-button]:hidden"
        />
        <button type="button" onClick={() => dialog.current?.close()} className="rounded-[4px]" aria-label="Close search">
          <Kbd>esc</Kbd>
        </button>
      </div>
      <ul ref={list} id="docs-search-results" role="listbox" aria-label="Results" className="max-h-[min(56dvh,440px)] overflow-y-auto p-1.5 empty:hidden">
        {hits.map((hit, position) => (
          <li
            key={hit.href}
            id={`docs-hit-${position}`}
            role="option"
            aria-selected={position === selected}
            onMouseMove={() => setSelected(position)}
            onClick={() => go(hit)}
            className={cn('rounded-[6px] px-2.5 py-2', position === selected && 'bg-selected')}
          >
            <div className="flex items-baseline gap-1.5 text-[13px]">
              <span className={cn('truncate', hit.heading ? 'shrink-0 text-fg-3' : 'font-medium text-fg')}>
                <Highlight text={hit.page} words={words} />
              </span>
              {hit.heading ? (
                <>
                  <span className="text-fg-3" aria-hidden>
                    ›
                  </span>
                  <span className="truncate font-medium text-fg">
                    <Highlight text={hit.heading} words={words} />
                  </span>
                </>
              ) : null}
            </div>
            {hit.snippet ? (
              <p className="mt-0.5 line-clamp-2 text-[12.5px] leading-snug text-fg-2">
                <Highlight text={hit.snippet} words={words} />
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex min-h-9 items-center justify-between gap-3 border-t border-line px-3.5 py-2 text-[12px] text-fg-3" aria-live="polite">
        <span>
          {failed
            ? 'The search index could not be loaded.'
            : !index
              ? 'Loading the index…'
              : words.length === 0
                ? 'Type to search titles, headings and text.'
                : hits.length === 0
                  ? `Nothing matches “${query.trim()}”.`
                  : `${hits.length} result${hits.length === 1 ? '' : 's'}`}
        </span>
        <span className="hidden items-center gap-1.5 sm:flex">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move <Kbd>↵</Kbd> open
        </span>
      </div>
    </dialog>
  );
}
