'use client';
// Agents view (docs/todo/2026-07-10-agents-view.md): one kanban status board per
// project over its saved tasks and every running agent, with or without a tab here. A task and the agent
// working on it share one card, which slides when its column changes (task-board.ts).
// Cards click through to their tab (tabs view), opening one if needed, which focuses it and so
// clears an agent's finished-unseen state (Spec 3).
// Titles/durations join from session meta, fetched here for just the projects
// that have running agents (session lists live in Rail-local state, not the store).

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppState } from '../../lib/client/store';
import { boardsByProject, mergeLive, rollup, type AgentCardData } from '../../lib/client/status-rollup';
import { openLive } from '../../lib/client/dismissed';
import { closedLeadActions, leadState, needsYou, splitNeeds, type Need } from '../../lib/client/needs-you';
import type { NIStatus } from '../../lib/client/ws';
import {
  agentLabel,
  boardItems,
  boardSummary,
  botColors,
  kanbanOf,
  newestFirst,
  suggestProject,
  type BoardColumn,
  type BoardItem,
  type KanbanColumn,
} from '../../lib/client/task-board';
import { RETRY_MS, type Board } from '../../lib/client/use-board';
import { throttled, type Throttled } from '../../lib/client/throttle';
import {
  CONNECTION_LOST,
  ConnectionLost,
  cleanUpTasks,
  deleteTask,
  forgetLead,
  finishWorkspace,
  getActivity,
  getSessions,
  getAgentNumbers,
  type AgentNumbers,
  listWorkspaces,
  mergeTask,
  reopenLead,
  reviewTask,
  runAction,
  sendTaskGoal,
  startLead,
  startTask,
  updateTask,
  type ActivityItem,
  type ClosedLead,
  type Lead,
  type LiveSession,
  type Plan,
  type TabMeta,
  type Task,
  type WorkspaceFinishMode,
} from '../../lib/client/api';
import { useFlip } from '../../lib/client/use-flip';
import type { SessionMeta } from '../../lib/client/types';
import { customNameFor, useSessionNames } from '../../lib/client/session-names';
import { currentRuns, heldByRun, inRun, isManaged, runAgents, taskName, type Run } from '../../lib/client/runs';
import { modelLabel, useCanLead, useModels } from '../../lib/client/models';
import { rolesInUse } from '../../lib/client/run-plan';
import { plainText } from '../../lib/client/plain-text';
import { projectOptions, unmetTasks } from '../../lib/client/task-form';
import ModelSelect from '../ModelSelect/ModelSelect';
import NeedsYou from '../NeedsYou/NeedsYou';
import ReviewResult from '../ReviewResult/ReviewResult';
import RunDialog, { type RunAsk } from '../RunStrip/RunDialog';
import RunStrip from '../RunStrip/RunStrip';
import StageBoard from '../StageBoard/StageBoard';
import Segmented from '../ui/Segmented/Segmented';
import { LAYOUT_KEY, toLayout } from '../../lib/client/board-stages';
import { replacesLead } from '../../lib/client/promote';
import AgentDetails from '../AgentDetails/AgentDetails';
import LessonsModal from '../AgentDetails/LessonsModal';
import { boardTotals, filesLabel, formatCount, formatSpan, openQuestions, toolCallsLabel } from '../../lib/client/agent-details';
import ConfirmModal from '../ui/ConfirmModal/ConfirmModal';
import NewLeadModal from '../NewLeadModal/NewLeadModal';
import PlanModal from '../PlanModal/PlanModal';
import TaskModal from '../TaskModal/TaskModal';
import WorkspaceFinishPrompt from '../WorkspaceFinishPrompt/WorkspaceFinishPrompt';
import { visibleProjects } from '../ProjectVisibilityList/ProjectVisibilityList';
import AgentBot, { BOT_COLORS } from '../ui/AgentBot/AgentBot';
import Button from '../ui/Button/Button';
import Checkbox from '../ui/Checkbox/Checkbox';
import Notice from '../ui/Notice/Notice';
import Select from '../ui/Select/Select';
import StatusDot from '../ui/StatusDot/StatusDot';
import BranchLabel from '../ui/BranchLabel/BranchLabel';
import styles from './AgentsView.module.scss';

const COLUMNS: { id: KanbanColumn; label: string }[] = [
  { id: 'queued', label: 'Queued or idle' },
  { id: 'working', label: 'Working' },
  { id: 'checks', label: 'Checks' },
  { id: 'review', label: 'Review' },
  { id: 'needs', label: 'Needs you' },
  { id: 'merged', label: 'Merged' },
];
const MERGED_SHOWN = 5;

const DOT: Record<BoardColumn, 'live' | 'waiting' | 'unviewed' | 'neutral'> = {
  todo: 'neutral',
  idle: 'neutral',
  working: 'live',
  waiting: 'waiting',
  review: 'unviewed',
  done: 'neutral',
  lead: 'neutral',
};

// The lead has no column to say how it is doing.
const LEAD_STATUS = { working: 'working', waiting: 'waiting for you', done: 'finished', idle: 'idle' };

const QUIET_MS = 3 * 60_000;

const PROJECT_KEY = 'seshmux-agents-project';
const LAYOUTS = [{ id: 'board', label: 'Board' }, { id: 'stages', label: 'Stages' }];
// Details open beside the board when it keeps this much next to the 380px panel: its six columns
// then fit without scrolling. Else in a dialog.
const DOCK_FROM = 970 + 380;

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
  board: Board; // loaded by the page, also while this view is not shown
  opening: Need | null; // picked in the top bar or a toast
  onOpened: () => void; // forget it, or coming back to this view would do it again
  live: LiveSession[]; // every running terminal
  statuses: Record<string, NIStatus>; // by ptyId, from the events feed
  onRefreshLive: () => void;
};

