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
import { agentLabel, boardItems, botColors, suggestProject, type BoardColumn, type BoardItem } from '../../lib/client/task-board';
import {
  CONNECTION_LOST,
  ConnectionLost,
  deleteTask,
  forgetLead,
  finishWorkspace,
  getActivity,
  getSessions,
  getTasks,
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
import { boardTotals, formatCount, openQuestions, toolCallsLabel } from '../../lib/client/agent-details';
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
  lead: 'neutral',
};

// The lead has no column to say how it is doing.
const LEAD_STATUS = { working: 'working', waiting: 'waiting for you', done: 'finished', idle: 'idle' };

const RETRY_MS = 2000;
const QUIET_MS = 3 * 60_000;

const PROJECT_KEY = 'seshmux-agents-project';
const LAYOUTS = [{ id: 'board', label: 'Board' }, { id: 'stages', label: 'Stages' }];
// From here up, details open beside the board; below it, in a dialog.
const WIDE = '(min-width: 1100px)';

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
  live: LiveSession[]; // every running terminal
  statuses: Record<string, NIStatus>; // by ptyId, from the events feed
  onRefreshLive: () => void;
};

export default function AgentsView({ touchPings, taskPing, live, statuses, onRefreshLive }: AgentsViewProps) {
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
  const [tasks, setTasks] = useState<Task[] | null>(null); // null = not loaded yet
  const [leads, setLeads] = useState<Lead[]>([]);
  const [closedLeads, setClosedLeads] = useState<ClosedLead[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [allRuns, setAllRuns] = useState<Run[]>([]);
  const [refetch, setRefetch] = useState(0);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agentKey = cards.map((c) => c.ptyId + c.bucket).join(',');
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    getTasks()
      .then((r) => {
        if (cancelled) return;
        setOffline(false);
        setError((cur) => (cur === CONNECTION_LOST ? null : cur)); // what is shown now is what the server has
        setTasks(r.tasks);
        setLeads(r.leads);
        setClosedLeads(r.closedLeads);
        setPlans(r.plans);
        setAllRuns(r.runs);
      })
      .catch((e: Error) => {
        if (cancelled) return;
        if (!(e instanceof ConnectionLost)) return setError(e.message);
        // What is shown stays, and this is tried until the server is back.
        setOffline(true);
        retry = setTimeout(() => setRefetch((n) => n + 1), RETRY_MS);
      });
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [taskPing, agentKey, refetch]);
  const runs = currentRuns(allRuns, plans);

  // The numbers on the cards: one fetch for all of them, with the tasks and while an agent works.
  // A server without the route leaves the cards without numbers.
  const [numbers, setNumbers] = useState<AgentNumbers>({});
  const anyWorking = cards.some((c) => c.bucket === 'working');
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      getAgentNumbers()
        .then((n) => !cancelled && setNumbers(n))
        .catch(() => {});
    void load();
    const t = anyWorking ? setInterval(load, 15_000) : undefined;
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [taskPing, agentKey, refetch, anyWorking]);
  const [detailsFor, setDetailsFor] = useState<Task | null>(null);
  const closeDetails = useCallback(() => setDetailsFor(null), []);
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const mq = window.matchMedia(WIDE);
    const onChange = () => setWide(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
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
  const renderNumbers = (task: Task) => {
    const n = numbers[task.id];
    if (!n) return null;
    return (
      <>
        <span>{toolCallsLabel(n.toolCalls)}</span>
        {n.sentBack > 0 ? <span className={styles.sentBack}>sent back {n.sentBack}×</span> : null}
      </>
    );
  };


  const [ask, setAsk] = useState<RunAsk | null>(null);
  const [newLeadFor, setNewLeadFor] = useState<{ id: string; name: string } | null>(null);
  const [planFor, setPlanFor] = useState<{ id: string; name: string } | null>(null);
  // Finishing a shared branch: the same prompt and route as any other workspace.
  const [finish, setFinish] = useState<{ plan: Plan; filesChanged: number; busy?: boolean; error?: string } | null>(null);
  async function openFinish(plan: Plan) {
    // Fresh count: it decides whether discarding needs a typed confirmation.
    const ws = (await listWorkspaces(plan.projectId)).find((w) => w.dir === plan.dir);
    if (!ws) throw new Error('The folder of the shared branch is gone');
    setFinish({ plan, filesChanged: ws.filesChanged ?? 0 });
  }
  async function doFinish(mode: WorkspaceFinishMode, force: boolean) {
    if (!finish || finish.busy) return;
    setFinish({ ...finish, busy: true, error: undefined });
    try {
      await finishWorkspace(finish.plan.dir!, mode, force);
      setPlans((cur) => cur.map((p) => (p === finish.plan ? { ...p, branch: undefined, dir: undefined } : p)));
      setFinish(null);
    } catch (e) {
      setFinish({ ...finish, busy: false, error: e instanceof Error ? e.message : 'could not finish it' });
    }
  }

  const [deleting, setDeleting] = useState<Task | null>(null);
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
      if (e instanceof ConnectionLost) setTimeout(() => setRefetch((n) => n + 1), RETRY_MS);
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
  const notice = (
    <>
      {offline ? <Notice tone="warning">The connection to seshmux is lost. Trying again… What you see here may be out of date.</Notice> : null}
      {error ? (
        <Notice tone="error" onDismiss={() => setError(null)}>
          {error}
        </Notice>
      ) : null}
    </>
  );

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
    } else if (kind === 'waiting' && taskId) void act({ id: taskId }, () => sendTaskGoal(taskId));
    else boardRef.current?.querySelector<HTMLElement>(`[data-flip-id="${CSS.escape(taskId ?? id)}"]`)?.focus();
  }

  if (!items.length && !needs.length) {
    return (
      <div className={styles.empty}>
        <div className={styles.mark}>◫</div>
        {tasks ? <div>No agents or tasks yet.</div> : null}
        {notice}
        {projects.length ? (
          <Button variant="primary" onClick={newTask}>
            New task
          </Button>
        ) : null}
        {tasks ? leadPicker : null}
        {taskModal}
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
              onClick={() => void act(task, () => sendTaskGoal(task.id))}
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
            <span className={styles.shared} title="Reviewed work is merged into this branch">
              <BranchLabel branch={plan.branch!} />
            </span>
            {left ? <span className={styles.owns}>{left} unmerged</span> : null}
            {heldByRun(plan.dir, { runs, plans, tasks: [] }) ? null : (
              <Button variant="link" disabled={busy.has(project.id)} onClick={() => void act(project, () => openFinish(plan))}>
                Finish branch
              </Button>
            )}
          </>
        ) : null}
      </>
    );
  };

  const renderClosedLead = (lead: ClosedLead) => {
    const project = { id: lead.projectId, name: projectName(lead.projectId) };
    const { reopen, forget } = closedLeadActions(project.id, needs, runs);
    return (
      <>
        <div className={styles.cardMain}>
          <span className={styles.cardTop}>
            {lead.provider ? <AgentBot provider={lead.provider} color={colors.get(`lead-${project.id}`)!} /> : null}
            <span className={styles.leadTag}>Lead</span>
            <span className={styles.cardTitle}>Closed</span>
          </span>
          {lead.model ? (
            <span className={styles.cardMeta}>{modelLabel(lead.provider && models[lead.provider], lead.model)}</span>
          ) : null}
          <span className={styles.owns}>
            {reopen ? 'Reopen it to go on with the same conversation.' : 'The run waits for it: reopen it under Needs you.'}
            {forget ? ' If you forget it, only this card goes away: the conversation stays in the session list.' : ''}
          </span>
        </div>
        {reopen || forget ? (
          <div className={styles.agentActions}>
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
        ) : null}
      </>
    );
  };

  const renderItem = ({ id, task, agent, closedLead, column }: BoardItem) => (
    <div key={id} data-flip-id={id} tabIndex={-1} className={`${styles.card} ${task && task.id === detailsFor?.id ? styles.selected : ''}`}>
      {agent ? renderAgent(id, agent, column, task) : null}
      {closedLead ? renderClosedLead(closedLead) : null}
      {task && !agent ? (
        <div className={styles.cardMain}>
          <span className={styles.cardTop}>
            <AgentBot provider={task.provider} color={colors.get(id)!} />
            {titleButton(task, task.name ?? task.goal, styles.goal)}
          </span>
          {task.branch || task.model || task.role || numbers[task.id] ? (
            <span className={styles.cardMeta}>
              {task.branch ? <BranchLabel branch={task.branch} /> : null}
              {task.role ? <span>{task.role}</span> : null}
              {task.model ? <span>{modelLabel(models[task.provider], task.model)}</span> : null}
              {renderNumbers(task)}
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
                {titleButton(task!, task!.goal, styles.doneGoal)}
                {numbers[id] ? <span className={styles.owns}>{toolCallsLabel(numbers[id].toolCalls)}{numbers[id].sentBack > 0 ? `, sent back ${numbers[id].sentBack}×` : ''}</span> : null}
                {task!.merged ? <span className={styles.owns}>in {task!.base}</span> : null}
                {/* A run goes by its tasks: without one, or with one opened again, it would wait forever. */}
                {inRun(runs, task!) ? null : (
                  <>
                    <Button
                      variant="link"
                      disabled={busy.has(id)}
                      onClick={() => void act(task!, () => updateTask(id, { state: 'open' }))}
                    >
                      Reopen
                    </Button>
                    {renderDelete(task!)}
                  </>
                )}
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

  const renderAgent = (id: string, card: AgentCardData, column: BoardColumn, task?: Task) => {
    const items = (card.sessionId && activity[card.sessionId]) || [];
    const thought = items.filter((i) => i.kind !== 'tool').pop();
    const last = items[items.length - 1];
    const open = expanded.has(card.ptyId);
    const leadOf = leads.find((l) => l.ptyId === card.ptyId);
    const quietMs = card.bucket === 'working' && last ? now - last.ts : 0;
    return (
      <>
        {/* Not a button: its title is one, and a button holds no button. "Open terminal" below is the keyboard's way. */}
        <div className={`${styles.cardMain} ${styles.clickable}`} title="Open terminal" onClick={() => openCard(card.ptyId)}>
          <span className={styles.cardTop}>
            {card.provider ? (
              <AgentBot
                provider={card.provider}
                color={colors.get(id)!}
                mood={column === 'waiting' ? 'waiting' : card.bucket === 'done' ? 'idle' : card.bucket}
              />
            ) : (
              <StatusDot status={DOT[column]} size={7} />
            )}
            {column === 'lead' ? <span className={styles.leadTag}>Lead</span> : null}
            {task ? titleButton(task, task.name ?? task.goal, styles.goal) : <span className={styles.cardTitle}>{card.title}</span>}
          </span>
          <span className={styles.cardMeta}>
            {card.branch ? (
              <span className={styles.branch}>
                {card.isWorkspace ? <span className={styles.workspaceMark} title="Workspace session">⑃</span> : null}
                <BranchLabel branch={card.branch} />
              </span>
            ) : null}
            {task?.role ? <span>{task.role}</span> : null}
            {task?.model ? <span>{modelLabel(models[task.provider], task.model)}</span> : null}
            {task ? renderNumbers(task) : null}
            {column === 'lead' && leadOf?.model ? (
              <span>{modelLabel(leadOf.provider && models[leadOf.provider], leadOf.model)}</span>
            ) : null}
            {column === 'lead' ? <span>{LEAD_STATUS[card.bucket]}</span> : null}
            {ago(card.lastActivityTs, now) ? <span>{ago(card.lastActivityTs, now)}</span> : null}
            {dur(card, now) ? <span>{dur(card, now)}</span> : null}
            {quietMs >= QUIET_MS ? (
              <span className={styles.quiet} title="It says it is working, but has written nothing lately">
                quiet {Math.floor(quietMs / 60_000)}m
              </span>
            ) : null}
          </span>
        </div>
        {items.length > 0 ? (
          // The preview opens the terminal like the title does. Opened up, it is text to read and select.
          <div
            id={`activity-${id}`}
            className={`${styles.activity} ${open ? '' : styles.preview}`}
            onClick={open ? undefined : () => openCard(card.ptyId)}
          >
            {open ? (
              items.map((item, i) => (
                <span key={i} className={styles[item.kind]}>
                  {item.kind === 'tool' ? item.text : plainText(item.text)}
                </span>
              ))
            ) : (
              <>
                {/* Not a state: its last words stay here for as long as it says nothing new. */}
                {thought && card.bucket !== 'working' ? <span className={styles.tool}>Last message, {ago(thought.ts, now) === 'now' ? 'just now' : ago(thought.ts, now)}</span> : null}
                {thought ? <span className={`${styles[thought.kind]} ${styles.clamp}`}>{plainText(thought.text)}</span> : null}
                {last.kind === 'tool' ? <span className={`${styles.tool} ${styles.oneLine}`}>{last.text}</span> : null}
              </>
            )}
          </div>
        ) : null}
        <div className={styles.agentActions}>
          <Button variant="chip" onClick={() => openCard(card.ptyId)}>
            Open terminal
          </Button>
          {items.length > 0 ? (
            <Button
              variant="link"
              aria-expanded={open}
              aria-controls={`activity-${id}`}
              onClick={() =>
                setExpanded((cur) => {
                  const next = new Set(cur);
                  if (!next.delete(card.ptyId)) next.add(card.ptyId);
                  return next;
                })
              }
            >
              {open ? 'Show less' : 'Show more'}
            </Button>
          ) : null}
        </div>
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
    <div className={styles.shell}>
    <div className={styles.boards} ref={boardRef}>
      {taskModal}
      {planFor ? (
        <PlanModal project={planFor} plan={plans.find((p) => p.projectId === planFor.id)} running={runs.some((r) => r.projectId === planFor.id)} onClose={() => setPlanFor(null)} />
      ) : null}
      {deleting ? (
        <ConfirmModal
          title={suggested(deleting) ? 'Decline this task?' : 'Delete this task?'}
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
          onRefresh={() => setRefetch((n) => n + 1)}
          onClose={() => setAsk(null)}
        />
      ) : null}
      {finish ? (
        <WorkspaceFinishPrompt
          open
          branch={finish.plan.branch!}
          filesChanged={finish.filesChanged}
          busy={finish.busy}
          error={finish.error}
          note={
            tasks?.some((t) => t.base === finish.plan.branch && t.state === 'started')
              ? 'Some tasks are not merged into this branch yet. They would be left out.'
              : undefined
          }
          onFinish={(mode, force) => void doFinish(mode, force)}
          onClose={() => setFinish(null)}
        />
      ) : null}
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
            options={[{ value: '', label: 'All projects' }, ...filterOptions.map((p) => ({ value: p.id, label: p.name }))]}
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
      {boards.map((board) => (
        <section key={board.id} className={styles.project} aria-label={board.name}>
          <div className={styles.projectHead}>
            <h2 className={styles.projectName}>{board.name}</h2>
            {projects.some((p) => p.id === board.id) ? (
              <Button variant="link" title={`New task in ${board.name}`} onClick={() => setModal({ projectId: board.id })}>
                + Task
              </Button>
            ) : null}
            {projects.some((p) => p.id === board.id) ? renderPlan(board) : null}
            <Button variant="link" title="What earlier runs recorded in this project" onClick={() => setLessonsFor(board)}>
              Lessons
            </Button>
          </div>
          {runs.filter((r) => r.projectId === board.id).map(renderRun)}
          {layout === 'stages' ? renderStages(board.id, board.cards) : <>
          <div className={styles.lead}>{board.cards.filter((c) => c.column === 'lead').map(renderItem)}</div>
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
          </>}
        </section>
      ))}
    </div>
    {details}
    </div>
  );
}
