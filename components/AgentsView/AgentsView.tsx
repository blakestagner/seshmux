'use client';
// Agents view (docs/todo/2026-07-10-agents-view.md): one kanban status board per
// project over its saved tasks and LIVE sessions (open term tabs). A task and the agent
// working on it share one card, which slides when its column changes (task-board.ts).
// Cards click through to their tab (tabs view), which focuses the tab and so
// clears an agent's finished-unseen state (Spec 3).
// Titles/durations join from session meta, fetched here for just the projects
// that have live tabs (session lists live in Rail-local state, not the store).

import { useEffect, useMemo, useRef, useState } from 'react';
import { useAppState } from '../../lib/client/store';
import { boardsByProject, rollup, type AgentCardData } from '../../lib/client/status-rollup';
import { boardItems, type BoardColumn, type BoardItem } from '../../lib/client/task-board';
import {
  deleteTask,
  getActivity,
  getSessions,
  getTasks,
  sendTaskGoal,
  startTask,
  updateTask,
  type ActivityItem,
  type Task,
} from '../../lib/client/api';
import { useFlip } from '../../lib/client/use-flip';
import type { SessionMeta } from '../../lib/client/types';
import { customNameFor, useSessionNames } from '../../lib/client/session-names';
import TaskModal from '../TaskModal/TaskModal';
import { visibleProjects } from '../ProjectVisibilityList/ProjectVisibilityList';
import Button from '../ui/Button/Button';
import Checkbox from '../ui/Checkbox/Checkbox';
import Notice from '../ui/Notice/Notice';
import StatusDot from '../ui/StatusDot/StatusDot';
import ProviderBadge from '../ui/ProviderBadge/ProviderBadge';
import BranchLabel from '../ui/BranchLabel/BranchLabel';
import styles from './AgentsView.module.scss';

const COLUMNS: { id: BoardColumn; label: string; empty: string }[] = [
  { id: 'todo', label: 'To do', empty: 'no saved tasks' },
  { id: 'idle', label: 'Idle', empty: 'nothing idle' },
  { id: 'working', label: 'Working', empty: 'nothing running' },
  { id: 'waiting', label: 'Waiting', empty: 'nothing waiting' },
  { id: 'review', label: 'Review', empty: 'nothing to review' },
];

