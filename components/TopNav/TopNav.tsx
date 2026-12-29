'use client';

import { useEffect, useRef, useState } from 'react';
import TextInput from '../ui/TextInput/TextInput';
import Segmented from '../ui/Segmented/Segmented';
import StatusDot from '../ui/StatusDot/StatusDot';
import IconButton from '../ui/IconButton/IconButton';
import Button from '../ui/Button/Button';
import SearchDropdown from '../SearchDropdown/SearchDropdown';
import UsageMeters from '../UsageMeters/UsageMeters';
import { search, type LiveSession, type SearchHit } from '../../lib/client/api';
import { toggleTheme } from '../../lib/client/theme';
import { useAppState } from '../../lib/client/store';
import { countBuckets, mergeLive, rollup, type AgentBucket } from '../../lib/client/status-rollup';
import type { Need } from '../../lib/client/needs-you';
import { useDropdown } from '../ui/Menu/useDropdown';
import NeedsYou from '../NeedsYou/NeedsYou';
import type { NIStatus } from '../../lib/client/ws';
import styles from './TopNav.module.scss';

const COLLAPSE_KEY = 'seshmux-topnav-collapsed';

const NOTHING_BUSY = new Set<string>(); // the list closes with the click

const VIEW_OPTIONS = [
  { id: 'tabs', label: 'Tabs' },
  { id: 'grid', label: 'Grid' },
  { id: 'agents', label: 'Agents' },
];

export type TopNavProps = {
  live: LiveSession[]; // every running terminal, with or without a tab here
  statuses: Record<string, NIStatus>; // by ptyId, from the events feed
  needs: Need[]; // over all projects
  projectName: (projectId: string) => string;
  onNeed: (need: Need) => void;
  onPickHit: (hit: SearchHit) => void;
  onOpenCustomizations: () => void;
  // Mobile only: opens the projects drawer. Desktop hides the trigger.
  onOpenMenu?: () => void;
};

