'use client';
// Agents view (docs/todo/2026-07-10-agents-view.md): one kanban status board per
// project over the LIVE sessions (open term tabs). Columns follow an agent's path
// (Idle · Working · Waiting · Done) and a card slides when its status changes.
// Cards click through to their tab (tabs view), which focuses the tab and so
// drains a Done card via the Spec-3 unviewed clear.
// Titles/durations join from session meta, fetched here for just the projects
// that have live tabs (session lists live in Rail-local state, not the store).

import { useEffect, useMemo, useRef, useState } from 'react';
import { useAppState } from '../../lib/client/store';
import { boardsByProject, rollup, type AgentBucket, type AgentCardData } from '../../lib/client/status-rollup';
import { getActivity, getSessions, type ActivityItem } from '../../lib/client/api';
import { useFlip } from '../../lib/client/use-flip';
import type { SessionMeta } from '../../lib/client/types';
import { customNameFor, useSessionNames } from '../../lib/client/session-names';
import StatusDot from '../ui/StatusDot/StatusDot';
import ProviderBadge from '../ui/ProviderBadge/ProviderBadge';
import BranchLabel from '../ui/BranchLabel/BranchLabel';
import styles from './AgentsView.module.scss';

const COLUMNS: { bucket: AgentBucket; label: string; empty: string }[] = [
  { bucket: 'idle', label: 'Idle', empty: 'nothing idle' },
  { bucket: 'working', label: 'Working', empty: 'nothing running' },
  { bucket: 'waiting', label: 'Waiting', empty: 'nothing waiting' },
  { bucket: 'done', label: 'Done', empty: 'nothing unseen' },
];

const DOT: Record<AgentBucket, 'live' | 'waiting' | 'unviewed' | 'neutral'> = {
  working: 'live',
  waiting: 'waiting',
  done: 'unviewed',
  idle: 'neutral',
};