const DOT: Record<BoardColumn, 'live' | 'waiting' | 'unviewed' | 'neutral'> = {
  todo: 'neutral',
  idle: 'neutral',
  working: 'live',
  waiting: 'waiting',
  review: 'unviewed',
  done: 'neutral',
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

type AgentsViewProps = {
  touchPings: Record<string, number>; // page.tsx's per-session counter, bumped each time a transcript file grows
  taskPing: number; // bumped each time a saved task changes
};

export default function AgentsView({ touchPings, taskPing }: AgentsViewProps) {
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

  // Also refetched when a terminal opens or closes: the server pairs each task to its agent.
  const [tasks, setTasks] = useState<Task[] | null>(null); // null = not loaded yet
  const [error, setError] = useState<string | null>(null);
  const ptyIds = cards.map((c) => c.ptyId).join(',');
  useEffect(() => {
    let cancelled = false;
    getTasks()
      .then((r) => !cancelled && setTasks(r.tasks))
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [taskPing, ptyIds]);

  const [modal, setModal] = useState<{ projectId?: string; task?: Task } | null>(null);
  const [showDone, setShowDone] = useState<Set<string>>(new Set()); // project ids
  const [busy, setBusy] = useState<Set<string>>(new Set()); // task ids
  // Success needs no handling here: the server's 'tasks' event refreshes every open board.
  async function act(task: Task, fn: () => Promise<unknown>) {
    setBusy((cur) => new Set(cur).add(task.id));
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'something went wrong');
    } finally {
      setBusy((cur) => {
        const next = new Set(cur);
        next.delete(task.id);
        return next;
      });
    }
  }
  async function start(task: Task) {
    const { ptyId, tabMeta, branch, promptSent } = await startTask(task.id);
    // Pair them now: until the refetch lands, the agent would show as a second card.
    setTasks((cur) => cur?.map((t) => (t.id === task.id ? { ...t, state: 'started', ptyId, branch, promptSent } : t)) ?? null);
    const name = state.projects.find((p) => p.id === task.projectId)?.name ?? task.projectId;
    dispatch({
      type: 'openTerm',
      ptyId: tabMeta.ptyId,
      projectId: task.projectId,
      label: `${name} · ${branch}`,
      provider: tabMeta.provider,
      branch,
    });
  }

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
  const cardTitle = (card: AgentCardData) => {
    const tab = state.tabs.find((t) => t.id === card.tabId);
    return customNameFor(sessionNames, tab?.provider, tab?.sessionId) ?? card.title;
  };

  const projects = visibleProjects(state.projects);
  const taskModal = modal ? <TaskModal projects={projects} {...modal} onClose={() => setModal(null)} /> : null;
  const notice = error ? (
    <Notice tone="error" onDismiss={() => setError(null)}>
      {error}
    </Notice>
  ) : null;

  if (cards.length === 0 && !tasks?.length) {
    return (
      <div className={styles.empty}>
        <div className={styles.mark}>◫</div>
        {tasks ? <div>No agents or tasks yet.</div> : null}
        {notice}
        {projects.length ? (
          <Button variant="primary" onClick={() => setModal({})}>
            New task
          </Button>
        ) : null}
        {taskModal}
      </div>
    );
  }

  const renderDelete = (task: Task) => (
    <Button
      variant="link"
      disabled={busy.has(task.id)}
      title="Removes the task. Its branch and files are kept."
      onClick={() => void act(task, () => deleteTask(task.id))}
    >
      Delete
    </Button>
  );

  const renderTask = (task: Task, column: BoardColumn) => {
    const off = busy.has(task.id);
    const setCheck = (i: number, done: boolean) =>
      updateTask(task.id, { checks: task.checks.map((c, j) => (j === i ? { ...c, done } : c)) });
    return (
      <div className={styles.task}>
        {task.checks.map((check, i) => (
          <label key={i} className={styles.check}>
            <Checkbox
              checked={check.done}
              disabled={off}
              label={check.text}
              onChange={(done) => void act(task, () => setCheck(i, done))}
            />
            <span>{check.text}</span>
          </label>
        ))}
        <div className={styles.actions}>
          {task.ptyId ? null : (
            <Button variant="chip" disabled={off} onClick={() => void act(task, () => start(task))}>
              {task.state === 'todo' ? 'Start' : 'Start again'}
            </Button>
          )}
          {task.ptyId && !task.promptSent ? (
            <Button
              variant="chip"
              disabled={off}
              title="Types the goal into the agent. First open it and answer anything it is asking, such as trusting the folder."
              onClick={() => void act(task, () => sendTaskGoal(task.id))}
            >
              Send goal
            </Button>
          ) : null}
          {column === 'review' ? (
            <Button variant="chip" disabled={off} onClick={() => void act(task, () => updateTask(task.id, { state: 'done' }))}>
              Mark done
            </Button>
          ) : null}
          {task.state === 'todo' ? (
            <Button variant="link" disabled={off} onClick={() => setModal({ task })}>
              Edit
            </Button>
          ) : null}
          {task.ptyId ? null : renderDelete(task)}
        </div>
      </div>
    );
  };

  const renderItem = ({ id, task, agent, column }: BoardItem) => (
    <div key={id} data-flip-id={id} className={styles.card}>
      {agent ? renderAgent(agent, column, task) : null}
      {task && !agent ? (
        <div className={styles.cardMain}>
          <span className={styles.cardTop}>
            <span className={styles.goal}>{task.goal}</span>
            <ProviderBadge provider={task.provider} />
          </span>
          {task.branch ? (
            <span className={styles.cardMeta}>
              <BranchLabel branch={task.branch} />
            </span>
          ) : null}
        </div>
      ) : null}
      {task ? renderTask(task, column) : null}
    </div>
  );

  const renderDone = (projectId: string, done: BoardItem[]) => {
    if (!done.length) return null;
    const open = showDone.has(projectId);
    return (
      <div className={styles.done}>
        <Button
          variant="link"
          onClick={() =>
            setShowDone((cur) => {
              const next = new Set(cur);
              if (!next.delete(projectId)) next.add(projectId);
              return next;
            })
          }
        >
          {open ? 'Hide' : 'Show'} {done.length} done
        </Button>
        {open
          ? done.map(({ id, task }) => (
              <div key={id} className={styles.doneRow}>
                <span className={styles.doneGoal}>{task!.goal}</span>
                <Button
                  variant="link"
                  disabled={busy.has(id)}
                  onClick={() => void act(task!, () => updateTask(id, { state: 'open' }))}
                >
                  Reopen
                </Button>
                {renderDelete(task!)}
              </div>
            ))
          : null}
      </div>
    );
  };

  const renderAgent = (card: AgentCardData, column: BoardColumn, task?: Task) => {
    const items = (card.sessionId && activity[card.sessionId]) || [];
    const thought = items.filter((i) => i.kind !== 'tool').pop();
    const last = items[items.length - 1];
    const open = expanded.has(card.tabId);
    return (
      <>
        <button
          type="button"
          className={styles.cardMain}
          onClick={() => {
            dispatch({ type: 'activateTab', id: card.tabId });
            dispatch({ type: 'setView', view: 'tabs' });
          }}
        >
          <span className={styles.cardTop}>
            <StatusDot status={DOT[column]} size={7} />
            <span className={task ? styles.goal : styles.cardTitle}>{task?.goal ?? cardTitle(card)}</span>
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
      </>
    );
  };

  return (
    <div className={styles.boards} ref={boardRef}>
      {taskModal}
      {notice}
      <div className={styles.toolbar}>
        <Button variant="primary" disabled={!projects.length} onClick={() => setModal({})}>
          New task
        </Button>
      </div>
      {boardsByProject(boardItems(cards, tasks ?? []), state.projects).map((board) => (
        <section key={board.id} className={styles.project} aria-label={board.name}>
          <div className={styles.projectHead}>
            <h2 className={styles.projectName}>{board.name}</h2>
            {projects.some((p) => p.id === board.id) ? (
              <Button variant="link" title={`New task in ${board.name}`} onClick={() => setModal({ projectId: board.id })}>
                + Task
              </Button>
            ) : null}
          </div>
          <div className={styles.board}>
            {COLUMNS.map((col) => {
              const inColumn = board.cards.filter((c) => c.column === col.id);
              return (
                <div key={col.id} className={styles.column}>
                  <div className={styles.colHead}>
                    <StatusDot status={DOT[col.id]} size={7} />
                    <span className={styles.colLabel}>{col.label}</span>
                    <span className={styles.colCount}>{inColumn.length}</span>
                  </div>
                  {inColumn.map(renderItem)}
                  {inColumn.length === 0 ? <div className={styles.colEmpty}>{col.empty}</div> : null}
                </div>
              );
            })}
          </div>
          {renderDone(board.id, board.cards.filter((c) => c.column === 'done'))}
        </section>
      ))}
    </div>
  );
}