export default function AgentsView({ touchPings, board, opening, onOpened, live, statuses, onRefreshLive }: AgentsViewProps) {
  const { state, dispatch } = useAppState();
  const [metaById, setMetaById] = useState<Map<string, SessionMeta>>(new Map());
  // Lazy clock: relative ages re-render every 30s while mounted, no per-second timers.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(onRefreshLive, [onRefreshLive]);

  // Custom session names (issue #63) override a card's auto title.
  const sessionNames = useSessionNames();
  const cards = mergeLive(rollup(state.tabs, metaById).cards, live, statuses, metaById).map((card) => ({
    ...card,
    title: customNameFor(sessionNames, card.provider, card.sessionId) ?? card.title,
  }));

  // Titles/durations: fetch session lists for just the projects with running agents, again
  // when one gets a session, since a new chat has no title before that.
  const projectIds = [...new Set(cards.flatMap((c) => c.projectId ?? []))];
  const sessionKey = cards.map((c) => `${c.projectId}/${c.sessionId}`).sort().join(',');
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
  }, [sessionKey]);

  // Also refetched when a terminal opens, closes or changes status: the server pairs each task
  // to its agent, and checks whether a review still matches the work.
  const { tasks, leads, closedLeads, plans, allRuns, offline, loadError, loads, listed, request } = board;
  const { setTasks, setLeads, setClosedLeads, setPlans } = board;
  const [error, setError] = useState<string | null>(null);
  const agentKey = cards.map((c) => c.ptyId + c.bucket).join(',');
  useEffect(request, [agentKey, request]);
  // What is shown now is what the server has.
  useEffect(() => setError((cur) => (cur === CONNECTION_LOST ? null : cur)), [loads]);
  const runs = currentRuns(allRuns, plans);

  // The numbers on the cards: one fetch for all of them, with the tasks and while an agent works.
  // A server without the route leaves the cards without numbers.
  const [numbers, setNumbers] = useState<AgentNumbers>({});
  const anyWorking = cards.some((c) => c.bucket === 'working');
  const numbersLoader = useRef<Throttled | null>(null);
  useEffect(() => {
    let cancelled = false;
    const loader = throttled(() => getAgentNumbers().then((n) => !cancelled && setNumbers(n)));
    numbersLoader.current = loader;
    const onVisible = () => !document.hidden && loader.request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      loader.stop();
    };
  }, []);
  useEffect(() => {
    numbersLoader.current!.request();
    if (!anyWorking) return;
    const t = setInterval(() => !document.hidden && numbersLoader.current!.request(), 15_000);
    return () => clearInterval(t);
  }, [listed, anyWorking]);
  const [detailsFor, setDetailsFor] = useState<Task | null>(null);
  const closeDetails = useCallback(() => setDetailsFor(null), []);
  // The board and the panel together: the board alone would change width by docking.
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!shell) return;
    const measure = () => setWide(shell.clientWidth >= DOCK_FROM);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(shell);
    return () => ro.disconnect();
  }, [shell]);
  const [lessonsFor, setLessonsFor] = useState<{ id: string; name: string } | null>(null);
  // The title of a card with a task: a button that opens its details.
  const titleButton = (task: Task, text: string, cls: string) => (
    <button
      type="button"
      className={styles.titleBtn}
      title="Details"
      onClick={(e) => {
        e.stopPropagation();
        setDetailsFor(task);
      }}
    >
      <span className={cls}>{text}</span>
    </button>
  );
  const [ask, setAsk] = useState<RunAsk | null>(null);
  const [newLeadFor, setNewLeadFor] = useState<{ id: string; name: string } | null>(null);
  const [planFor, setPlanFor] = useState<{ id: string; name: string } | null>(null);
  // Finishing a shared branch: the same prompt and route as any other workspace.
  const [finish, setFinish] = useState<{ plan: Plan; filesChanged: number; busy?: boolean; error?: string; result?: string } | null>(null);
  async function openFinish(plan: Plan) {
    // Fresh count: it decides whether discarding needs a typed confirmation.
    const ws = (await listWorkspaces(plan.projectId)).find((w) => w.dir === plan.dir);
    if (!ws) throw new Error('The folder of the shared branch is gone');
    setFinish({ plan, filesChanged: ws.filesChanged ?? 0 });
  }
  // The button that opened this goes away with the branch, so the focus goes to the project's name.
  function closeFinished(projectId: string) {
    setFinish(null);
    setTimeout(() => {
      const board = boardRef.current;
      (board?.querySelector<HTMLElement>(`[data-project="${CSS.escape(projectId)}"]`) ?? board?.querySelector('button'))?.focus();
    });
  }
  async function doFinish(mode: WorkspaceFinishMode, force: boolean) {
    if (!finish || finish.busy) return;
    setFinish({ ...finish, busy: true, error: undefined });
    try {
      const { hooksNote } = await finishWorkspace(finish.plan.dir!, mode, force);
      setPlans((cur) => cur.map((p) => (p.projectId === finish.plan.projectId ? { ...p, branch: undefined, dir: undefined } : p)));
      if (hooksNote) setFinish({ ...finish, busy: false, error: undefined, result: hooksNote });
      else closeFinished(finish.plan.projectId);
    } catch (e) {
      setFinish({ ...finish, busy: false, error: e instanceof Error ? e.message : 'could not finish it' });
    }
  }

  const [deleting, setDeleting] = useState<Task | null>(null);
  const [cleaning, setCleaning] = useState<{ id: string; count: number } | null>(null);
  const [modal, setModal] = useState<{ projectId?: string; task?: Task } | null>(null);
  const [leadPick, setLeadPick] = useState<{ filter: string; id: string } | null>(null);
  const [leadHeld, setLeadHeld] = useState<string | null>(null);
  const [leadModel, setLeadModel] = useState('');
  const models = useModels();
  const canLead = useCanLead();
  const [showDone, setShowDone] = useState<Set<string>>(new Set()); // project ids
  const [busy, setBusy] = useState<Set<string>>(new Set()); // task and project ids
  // Success needs no handling here: the server's 'tasks' event refreshes every open board.
  async function act({ id }: { id: string }, fn: () => Promise<unknown>) {
    setBusy((cur) => new Set(cur).add(id));
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'something went wrong');
      // Loads until the server is back, which also takes this message away.
      if (e instanceof ConnectionLost) setTimeout(request, RETRY_MS);
    } finally {
      setBusy((cur) => {
        const next = new Set(cur);
        next.delete(id);
        return next;
      });
    }
  }
  async function start(task: Task) {
    const result = await startTask(task.id);
    if (result.queued) return; // it waits for other tasks, then starts by itself
    const { ptyId, branch, promptSent } = result;
    // Pair them now: until the refetch lands, the agent would show as a second card.
    setTasks((cur) => cur?.map((t) => (t.id === task.id ? { ...t, state: 'started', ptyId, branch, promptSent } : t)) ?? null);
    // No tab: an agent of the board lives on the board. "Open terminal" on its card shows it.
  }

  async function sendGoal(id: string) {
    await sendTaskGoal(id);
    // Now, not at the next load: a second click would send it again.
    setTasks((cur) => cur?.map((t) => (t.id === id ? { ...t, promptSent: true } : t)) ?? null);
  }

  // A task made in the form: listed at once, so the started agent joins its card.
  function startNew(task: Task) {
    setTasks((cur) => [...(cur ?? []).filter((t) => t.id !== task.id), task]);
    void act(task, () => start(task));
  }

  async function lead(project: { id: string; name: string }, model: string) {
    showLead(project, await startLead(project.id, model));
  }
  function showLead(project: { id: string; name: string }, { ptyId, tabMeta }: { ptyId: string; tabMeta: TabMeta }) {
    setLeads((cur) => [...cur.filter((l) => l.projectId !== project.id), { projectId: project.id, ptyId }]);
    dispatch({
      type: 'openTerm',
      ptyId,
      projectId: project.id,
      label: `${project.name} · lead`,
      provider: tabMeta.provider,
    });
    // Straight to its terminal: the next step is telling it what you want.
    dispatch({ type: 'setView', view: 'tabs' });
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

  const projects = visibleProjects(state.projects);
  const taskModal = modal ? <TaskModal projects={projects} tasks={tasks ?? []} {...modal} onStart={startNew} onClose={() => setModal(null)} /> : null;
  const finishModal = finish ? (
    <WorkspaceFinishPrompt
      open
      branch={finish.plan.branch!}
      filesChanged={finish.filesChanged}
      busy={finish.busy}
      error={finish.error}
      result={finish.result}
      note={
        tasks?.some((t) => t.base === finish.plan.branch && t.state === 'started')
          ? 'Some tasks are not merged into this branch yet. They would be left out.'
          : undefined
      }
      onFinish={(mode, force) => void doFinish(mode, force)}
      onClose={() => (finish.result ? closeFinished(finish.plan.projectId) : setFinish(null))}
    />
  ) : null;
  const notice = offline || loadError || error ? (
    <div className={styles.notices}>
      {offline ? <Notice tone="warning">The connection to seshmux is lost. Trying again… What you see here may be out of date.</Notice> : null}
      {loadError ? <Notice tone="error">{loadError}</Notice> : null}
      {error ? (
        <Notice tone="error" onDismiss={() => setError(null)}>
          {error}
        </Notice>
      ) : null}
    </div>
  ) : null;

  const items = boardItems(cards, tasks ?? [], leads, closedLeads);
  const colors = botColors(items.map((i) => i.id), BOT_COLORS);
  const needs = needsYou(items, plans, runs, leads, closedLeads);
  const allBoards = boardsByProject(items, state.projects);

  const [savedProject, setSavedProject] = useState(() => localStorage.getItem(PROJECT_KEY) ?? '');
  const filterOptions = [...projects, ...allBoards.filter((b) => b.id && !projects.some((p) => p.id === b.id))];
  // '' = all. Not cleared from storage when missing: the project list may still be loading.
  const only = filterOptions.find((p) => p.id === savedProject);
  const filter = only?.id ?? '';
  const leadless = projects.filter((p) => !leads.some((l) => l.projectId === p.id));
  // The user's pick counts only under the filter it was made with. The suggestion follows the
  // board, but is held while the pointer or the focus is here, so it can't change under a click.
  const leadPicked =
    leadPick?.filter === filter ? leadPick.id : (leadHeld ?? suggestProject(filter, items, leadless));
  const holdLead = () => setLeadHeld((cur) => cur ?? leadPicked);
  const leadProject = leadless.find((p) => p.id === leadPicked);
  const leadProvider = canLead?.[0]; // the one the server starts
  // Hidden once it is known that no agent here can lead; off while that is not known yet.
  const replaces = replacesLead(closedLeads, leadProject?.id);
  const leadPicker = leadless.length && (leadProvider || !canLead) ? (
    <span
      className={styles.leadPicker}
      onPointerEnter={holdLead}
      onFocus={holdLead}
      onPointerLeave={(e) => !e.currentTarget.contains(document.activeElement) && setLeadHeld(null)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setLeadHeld(null)}
    >
      <Select
        aria-label="Project for the lead agent"
        options={projectOptions(leadless, !!leadProject)}
        value={leadProject?.id ?? ''}
        onChange={(id) => setLeadPick({ filter, id })}
      />
      {leadProvider ? (
        <label className={styles.pick}>
          <span>Model</span>
          <ModelSelect provider={leadProvider} value={leadModel} onChange={setLeadModel} />
        </label>
      ) : null}
      <Button
        disabled={!leadProvider || !leadProject || busy.has(leadProject.id)}
        title="An agent that splits up the work, suggests other agents and keeps track of them"
        onClick={() => leadProject && void act(leadProject, () => lead(leadProject, leadModel))}
      >
        Start lead agent
      </Button>
      {replaces ? <span className={styles.owns}>{replaces}</span> : null}
    </span>
  ) : null;
  const newTask = () => setModal({ projectId: suggestProject(filter, items, projects) });

  const [layout, setLayout] = useState(() => toLayout(localStorage.getItem(LAYOUT_KEY)));
  const pickLayout = (id: string) => {
    setLayout(toLayout(id));
    localStorage.setItem(LAYOUT_KEY, id);
  };

  const pickProject = (id: string) => {
    setSavedProject(id);
    localStorage.setItem(PROJECT_KEY, id);
  };
  const boards = only
    ? [allBoards.find((b) => b.id === only.id) ?? { id: only.id, name: only.name, cards: [] }]
    : allBoards;
  const { here, elsewhere } = splitNeeds(needs, filter);
  const projectName = (id: string) => state.projects.find((p) => p.id === id)?.name ?? (id || 'Other');

  // So a filter doesn't hide which project asks for something.
  const withNeeds = (p: { id: string; name: string }) => {
    const n = needs.filter((need) => need.projectId === p.id).length;
    return n ? `${p.name} (${n})` : p.name;
  };

  function openCard(ptyId: string) {
    const tab = state.tabs.find((t) => t.kind === 'term' && t.ptyId === ptyId);
    const session = live.find((l) => l.ptyId === ptyId);
    if (tab) dispatch({ type: 'activateTab', id: tab.id });
    else if (session) {
      const project = state.projects.find((p) => p.id === session.projectId)?.name;
      openLive(session, state.projects, dispatch, project && agentLabel(project, session, tasks ?? [], leads));
    }
    else return;
    dispatch({ type: 'setView', view: 'tabs' });
  }
  function resolveNeed({ id, kind, projectId, ptyId, taskId, runId, questionId, newLead }: Need) {
    const project = { id: projectId, name: projectName(projectId) };
    if (kind === 'plan') setPlanFor(project);
    else if (ptyId) openCard(ptyId);
    else if (newLead) setNewLeadFor(project);
    else if (kind === 'lead') void act(project, async () => showLead(project, await reopenLead(projectId)));
    else if (runId && !taskId) setAsk({ runId, questionId, kind: questionId ? 'question' : (kind as RunAsk['kind']) });
    else if (kind === 'start') {
      const task = tasks?.find((t) => t.id === taskId);
      if (task) void act(task, () => start(task));
    } else if (kind === 'waiting' && taskId) void act({ id: taskId }, () => sendGoal(taskId));
    else boardRef.current?.querySelector<HTMLElement>(`[data-flip-id="${CSS.escape(taskId ?? id)}"]`)?.focus();
  }

  const opened = useRef<Need | null>(null);
  useEffect(() => {
    if (!opening || opened.current === opening || !tasks) return;
    // Its card may have to be found on the board.
    if (filter && filter !== opening.projectId) return pickProject('');
    opened.current = opening;
    onOpened();
    resolveNeed(opening);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening, tasks, filter]);

  if (!items.length && !needs.length) {
    return (
      <div className={styles.empty}>
        <div className={styles.mark}>◫</div>
        {tasks ? (
          <>
            <div>No agents or tasks yet.</div>
            <div>A task is one agent for one job. A lead agent plans bigger work with you and suggests the agents for it.</div>
          </>
        ) : null}
        {notice}
        {projects.length ? (
          <Button variant="primary" onClick={newTask}>
            New task
          </Button>
        ) : null}
        {tasks ? leadPicker : null}
        {taskModal}
        {finishModal}
      </div>
    );
  }

  const suggested = (task: Task) => task.fromLead && task.state === 'todo';
  const renderDelete = (task: Task) => (
    <Button
      variant="link"
      disabled={busy.has(task.id)}
      title="Removes the task. Its branch and files are kept."
      onClick={() => setDeleting(task)}
    >
      {suggested(task) ? 'Decline' : 'Delete'}
    </Button>
  );

  const renderTask = (task: Task, column: BoardColumn) => {
    const unmet = task.state === 'todo' ? unmetTasks(task.after, tasks ?? []) : [];
    const mergeable = task.base && task.review?.verdict === 'pass' && !task.reviewStale;
    const off = busy.has(task.id);
    const managed = isManaged(runs, task);
    const run = runs.find((r) => isManaged([r], task));
    const stuck = run && runAgents(run, [task]).find((a) => a.task)?.state?.stuck;
    const setCheck = (i: number, done: boolean) =>
      updateTask(task.id, { checks: task.checks.map((c, j) => (j === i ? { ...c, done } : c)) });
    return (
      <div className={styles.task}>
        {managed && task.state === 'todo' ? <span className={styles.owns}>The run starts it when it is its turn.</span> : null}
        {stuck && !task.ptyId ? <span className={styles.owns}>{stuck}.{run.status === 'blocked' ? ' Choose Try again under Needs you.' : ' The run will offer to try again.'}</span> : null}
        {task.fromLead && task.state === 'todo' && !task.queued && !managed ? (
          <span className={styles.suggested}>Suggested by the lead agent. Start it to approve.</span>
        ) : null}
        {unmet.length ? (
          <span className={styles.owns}>
            {task.queued ? 'Will start by itself after: ' : 'Starts after: '}
            {unmet.map((t) => (t ? t.goal.split('\n')[0].slice(0, 80) : 'a deleted task (edit to remove it)')).join('; ')}
          </span>
        ) : null}
        {task.owns?.length ? <span className={styles.owns}>May change: {task.owns.join(', ')}</span> : null}
        <ReviewResult task={task} />
        {task.checks.map((check, i) => (
          <label key={i} className={styles.check}>
            <Checkbox
              checked={check.done}
              disabled={off || inRun(runs, task)}
              label={check.text}
              onChange={(done) => void act(task, () => setCheck(i, done))}
            />
            <span>{check.text}</span>
          </label>
        ))}
        <div className={styles.actions}>
          {task.queued ? (
            <Button
              variant="chip"
              disabled={off}
              onClick={() => void act(task, () => updateTask(task.id, { queued: false }))}
            >
              Don’t start
            </Button>
          ) : task.ptyId || managed ? null : (
            <Button variant="chip" disabled={off} onClick={() => void act(task, () => start(task))}>
              {task.state !== 'todo' ? 'Start again' : unmet.length ? 'Start when ready' : 'Start'}
            </Button>
          )}
          {task.ptyId && !task.promptSent ? (
            <Button
              variant="chip"
              disabled={off}
              title="Types the goal into the agent. First open it and answer anything it is asking, such as trusting the folder."
              onClick={() => void act(task, () => sendGoal(task.id))}
            >
              Send goal
            </Button>
          ) : null}
          {column === 'review' && !managed && !task.reviewing ? (
            <Button
              variant="chip"
              disabled={off}
              title="Another agent checks the committed work. Problems go back to this agent, for up to 3 reviews."
              onClick={() => void act(task, () => reviewTask(task.id))}
            >
              {task.review ? 'Review again' : 'Review'}
            </Button>
          ) : null}
          {column === 'review' && !managed && mergeable && !task.reviewing ? (
            <Button
              variant="chip"
              disabled={off}
              title={`Merges the reviewed work into ${task.base}. Your own branch is not touched.`}
              onClick={() => void act(task, () => mergeTask(task.id))}
            >
              Merge into {task.base}
            </Button>
          ) : null}
          {column === 'review' && !managed ? (
            <Button variant="chip" disabled={off} onClick={() => void act(task, () => updateTask(task.id, { state: 'done' }))}>
              Mark done
            </Button>
          ) : null}
          {task.state === 'todo' && !inRun(runs, task) ? (
            <Button variant="link" disabled={off} onClick={() => setModal({ task })}>
              Edit
            </Button>
          ) : null}
          {task.ptyId || managed ? null : renderDelete(task)}
        </div>
      </div>
    );
  };

  const askedRun = runs.find((r) => r.id === ask?.runId);
  const renderRun = (run: Run) => {
    const used = rolesInUse(run.spec).flatMap((role) => run.spec.models[role] ?? []);
    const control = (action: 'pause' | 'resume') => () => void act(run, () => runAction(run.id, action));
    return (
      <RunStrip
        key={run.id}
        run={run}
        tasks={tasks ?? []}
        models={[...new Set(used.map((m) => modelLabel(models[m.provider], m.model)))].join(', ')}
        working={items.filter((i) => i.task && isManaged([run], i.task) && i.agent?.bucket === 'working').length}
        busy={busy.has(run.id)}
        onPause={control('pause')}
        onResume={control('resume')}
        onStop={() => setAsk({ runId: run.id, kind: 'stop' })}
        onOpenTerminal={openCard}
      />
    );
  };

  const renderPlan = (project: { id: string; name: string }) => {
    const plan = plans.find((p) => p.projectId === project.id);
    const left = (tasks ?? []).filter((t) => plan?.dir && t.base === plan.branch && t.state === 'started').length;
    if (!plan) {
      return (
        <Button
          variant="link"
          title="What every agent here must work to, and a shared branch for their combined work"
          onClick={() => setPlanFor(project)}
        >
          + Plan
        </Button>
      );
    }
    return (
      <>
        <Button variant={plan.approved ? 'link' : 'primary'} onClick={() => setPlanFor(project)}>
          {plan.approved ? 'Plan' : 'Read and approve the plan'}
        </Button>
        {plan.dir ? (
          <>
            {left ? <span className={styles.owns}>{left} unmerged</span> : null}
            {heldByRun(plan.dir, { runs, plans, tasks: [] }) ? null : (
              <Button
                variant="link"
                aria-disabled={busy.has(project.id)}
                onClick={() => !busy.has(project.id) && void act(project, () => openFinish(plan))}
              >
                Finish branch
              </Button>
            )}
          </>
        ) : null}
      </>
    );
  };

  // What only a closed lead's card offers.
  const renderClosedLead = (lead: ClosedLead) => {
    const project = { id: lead.projectId, name: projectName(lead.projectId) };
    const { reopen, forget } = closedLeadActions(project.id, needs, runs);
    return (
      <div className={styles.task}>
        <span className={styles.owns}>
          {reopen ? 'Reopen it to go on with the same conversation.' : 'The run waits for it: reopen it under Needs you.'}
          {forget ? ' If you forget it, only this card goes away: the conversation stays in the session list.' : ''}
        </span>
        <div className={styles.actions}>
          {reopen ? (
            <Button
              variant="chip"
              disabled={busy.has(project.id)}
              onClick={() => void act(project, async () => showLead(project, await reopenLead(project.id)))}
            >
              Reopen lead
            </Button>
          ) : null}
          {forget ? (
            <Button
              variant="link"
              disabled={busy.has(project.id)}
              onClick={() =>
                void act(project, async () => {
                  await forgetLead(project.id);
                  setClosedLeads((cur) => cur.filter((l) => l.projectId !== project.id));
                })
              }
            >
              Forget lead
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  // What a finished task offers. A run goes by its tasks: without one, or with one opened
  // again, it would wait forever.
  const renderDoneActions = (task: Task) =>
    inRun(runs, task) ? null : (
      <>
        <Button variant="link" disabled={busy.has(task.id)} onClick={() => void act(task, () => updateTask(task.id, { state: 'open' }))}>
          Reopen
        </Button>
        {renderDelete(task)}
      </>
    );

  // One card: bot and name, the last thing it did, and its numbers. Everything else is in `more`,
  // which shows while the card is pointed at or has the focus, and always on touch screens.
  const renderItem = (item: BoardItem) => {
    const { id, task, agent, closedLead, column } = item;
    const lead = column === 'lead' && !closedLead;
    const provider = agent?.provider ?? task?.provider ?? closedLead?.provider ?? leads.find((l) => l.ptyId === agent?.ptyId)?.provider;
    const acts = (agent?.sessionId && activity[agent.sessionId]) || [];
    const last = acts[acts.length - 1];
    const open = !!agent && expanded.has(agent.ptyId);
    const leadOf = agent && leads.find((l) => l.ptyId === agent.ptyId);
    const quietMs = agent?.bucket === 'working' && last ? now - last.ts : 0;
    const n = task && numbers[task.id];
    const { column: placed, questions } = kanbanOf(item, needs, runs);
    const model = task?.model
      ? modelLabel(models[task.provider], task.model)
      : lead && leadOf?.model
        ? modelLabel(leadOf.provider && models[leadOf.provider], leadOf.model)
        : closedLead?.model
          ? modelLabel(closedLead.provider && models[closedLead.provider], closedLead.model)
          : null;
    const unmet = task?.state === 'todo' ? unmetTasks(task.after, tasks ?? []) : [];
    const line = closedLead
      ? 'closed'
      : task?.state === 'done'
        ? task.merged ? `merged into ${task.base}` : 'done'
        : last
          ? plainText(last.text)
          : unmet.length
            ? `waits for ${unmet.length} task${unmet.length === 1 ? '' : 's'}`
            : task?.fromLead && task.state === 'todo'
              ? 'suggested by the lead agent'
              : task?.state === 'todo' ? 'not started' : lead && agent ? LEAD_STATUS[agent.bucket] : null;
    const name = column === 'lead' ? 'Lead' : task ? taskName(task) : agent!.title;
    return (
      <div key={id} data-flip-id={id} tabIndex={-1} className={`${styles.card} ${task && task.id === detailsFor?.id ? styles.selected : ''}`}>
        {/* Not a button: its title is one, and a button holds no button. "Open terminal" is the keyboard's way. */}
        <div
          className={`${styles.cardMain} ${agent ? styles.clickable : ''}`}
          title={agent ? 'Open terminal' : undefined}
          onClick={agent ? () => openCard(agent.ptyId) : undefined}
        >
          <span className={styles.cardTop}>
            {provider ? (
              <AgentBot
                provider={provider}
                color={colors.get(closedLead ? `lead-${closedLead.projectId}` : id)!}
                mood={!agent ? 'idle' : agent.bucket === 'working' ? 'working' : agent.bucket === 'waiting' ? 'waiting' : 'idle'}
              />
            ) : (
              <StatusDot status={DOT[column]} size={7} />
            )}
            {task ? (
              titleButton(task, name, styles.name)
            ) : agent ? (
              <button
                type="button"
                className={styles.titleBtn}
                title={`${agent.title}: open terminal`}
                onClick={(e) => {
                  e.stopPropagation();
                  openCard(agent.ptyId);
                }}
              >
                <span className={styles.name}>{name}</span>
              </button>
            ) : (
              <span className={styles.name}>{name}</span>
            )}
          </span>
          {line ? <span className={styles.line}>{line}</span> : null}
          <span className={styles.cardMeta}>
            {placed === 'queued' && agent?.bucket === 'idle' && line !== 'idle' ? <span>idle</span> : null}
            {model ? <span>{model}</span> : null}
            {n && !n.uncounted ? <span title={toolCallsLabel(n.toolCalls)}>{n.toolCalls} tools</span> : null}
            {n?.files ? <span>{filesLabel(n.files)}</span> : null}
            {agent && dur(agent, now) ? <span>{dur(agent, now)}</span> : null}
            {n && n.sentBack > 0 ? <span className={styles.sentBack}>sent back {n.sentBack}×</span> : null}
            {quietMs >= QUIET_MS ? (
              <span className={styles.quiet} title="It says it is working, but has written nothing lately">
                quiet {Math.floor(quietMs / 60_000)}m
              </span>
            ) : null}
            {questions ? (
              <span className={styles.badge} title={`${questions} open for you`}>
                {questions}
              </span>
            ) : null}
          </span>
        </div>
        {/* A closed lead's card has nothing to focus, so its buttons can't wait for the focus. */}
        <div className={`${styles.more} ${open || closedLead ? styles.open : ''}`}>
          {agent || task?.branch || task?.role ? (
            <span className={`${styles.cardMeta} ${styles.moreMeta}`}>
              {(agent?.branch ?? task?.branch) ? (
                <span className={styles.branch}>
                  {agent?.isWorkspace ? <span className={styles.workspaceMark} title="Workspace session">⑃</span> : null}
                  <BranchLabel branch={(agent?.branch ?? task?.branch)!} />
                </span>
              ) : null}
              {task?.role ? <span>{task.role}</span> : null}
              {lead && agent ? <span>{LEAD_STATUS[agent.bucket]}</span> : null}
              {agent && ago(agent.lastActivityTs, now) ? <span>{ago(agent.lastActivityTs, now)}</span> : null}
            </span>
          ) : null}
          {open ? (
            <div id={`activity-${id}`} className={styles.activity}>
              {acts.map((a, i) => (
                <span key={i} className={styles[a.kind]}>
                  {a.kind === 'tool' ? a.text : plainText(a.text)}
                </span>
              ))}
            </div>
          ) : null}
          {agent ? (
            <div className={styles.agentActions}>
              <Button variant="chip" onClick={() => openCard(agent.ptyId)}>
                Open terminal
              </Button>
              {acts.length > 0 ? (
                <Button
                  variant="link"
                  aria-expanded={open}
                  aria-controls={`activity-${id}`}
                  onClick={() =>
                    setExpanded((cur) => {
                      const next = new Set(cur);
                      if (!next.delete(agent.ptyId)) next.add(agent.ptyId);
                      return next;
                    })
                  }
                >
                  {open ? 'Show less' : 'Show more'}
                </Button>
              ) : null}
            </div>
          ) : null}
          {closedLead ? renderClosedLead(closedLead) : null}
          {task?.state === 'done' ? (
            <div className={styles.agentActions}>{renderDoneActions(task)}</div>
          ) : task ? (
            renderTask(task, column)
          ) : null}
        </div>
      </div>
    );
  };

  const toggleDone = (projectId: string) =>
    setShowDone((cur) => {
      const next = new Set(cur);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });

  const renderDone = (projectId: string, done: BoardItem[]) => {
    if (!done.length) return null;
    const open = showDone.has(projectId);
    return (
      <div className={styles.done}>
        <Button
          variant="link"
          onClick={() => toggleDone(projectId)}
        >
          {open ? 'Hide' : 'Show'} {done.length} done
        </Button>
        {open
          ? done.map(({ id, task }) => (
              <div key={id} className={styles.doneRow}>
                {titleButton(task!, task!.goal, styles.doneGoal)}
                {numbers[id] ? (
                  <span className={styles.owns}>
                    {[
                      numbers[id].uncounted ? null : toolCallsLabel(numbers[id].toolCalls),
                      numbers[id].files ? filesLabel(numbers[id].files) : null,
                      numbers[id].sentBack > 0 ? `sent back ${numbers[id].sentBack}×` : null,
                    ].filter(Boolean).join(', ')}
                  </span>
                ) : null}
                {task!.merged ? <span className={styles.owns}>in {task!.base}</span> : null}
                {renderDoneActions(task!)}
              </div>
            ))
          : null}
      </div>
    );
  };

  const renderStages = (projectId: string, cards: BoardItem[]) => {
    const run = runs.find((r) => r.projectId === projectId);
    const inStages = (i: BoardItem) => !!run && !!i.task && isManaged([run], i.task);
    return (
      <>
        {/* A closed lead has buttons of its own, so it stays a full card. */}
        <div className={styles.lead}>{cards.filter((c) => c.closedLead).map(renderItem)}</div>
        <StageBoard
          items={cards.filter((c) => !c.closedLead)}
          run={run}
          colors={colors}
          selected={cards.find((c) => c.task && c.task.id === detailsFor?.id)?.id}
          sentBack={(id) => numbers[id]?.sentBack ?? 0}
          needs={(i) => needs.some((n) => (i.task ? n.taskId === i.task.id : n.id === i.id))}
          onSelect={(i) => (i.task ? setDetailsFor(i.task) : openCard(i.agent!.ptyId))}
        />
        {renderDone(projectId, cards.filter((c) => c.column === 'done' && !inStages(c)))}
      </>
    );
  };

  // Its task as it is now; gone once the task is deleted.
  const shown = detailsFor && (tasks ? tasks.find((t) => t.id === detailsFor.id) : detailsFor);
  const shownPty = shown ? items.find((i) => i.task?.id === shown.id)?.agent?.ptyId : undefined;
  const details = shown ? (
    <AgentDetails
      key={shown.id}
      task={shown}
      docked={wide}
      questions={openQuestions(shown.id, needs, runs)}
      modelName={shown.model ? modelLabel(models[shown.provider], shown.model) : undefined}
      onClose={closeDetails}
      onOpenTerminal={
        shownPty
          ? () => {
              closeDetails();
              openCard(shownPty);
            }
          : undefined
      }
    />
  ) : null;

  const shownCards = boards.flatMap((b) => b.cards);
  const totals = boardTotals(shownCards.flatMap((c) => c.task?.id ?? []), numbers);
  const meters = [
    ['tool calls', formatCount(totals.toolCalls)],
    ['sent back', formatCount(totals.sentBack)],
    ['working', String(shownCards.filter((c) => c.agent?.bucket === 'working').length)],
  ];

  return (
    <div className={styles.shell} ref={setShell}>
    <div className={styles.boards} ref={boardRef}>
      {taskModal}
      {planFor ? (
        <PlanModal project={planFor} plan={plans.find((p) => p.projectId === planFor.id)} running={runs.some((r) => r.projectId === planFor.id)} onClose={() => setPlanFor(null)} />
      ) : null}
      {cleaning ? (
        <ConfirmModal
          title={`${projectName(cleaning.id)}: clean up finished agents?`}
          text={`This closes ${cleaning.count === 1 ? 'the agent whose work is' : `the ${cleaning.count} agents whose work is`} merged, and removes ${cleaning.count === 1 ? 'its copy' : 'their copies'} of the project.\n\nBranches stay, and ignored files such as .env move to .seshmux/leftovers. Installed packages and build folders are deleted. An agent that is busy or has uncommitted files is kept.`}
          confirm="Clean up"
          cancel="Keep them"
          onConfirm={() => {
            setCleaning(null);
            void act(cleaning, async () => {
              const { kept } = await cleanUpTasks(cleaning.id);
              if (kept.length) throw new Error(`Not cleaned up: ${kept.map((k) => `${k.goal} (${k.why})`).join('; ')}`);
            });
          }}
          onClose={() => setCleaning(null)}
        />
      ) : null}
      {deleting ? (
        <ConfirmModal
          title={`${projectName(deleting.projectId)}: ${suggested(deleting) ? 'decline this task?' : 'delete this task?'}`}
          text={`"${taskName(deleting)}"\n\nIts goal and checks are gone for good.${deleting.branch ? ' Its branch and files are kept.' : ''}`}
          confirm={suggested(deleting) ? 'Decline' : 'Delete'}
          cancel="Keep it"
          onConfirm={() => {
            setDeleting(null);
            void act(deleting, () => deleteTask(deleting.id));
          }}
          onClose={() => setDeleting(null)}
        />
      ) : null}
      {newLeadFor ? (
        <NewLeadModal
          projectName={newLeadFor.name}
          old={closedLeads.find((l) => l.projectId === newLeadFor.id)}
          onStart={(model) => {
            setNewLeadFor(null);
            void act(newLeadFor, () => lead(newLeadFor, model));
          }}
          onClose={() => setNewLeadFor(null)}
        />
      ) : null}
      {ask && askedRun ? (
        <RunDialog
          key={`${ask.runId} ${ask.kind} ${ask.questionId}`}
          ask={ask}
          run={askedRun}
          projectName={projectName(askedRun.projectId)}
          tasks={tasks ?? []}
          onAsk={setAsk}
          onFinishBranch={() => {
            setAsk(null);
            const plan = plans.find((p) => p.projectId === askedRun.projectId);
            if (plan) void act({ id: plan.projectId }, () => openFinish(plan));
          }}
          offline={offline}
          lead={leadState(askedRun.projectId, leads, closedLeads)}
          onReopenLead={async () => {
            // Stays here, unlike the lead's card: going to its terminal would close the dialog.
            const { ptyId } = await reopenLead(askedRun.projectId);
            setLeads((cur) => [...cur.filter((l) => l.projectId !== askedRun.projectId), { projectId: askedRun.projectId, ptyId }]);
            onRefreshLive();
          }}
          onRefresh={request}
          onClose={() => setAsk(null)}
        />
      ) : null}
      {finishModal}
      {notice}
      <div className={styles.toolbar}>
        <Button variant="primary" disabled={!projects.length} onClick={newTask}>
          New task
        </Button>
        {leadPicker}
        <dl className={styles.totals} aria-label="Totals of the projects shown">
          {meters.map(([label, value]) => (
            <div key={label} className={styles.meter}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <Segmented options={LAYOUTS} value={layout} onChange={pickLayout} />
        <label className={styles.filter}>
          <span>Project</span>
          <Select
            options={[{ value: '', label: 'All projects' }, ...filterOptions.map((p) => ({ value: p.id, label: withNeeds(p) }))]}
            value={filter}
            onChange={pickProject}
          />
        </label>
      </div>
      <NeedsYou
        needs={here}
        elsewhere={elsewhere}
        projectName={projectName}
        busy={busy}
        onAct={resolveNeed}
        onShowAll={() => pickProject('')}
      />
      {lessonsFor ? <LessonsModal project={lessonsFor} onClose={() => setLessonsFor(null)} /> : null}
      {boards.map((board) => {
        const run = runs.find((r) => r.projectId === board.id);
        const branch = plans.find((p) => p.projectId === board.id)?.branch ?? run?.branch;
        const placed = board.cards.map((item) => ({ item, ...kanbanOf(item, needs, runs) }));
        // A finished run has no end time, so it shows none.
        const ran = run && run.status !== 'ready' ? formatSpan(run.startedAt, now) : null;
        const all = showDone.has(board.id);
        const leftover = (tasks ?? []).filter((t) => t.projectId === board.id && t.canCleanUp && !isManaged(runs, t)).length;
        return (
          <section key={board.id} className={styles.project} aria-label={board.name}>
            <div className={styles.projectHead}>
              <h2 className={styles.projectName} data-project={board.id} tabIndex={-1}>{board.name}</h2>
              {branch ? (
                <span className={styles.shared} title={`Reviewed work is merged into this branch: ${branch}`}>
                  <BranchLabel branch={branch} />
                </span>
              ) : null}
              <span className={styles.summary}>
                {boardSummary(placed.filter((c) => !c.item.closedLead), needs.filter((n) => n.projectId === board.id).length)}
              </span>
              <span className={styles.headActions}>
                {projects.some((p) => p.id === board.id) ? (
                  <Button variant="link" title={`New task in ${board.name}`} onClick={() => setModal({ projectId: board.id })}>
                    + Task
                  </Button>
                ) : null}
                {projects.some((p) => p.id === board.id) ? renderPlan(board) : null}
                <Button variant="link" title="What the lead goes on from, and what earlier runs recorded" onClick={() => setLessonsFor(board)}>
                  Notes and lessons
                </Button>
                {leftover ? (
                  <Button
                    variant="link"
                    disabled={busy.has(board.id)}
                    title="Closes the agents whose work is merged and removes their folders"
                    onClick={() => setCleaning({ id: board.id, count: leftover })}
                  >
                    Clean up {leftover} finished
                  </Button>
                ) : null}
              </span>
              {ran ? <span className={styles.ran} title="Since the run started">{ran}</span> : null}
            </div>
            {runs.filter((r) => r.projectId === board.id).map(renderRun)}
            {layout === 'stages' ? (
              <div className={styles.stagesBody}>{renderStages(board.id, board.cards)}</div>
            ) : (
              <div className={styles.board}>
                {COLUMNS.map((col) => {
                  const here = placed.filter((c) => c.column === col.id).map((c) => c.item);
                  const merged = col.id === 'merged';
                  // Earlier features of the project are behind "show all".
                  const ofBranch = branch ? here.filter((c) => !c.task?.base || c.task.base === branch) : here;
                  const shown = !merged ? here : all ? newestFirst(here) : newestFirst(ofBranch).slice(0, MERGED_SHOWN);
                  const label = merged && !branch ? 'Done' : col.label; // nothing to merge into
                  return (
                    <div key={col.id} className={styles.column} role="group" aria-label={label}>
                      <div className={styles.colHead}>
                        <span>{label}</span>
                        <span className={styles.colCount}>{here.length}</span>
                      </div>
                      {shown.map(renderItem)}
                      {shown.length === 0 ? <div className={styles.colEmpty}>{here.length ? 'nothing on this branch yet' : 'nobody here'}</div> : null}
                      {merged && (all ? here.length > Math.min(ofBranch.length, MERGED_SHOWN) : here.length > shown.length) ? (
                        <Button variant="link" aria-expanded={all} onClick={() => toggleDone(board.id)}>
                          {all ? 'show fewer' : `show all ${here.length}`}
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
    {details}
    </div>
  );
}