function ago(ts: number | null, now: number): string | null {
  if (!ts) return null;
  const m = Math.max(0, Math.round((now - ts) / 60000));
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function dur(card: AgentCardData, now: number): string | null {
  // Live session: duration keeps growing — prefer now-startedAt; recorded
  // durationMs is the fallback for metas without a start time.
  const ms = card.startedAt ? now - card.startedAt : card.durationMs;
  if (!ms || ms < 60000) return null;
  const h = Math.floor(ms / 3600000);
  const m = Math.round((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// touchPings: page.tsx's per-session counter, bumped each time a transcript file grows.
export default function AgentsView({ touchPings }: { touchPings: Record<string, number> }) {
  const { state, dispatch } = useAppState();
  const [metaById, setMetaById] = useState<Map<string, SessionMeta>>(new Map());
  // Lazy clock: relative ages re-render every 30s while mounted, no per-second timers.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // Titles/durations: fetch session lists for just the projects with live tabs.
  const projectIds = useMemo(
    () => [...new Set(state.tabs.filter((t) => t.kind === 'term' && t.ptyId && t.projectId).map((t) => t.projectId!))],
    [state.tabs],
  );
  useEffect(() => {
    let cancelled = false;
    Promise.all(projectIds.map((id) => getSessions(id, { limit: 50 }).catch(() => [])))
      .then((lists) => {
        if (cancelled) return;
        const m = new Map<string, SessionMeta>();
        for (const s of lists.flat()) m.set(s.id, s);
        setMetaById(m);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectIds.join(',')]);

  const { cards } = rollup(state.tabs, metaById);

  // Held here, not in the card: a card that changes column remounts.
  const [activity, setActivity] = useState<Record<string, ActivityItem[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const fetchedPing = useRef<Record<string, number>>({});
  useEffect(() => {
    for (const { provider, projectId, sessionId } of cards) {
      if (!provider || !projectId || !sessionId) continue;
      const ping = touchPings[sessionId] ?? 0;
      if (fetchedPing.current[sessionId] === ping) continue;
      fetchedPing.current[sessionId] = ping;
      getActivity(provider, projectId, sessionId)
        .then(({ items }) => {
          // A slower, older reply must not overwrite a newer one.
          if (fetchedPing.current[sessionId] === ping) setActivity((cur) => ({ ...cur, [sessionId]: items }));
        })
        .catch(() => {}); // keep the last thought; the next transcript write retries
    }
  });

  const boardRef = useRef<HTMLDivElement>(null);
  useFlip(boardRef);

  // Custom session names (issue #63) override the card's auto title.
  const sessionNames = useSessionNames();
  const cardTitle = (card: (typeof cards)[number]) => {
    const tab = state.tabs.find((t) => t.id === card.tabId);
    return customNameFor(sessionNames, tab?.provider, tab?.sessionId) ?? card.title;
  };

  if (cards.length === 0) {
    return (
      <div className={styles.empty}>
        <div className={styles.mark}>◫</div>
        <div>No live sessions — start one from the rail.</div>
      </div>
    );
  }

  const renderCard = (card: AgentCardData) => {
    const items = (card.sessionId && activity[card.sessionId]) || [];
    const thought = items.filter((i) => i.kind !== 'tool').pop();
    const last = items[items.length - 1];
    const open = expanded.has(card.tabId);
    return (
      <div key={card.tabId} data-flip-id={card.tabId} className={styles.card}>
        <button
          type="button"
          className={styles.cardMain}
          onClick={() => {
            dispatch({ type: 'activateTab', id: card.tabId });
            dispatch({ type: 'setView', view: 'tabs' });
          }}
        >
          <span className={styles.cardTop}>
            <StatusDot status={DOT[card.bucket]} size={7} />
            <span className={styles.cardTitle}>{cardTitle(card)}</span>
            {card.provider ? <ProviderBadge provider={card.provider} /> : null}
          </span>
          <span className={styles.cardMeta}>
            {card.branch ? (
              <span className={styles.branch}>
                {card.isWorkspace ? <span className={styles.workspaceMark} title="Workspace session">⑃</span> : null}
                <BranchLabel branch={card.branch} />
              </span>
            ) : null}
            {ago(card.lastActivityTs, now) ? <span>{ago(card.lastActivityTs, now)}</span> : null}
            {dur(card, now) ? <span>{dur(card, now)}</span> : null}
          </span>
        </button>
        {items.length > 0 ? (
          <button
            type="button"
            className={styles.activity}
            aria-expanded={open}
            title={open ? 'Show latest only' : 'Show recent activity'}
            onClick={() =>
              setExpanded((cur) => {
                const next = new Set(cur);
                if (!next.delete(card.tabId)) next.add(card.tabId);
                return next;
              })
            }
          >
            {open ? (
              items.map((item, i) => (
                <span key={i} className={styles[item.kind]}>
                  {item.text}
                </span>
              ))
            ) : (
              <>
                {thought ? <span className={`${styles[thought.kind]} ${styles.clamp}`}>{thought.text}</span> : null}
                {last.kind === 'tool' ? <span className={`${styles.tool} ${styles.oneLine}`}>{last.text}</span> : null}
              </>
            )}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className={styles.boards} ref={boardRef}>
      {boardsByProject(cards, state.projects).map((board) => (
        <section key={board.id} className={styles.project} aria-label={board.name}>
          <h2 className={styles.projectName}>{board.name}</h2>
          <div className={styles.board}>
            {COLUMNS.map((col) => {
              const inColumn = board.cards.filter((c) => c.bucket === col.bucket);
              return (
                <div key={col.bucket} className={styles.column}>
                  <div className={styles.colHead}>
                    <StatusDot status={DOT[col.bucket]} size={7} />
                    <span className={styles.colLabel}>{col.label}</span>
                    <span className={styles.colCount}>{inColumn.length}</span>
                  </div>
                  {inColumn.map(renderCard)}
                  {inColumn.length === 0 ? <div className={styles.colEmpty}>{col.empty}</div> : null}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