export default function TopNav({ live, statuses, needs, projectName, onNeed, onPickHit, onOpenCustomizations, onOpenMenu }: TopNavProps) {
  const { state, dispatch } = useAppState();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  // Collapsed: the bar shrinks to a slim strip holding just the mark + this
  // toggle, giving the terminals ~30px back. Read after mount (localStorage is
  // client-only) so SSR and first paint agree.
  const [collapsed, setCollapsed] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTheme((document.documentElement.dataset.theme as 'dark' | 'light') || 'dark');
    setCollapsed(localStorage.getItem(COLLAPSE_KEY) === '1');
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setOpen(false);
      return;
    }
    let cancelled = false;
    search(q).then((res) => {
      if (!cancelled) {
        setHits(res);
        setOpen(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [query]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        wrapRef.current?.querySelector('input')?.focus();
      }
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  function handleToggleTheme() {
    toggleTheme();
    setTheme((document.documentElement.dataset.theme as 'dark' | 'light') || 'dark');
  }

  function handlePick(hit: SearchHit) {
    setOpen(false);
    setQuery('');
    onPickHit(hit);
  }

  // The same merged cards the Agents view renders.
  const counts = countBuckets(mergeLive(rollup(state.tabs).cards, live, statuses));
  const needsMenu = useDropdown();
  const SEGMENTS: { key: AgentBucket; dot: 'live' | 'unviewed' | 'neutral' }[] = [
    { key: 'working', dot: 'live' },
    // No 'waiting': those are part of what needs the user, which has its own list.
    { key: 'done', dot: 'unviewed' },
    { key: 'idle', dot: 'neutral' },
  ];
  const visible = SEGMENTS.filter((s) => counts[s.key] > 0);

  return (
    <nav className={`${styles.nav} ${collapsed ? styles.collapsed : ''}`}>
      {onOpenMenu ? (
        <button type="button" className={styles.menuBtn} onClick={onOpenMenu} aria-label="Open projects">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <line x1="4" y1="7" x2="20" y2="7" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="17" x2="20" y2="17" />
          </svg>
        </button>
      ) : null}
      <div className={styles.logo}>
        <span className={styles.mark}>s</span>
        <span className={styles.wordmark}>seshmux</span>
        <Button
          variant="chip"
          className={styles.collapseBtn}
          title={collapsed ? 'Show the top bar' : 'Hide the top bar for more terminal room'}
          onClick={() => {
            const next = !collapsed;
            setCollapsed(next);
            localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <polyline points={collapsed ? '6 9 12 15 18 9' : '6 15 12 9 18 15'} />
          </svg>
          {collapsed ? 'Show bar' : 'Hide bar'}
        </Button>
      </div>
      <div className={styles.searchWrap} ref={wrapRef}>
        <span className={styles.searchIcon}>⌕</span>
        <TextInput value={query} onChange={setQuery} placeholder="Search all transcripts" kbdHint="⌘K" />
        <SearchDropdown open={open} query={query} hits={hits} onPick={handlePick} />
      </div>
      {/* Not rendered while collapsed — the slim strip has no room, and unmounting
          also stops the poll rather than fetching for a hidden element. */}
      {collapsed ? null : <UsageMeters />}
      <div className={styles.right}>
        {/* View switcher is redundant on mobile (the bottom nav owns navigation
            and grid is desktop-only) — hidden there via CSS. */}
        <span className={styles.viewToggle}>
          <Segmented
            options={VIEW_OPTIONS}
            value={state.view}
            onChange={(id) => dispatch({ type: 'setView', view: id as 'tabs' | 'grid' | 'agents' })}
          />
        </span>
        {needs.length ? (
          <span className={styles.needsWrap} ref={needsMenu.wrapRef}>
            <button
              type="button"
              className={styles.needsBtn}
              aria-expanded={needsMenu.open}
              title="Show what needs you, in all projects"
              onClick={() => needsMenu.setOpen((v) => !v)}
            >
              <span className={styles.badgeText}>
                <StatusDot status="waiting" size={7} />
                &nbsp;{needs.length} {needs.length === 1 ? 'needs' : 'need'} you ▾
              </span>
            </button>
            {needsMenu.open ? (
              <div className={styles.needsMenu}>
                <NeedsYou
                  needs={needs}
                  elsewhere={0}
                  projectName={projectName}
                  busy={NOTHING_BUSY}
                  onShowAll={() => {}}
                  onAct={(need) => {
                    needsMenu.setOpen(false);
                    onNeed(need);
                  }}
                />
              </div>
            ) : null}
          </span>
        ) : null}
        {visible.length > 0 ? (
          <button
            type="button"
            className={styles.liveBadge}
            title="Open agents view"
            onClick={() => dispatch({ type: 'setView', view: 'agents' })}
          >
            {visible.map((s, i) => (
              <span key={s.key} className={styles.badgeText}>
                {i > 0 ? <span className={styles.dot}>·</span> : null}
                <StatusDot status={s.dot} size={7} />
                &nbsp;{counts[s.key]} {s.key}
              </span>
            ))}
          </button>
        ) : null}
        <IconButton label="Toggle light / dark" variant="boxed" onClick={handleToggleTheme}>
          {theme === 'dark' ? (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          ) : (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <circle cx="12" cy="12" r="4" />
              <line x1="12" y1="2" x2="12" y2="4" />
              <line x1="12" y1="20" x2="12" y2="22" />
              <line x1="4.93" y1="4.93" x2="6.34" y2="6.34" />
              <line x1="17.66" y1="17.66" x2="19.07" y2="19.07" />
              <line x1="2" y1="12" x2="4" y2="12" />
              <line x1="20" y1="12" x2="22" y2="12" />
              <line x1="4.93" y1="19.07" x2="6.34" y2="17.66" />
              <line x1="17.66" y1="6.34" x2="19.07" y2="4.93" />
            </svg>
          )}
        </IconButton>
        <IconButton label="Customizations" variant="boxed" onClick={onOpenCustomizations}>
          {/* agents/skills/hooks/mcp browser — distinct from the Settings sliders glyph */}
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="3" width="7" height="7" rx="1.5" />
            <rect x="3" y="14" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
          </svg>
        </IconButton>
        <IconButton
          label="Settings"
          variant="boxed"
          active={state.settingsOpen}
          onClick={() => dispatch({ type: state.settingsOpen ? 'closeSettings' : 'openSettings' })}
        >
          {/* design-markup L38: sliders icon, knob fill matches the bar bg */}
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <line x1="4" y1="8" x2="20" y2="8" />
            <line x1="4" y1="16" x2="20" y2="16" />
            <circle cx="9" cy="8" r="2.6" fill="var(--bg-panel)" />
            <circle cx="15" cy="16" r="2.6" fill="var(--bg-panel)" />
          </svg>
        </IconButton>
      </div>
    </nav>
  );
}
