'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Wordmark } from '@/components/site/wordmark';
import { cn, CommandPalette, Dialog, Kbd, ToastProvider, useHotkeys, useTheme, type Command } from '@x1991/ui';

export interface NavItem {
  label: string;
  href: string;
  /** Match nested routes as active. */
  prefix?: boolean;
  hint?: ReactNode;
  shortcut?: string[];
}

export interface NavGroup {
  title?: string;
  /** Makes the title a link (and a palette command) of its own. */
  href?: string;
  shortcut?: string[];
  items: NavItem[];
}

export interface Crumb {
  label: ReactNode;
  href?: string;
}

interface ShellContextValue {
  register: (id: string, commands: Command[]) => void;
  unregister: (id: string) => void;
  setCrumbs: (crumbs: Crumb[]) => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

/** Adds commands to the palette for as long as the calling component is mounted. */
export function useCommands(id: string, commands: Command[]) {
  const shell = useContext(ShellContext);
  useEffect(() => {
    shell?.register(id, commands);
    return () => shell?.unregister(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, shell, JSON.stringify(commands.map((c) => [c.id, c.title, c.hint]))]);
}

/** Sets the breadcrumb trail shown in the top bar. */
export function useCrumbs(crumbs: Crumb[]) {
  const shell = useContext(ShellContext);
  useEffect(() => {
    shell?.setCrumbs(crumbs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shell, JSON.stringify(crumbs.map((c) => [typeof c.label === 'string' ? c.label : '', c.href]))]);
}

const SHORTCUTS: Array<{ group: string; items: Array<[string[], string]> }> = [
  {
    group: 'Anywhere',
    items: [
      [['⌘', 'K'], 'Command palette'],
      [['G', 'P'], 'Go to projects'],
      [['G', 'D'], 'Go to documentation'],
      [['T'], 'Switch theme'],
      [['S'], 'Show or hide the sidebar'],
      [['?'], 'This list'],
    ],
  },
  {
    group: 'In a run',
    items: [
      [['J'], 'Next scenario'],
      [['K'], 'Previous scenario'],
      [['/'], 'Filter scenarios'],
      [[']'], 'Next difference'],
      [['['], 'Previous difference'],
      [['1'], 'Mark unreviewed'],
      [['2'], 'Mark regression'],
      [['3'], 'Mark intentional'],
      [['4'], 'Mark nondeterministic'],
      [['U'], 'Only scenarios that need review'],
      [['I'], 'Run details'],
    ],
  },
];

export interface AppShellProps {
  children: ReactNode;
  nav: NavGroup[];
  /** Where the wordmark links to. */
  home: string;
  /** Workspace switcher / label under the wordmark. */
  workspace?: ReactNode;
  /** Account controls at the bottom of the sidebar. */
  account?: ReactNode;
  /** A persistent notice above the content (e.g. "demo data"). */
  banner?: ReactNode;
  commands?: Command[];
  projectsHref?: string;
}

export function AppShell({ children, nav, home, workspace, account, banner, commands = [], projectsHref }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const theme = useTheme();
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [menu, setMenu] = useState(false);
  const [registered, setRegistered] = useState<Record<string, Command[]>>({});
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  // The sidebar can be put away to give the comparison the whole window. The
  // choice is remembered; it is read after mount so the static shell still matches.
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem('parity:sidebar') === 'collapsed');
    } catch {
      /* storage unavailable: keep the default */
    }
  }, []);
  const toggleSidebar = useCallback(() => {
    setCollapsed((current) => {
      try {
        window.localStorage.setItem('parity:sidebar', current ? 'open' : 'collapsed');
      } catch {
        /* not persisted */
      }
      return !current;
    });
  }, []);

  const register = useCallback((id: string, list: Command[]) => setRegistered((current) => ({ ...current, [id]: list })), []);
  const unregister = useCallback((id: string) => setRegistered((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id))), []);
  const context = useMemo(() => ({ register, unregister, setCrumbs }), [register, unregister]);

  useEffect(() => setMenu(false), [pathname]);

  const allCommands = useMemo<Command[]>(() => {
    const navigation: Command[] = nav.flatMap((group) => [
      ...(group.title && group.href ? [{ id: `nav:${group.href}`, title: group.title, group: 'Navigate', shortcut: group.shortcut, run: () => router.push(group.href!) }] : []),
      ...group.items.map((item) => ({ id: `nav:${item.href}`, title: item.label, group: group.title ?? 'Navigate', shortcut: item.shortcut, run: () => router.push(item.href) })),
    ]);
    return [
      ...Object.values(registered).flat(),
      ...commands,
      ...navigation,
      { id: 'docs', title: 'Documentation', group: 'Help', shortcut: ['G', 'D'], run: () => router.push('/docs') },
      { id: 'shortcuts', title: 'Keyboard shortcuts', group: 'Help', shortcut: ['?'], run: () => setHelp(true) },
      { id: 'sidebar', title: collapsed ? 'Show sidebar' : 'Hide sidebar', group: 'Appearance', shortcut: ['S'], run: toggleSidebar },
      { id: 'theme:light', title: 'Use light theme', group: 'Appearance', keywords: 'theme mode', run: () => theme.setChoice('light') },
      { id: 'theme:dark', title: 'Use dark theme', group: 'Appearance', keywords: 'theme mode', run: () => theme.setChoice('dark') },
      { id: 'theme:system', title: 'Match system theme', group: 'Appearance', keywords: 'theme mode auto', run: () => theme.setChoice('system') },
    ];
  }, [nav, registered, commands, router, theme, collapsed, toggleSidebar]);

  useHotkeys([
    { keys: 'mod+k', inInputs: true, handler: () => setPalette((v) => !v) },
    { keys: '?', handler: () => setHelp(true) },
    { keys: 't', handler: () => theme.cycle() },
    { keys: 's', handler: toggleSidebar },
    { keys: 'g d', handler: () => router.push('/docs') },
    ...(projectsHref ? [{ keys: 'g p', handler: () => router.push(projectsHref) }] : []),
  ]);

  const isActive = (item: NavItem) => (item.prefix ? pathname === item.href || pathname.startsWith(`${item.href}/`) : pathname === item.href);

  const sidebar = (
    <>
      <div className="flex h-11 items-center px-3.5">
        <Link href={home} className="rounded-[4px]">
          <Wordmark size="app" />
        </Link>
      </div>
      {workspace ? <div className="px-2.5 pb-1">{workspace}</div> : null}
      <nav className="min-h-0 flex-1 overflow-auto px-2 py-2" aria-label="Workspace">
        {nav.map((group, index) => (
          <div key={group.title ?? index} className={index > 0 ? 'mt-4' : undefined}>
            {group.title && group.href ? (
              <Link href={group.href} aria-current={pathname === group.href ? 'page' : undefined} className={cn('flex h-7 items-center rounded-[5px] px-2 text-[13px]', pathname === group.href ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}>
                {group.title}
              </Link>
            ) : group.title ? (
              <div className="px-2 pb-1 text-[12px] text-fg-3">{group.title}</div>
            ) : null}
            {group.items.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive(item) ? 'page' : undefined}
                className={cn('flex h-7 items-center justify-between gap-2 rounded-[5px] px-2 text-[13px]', group.title && group.href && 'pl-5', isActive(item) ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
              >
                <span className="truncate">{item.label}</span>
                {item.hint ? <span className="shrink-0 text-[11px] text-fg-2">{item.hint}</span> : null}
              </Link>
            ))}
          </div>
        ))}
      </nav>
      <div className="p-2">
        <Link href="/docs" className="flex h-7 items-center rounded-[5px] px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          Documentation
        </Link>
        <button type="button" onClick={() => theme.cycle()} className="flex h-7 w-full items-center justify-between rounded-[5px] px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          <span>Theme</span>
          <span className="text-[11.5px] capitalize text-fg-3" suppressHydrationWarning>
            {theme.choice}
          </span>
        </button>
        {account ? <div className="mt-1 px-1 pt-1">{account}</div> : null}
      </div>
    </>
  );

  return (
    <ShellContext.Provider value={context}>
      <ToastProvider>
        <div className={cn('grid h-dvh grid-cols-1 bg-bg', !collapsed && 'md:grid-cols-[200px_minmax(0,1fr)]')}>
          {collapsed ? null : <aside className="hidden min-h-0 flex-col border-r border-line bg-surface md:flex">{sidebar}</aside>}
          {menu ? (
            <div className="fixed inset-0 z-40 md:hidden">
              <button type="button" aria-label="Close menu" className="absolute inset-0 bg-[var(--x-overlay)]" onClick={() => setMenu(false)} />
              <aside className="absolute inset-y-0 left-0 flex w-[260px] flex-col border-r border-line bg-surface">{sidebar}</aside>
            </div>
          ) : null}
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3 md:px-5">
              <button type="button" aria-label="Open menu" onClick={() => setMenu(true)} className="-ml-1 flex h-7 w-7 items-center justify-center rounded-[5px] text-fg-2 hover:bg-hover md:hidden">
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
                  <path d="M2 4h10M2 7h10M2 10h10" />
                </svg>
              </button>
              <button type="button" onClick={toggleSidebar} aria-pressed={!collapsed} aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'} title={collapsed ? 'Show sidebar (S)' : 'Hide sidebar (S)'} className="-ml-2 hidden h-7 w-7 items-center justify-center rounded-[5px] text-fg-3 hover:bg-hover hover:text-fg md:flex">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden>
                  <rect x="2" y="3" width="12" height="10" rx="2" />
                  <path d="M6 3v10" />
                </svg>
              </button>
              <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[13px]">
                {crumbs.map((crumb, index) => (
                  <span key={index} className="flex min-w-0 items-center gap-1.5">
                    {index > 0 ? <span className="text-fg-3">/</span> : null}
                    {crumb.href && index < crumbs.length - 1 ? (
                      <Link href={crumb.href} className="truncate text-fg-2 hover:text-fg">
                        {crumb.label}
                      </Link>
                    ) : (
                      <span className={cn('truncate', index === crumbs.length - 1 ? 'font-medium text-fg' : 'text-fg-2')}>{crumb.label}</span>
                    )}
                  </span>
                ))}
              </nav>
              <button type="button" onClick={() => setPalette(true)} className="ml-auto flex h-7 items-center gap-2 rounded-[var(--x-radius)] pl-2.5 pr-1.5 text-[12.5px] text-fg-3 hover:bg-hover hover:text-fg-2">
                <span>Search</span>
                <span className="flex gap-0.5">
                  <Kbd>⌘</Kbd>
                  <Kbd>K</Kbd>
                </span>
              </button>
            </div>
            {banner ? <div className="shrink-0 border-b border-line px-3 py-1.5 text-[12px] text-fg-3 md:px-5">{banner}</div> : null}
            <main className="min-h-0 flex-1 overflow-auto">{children}</main>
          </div>
        </div>
        <CommandPalette open={palette} onClose={() => setPalette(false)} commands={allCommands} />
        <Dialog open={help} onClose={() => setHelp(false)} title="Keyboard shortcuts" width={520}>
          <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
            {SHORTCUTS.map((section) => (
              <div key={section.group}>
                <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{section.group}</h3>
                <dl className="space-y-1">
                  {section.items.map(([keys, label]) => (
                    <div key={label} className="flex items-center justify-between gap-3 text-[13px]">
                      <dt className="text-fg-2">{label}</dt>
                      <dd className="flex gap-1">
                        {keys.map((k) => (
                          <Kbd key={k}>{k}</Kbd>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        </Dialog>
      </ToastProvider>
    </ShellContext.Provider>
  );
}
