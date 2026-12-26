// What one agent of a run does: it is started, works, reports, is reviewed and merged, and may be
// given more to do. Called by run-engine.ts in the run's turn. Anything that uses a place among
// the working agents is returned as a job, and the engine starts it when there is room.

import { createHash } from 'node:crypto';
import { getPlan, mergeTask } from './plans';
import { frozenFor } from './file-scope';
import { StoreReadError } from './json-store';
import { conflictPrompt, defaultChanged, fixPrompt, forkPoint, MAX_ATTEMPTS, outsideFiles, outsideIn, readHead, reviewWork } from './review';
import { followMerge, isAncestor, isClean } from './run-head';
import { decisionsText, nameOf, recoveredPrompt, reminderPrompt, runBrief } from './run-prompts';
import { readReport, type AgentReport } from './run-report';
import type { RunModel, RunRole } from './run-spec';
import { setCommands } from './run-stages';
import { STAGES, type AgentState, type Run } from './runs';
import { tell, type WritePty } from './task-agents';
import * as store from './tasks';
import type { Task, TaskReview } from './tasks';
import type { NIStatus } from './needs-input';
import type { ProviderId } from './providers/types';

/** Changes a run once a job is done. */
export type Apply = (run: Run) => void | Promise<void>;
type Job = () => Promise<Apply>;

export interface Want {
  id: string;
  run: Run;
  job: Job;
  fails?: (run: Run, message: string) => void;
  always?: boolean; // its effect is already out there, so it is saved whatever happened to the run
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 1000);
/** The order the roles work in, which is also the order of their stages. */
export const ORDER: RunRole[] = ['harness', 'foundation', 'builder'];
export const newAgent = (): AgentState => ({ phase: 'todo', attempts: 0 });
const CLOSED = 'Its terminal is closed';

/**
 * Whether the user may accept the open findings of an agent, or why not. Undefined when that is not
 * the question: it still has reviews left, or nothing is open. `stale` = its work changed since.
 */
export function acceptance(run: Run, key: string, review: TaskReview | undefined, stale: boolean): { ok: boolean; why?: string } | undefined {
  const state = Object.hasOwn(run.agents, key) ? run.agents[key] : undefined;
  if (run.status !== 'blocked' || !state?.stuck || state.phase !== 'working' || state.attempts < MAX_ATTEMPTS) return undefined;
  if (review?.verdict !== 'defects') return undefined;
  const no = (why: string) => ({ ok: false, why });
  const unmet = review.checks.filter((c) => c.result !== 'met');
  if (unmet.length) return no(`Only findings can be accepted. The review did not confirm: ${unmet.map((c) => c.text).join('; ')}`);
  const outside = outsideIn(review);
  if (outside.length) return no(`It changed files of other agents, and that can't be accepted: ${outside.join(', ')}`);
  if (stale) return no('The work of this agent changed after that review. Use Try again, so that it is reviewed.');
  return { ok: true };
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export interface AgentStepDeps {
  write: WritePty;
  statusOf: (ptyId: string) => NIStatus | undefined;
  startTask: (taskId: string) => Promise<unknown>;
  ask: (dir: string, prompt: string, model: RunModel) => Promise<{ provider: ProviderId; text: string }>;
  hasJob: (id: string) => boolean;
  onMerged?: () => void;
  quietMs: number;
  graceMs: number;
  enterMs?: number;
}

const isMerged = (run: Run, commit: string) => isAncestor(run.dir, commit, run.head);
const startOf = (run: Run, state: AgentState) => state.base ?? run.startCommit;

/** What `commit` is compared with, and the files only their owner may change, unless the user allowed it. */
export async function scopeOf(run: Run, key: string, task: Task, commit: string) {
  // Commits the user kept may be this agent's own, and then they are part of what is reviewed.
  // Unless it started from them: what came after is other agents' reviewed work.
  const start = startOf(run, run.agents[key]);
  const othersOnly = run.heads.includes(run.head) || (!!run.kept && (await isAncestor(run.dir, run.kept, start)));
  const ref = othersOnly && !(await isMerged(run, commit)) ? run.head : start;
  const from = await forkPoint(task.dir!, ref, commit);
  return { from, commit, frozen: frozenFor(run, key), granted: run.agents[key].granted };
}

export function createAgentSteps(deps: AgentStepDeps) {
  const { ask, hasJob, quietMs, graceMs } = deps;
  const idleSince = new Map<string, number>(); // task id
  const closedSince = new Map<string, number>(); // task id
  const spoken = new Map<string, number>(); // task id -> when it was started or told something, until it is seen working

  const stuck = (key: string) => (run: Run, why: string) => {
    if (run.agents[key]) run.agents[key].stuck = why;
  };

  function isWorking(task: Task, ptyId: string | undefined): boolean {
    if (!ptyId) return false;
    const status = deps.statusOf(ptyId);
    if (status === 'working') {
      spoken.delete(task.id);
      idleSince.delete(task.id);
      return true;
    }
    if (status === undefined) return true; // its screen was not read yet, as just after a restart
    return status !== 'waiting' && Date.now() - (spoken.get(task.id) ?? 0) < quietMs;
  }

  const since = (map: Map<string, number>, id: string): number => {
    if (!map.has(id)) map.set(id, Date.now());
    return Date.now() - map.get(id)!;
  };

  const roleOf = (run: Run, key: string): RunRole => run.spec.agents.find((a) => a.key === key)?.role ?? 'builder';
  /** It has work to do in this stage. */
  const isOpen = (run: Run, key: string): boolean => {
    const { phase } = run.agents[key];
    if (ORDER.indexOf(roleOf(run, key)) > STAGES.indexOf(run.stage)) return false;
    // An agent the lead added waits for the user, so until it starts it holds nothing up.
    return phase !== 'merged' && (phase !== 'todo' || run.spec.agents.some((a) => a.key === key));
  };

  async function startAgent(run: Run, key: string, task: Task, ptyId: string | undefined): Promise<Apply> {
    if (ptyId) {
      // The server stopped between starting it and saving that. Whether it got its goal is unknown.
      const text = recoveredPrompt(store.taskPrompt(task, (await getPlan(run.projectId))?.contract, await runBrief(task)));
      await store.updateTask(task.id, { state: 'started', promptSent: true });
      return (now) => void Object.assign(now.agents[key], { phase: 'working', message: text, base: run.head });
    }
    spoken.set(task.id, Date.now());
    await deps.startTask(task.id);
    return (now) => {
      const state = now.agents[key];
      if (state.phase === 'todo') Object.assign(state, { phase: 'working', base: run.head });
      state.relaunch = undefined;
    };
  }

  async function sendMessage(key: string, task: Task, ptyId: string, text: string): Promise<Apply> {
    // Asked again at the last moment: typed at a question, the text would answer it.
    if (deps.statusOf(ptyId) !== 'idle') return () => {};
    await tell(deps.write, ptyId, text, deps.enterMs);
    spoken.set(task.id, Date.now());
    idleSince.delete(task.id);
    return (now) => {
      if (now.agents[key]?.message === text) Object.assign(now.agents[key], { message: undefined, waitsFor: undefined, reopened: undefined });
    };
  }

  const commandsProblem = (run: Run, key: string, report: AgentReport): string | null => {
    if (roleOf(run, key) !== 'harness' || report.status !== 'done') return null;
    if (!report.commands) return 'it has no commands for the checks';
    const unknown = report.commands.find((c) => !run.commands.some((x) => x.id === c.checkId));
    return unknown ? `there is no check with the id ${unknown.checkId}` : null;
  };

  /** What an idle agent left behind. Its report decides, never the fact that it went quiet. */
  async function readAgent(run: Run, key: string, task: Task): Promise<void> {
    const state = run.agents[key];
    const { commit, dirty } = await readHead(task.dir!);
    const { report, problem } = await readReport(task.dir!, commit);
    const print = report && sha(JSON.stringify(report));
    const wrong = !report
      ? problem!
      : print === state.handled
        ? 'it is still the report from before my last message'
        : dirty && report.status === 'done'
          ? 'there are uncommitted changes'
          : commandsProblem(run, key, report);
    if (wrong) {
      if (since(idleSince, task.id) < quietMs) return;
      if (state.reminded) state.stuck = `It stopped without a report that counts: ${wrong}`;
      else Object.assign(state, { reminded: true, message: reminderPrompt(wrong) });
      return;
    }
    Object.assign(state, { report, handled: print, reminded: undefined });
    if (report!.status === 'blocked') state.phase = 'blocked';
    else if (!(await isMerged(run, commit))) state.phase = 'review';
    else if (task.review?.commit === commit && task.review.verdict === 'pass') state.phase = 'merged';
    // Being in the branch proves nothing: the user may have kept commits that no review passed.
    else if (!run.heads.includes(commit) && !(await isAncestor(run.dir, commit, startOf(run, state)))) state.phase = 'review';
    else if (task.merged || !task.owns?.length) state.phase = 'merged'; // it says nothing needs to change, or it may change nothing
    else Object.assign(state, { stuck: 'It says it is done, but there are no commits' });
    if (state.phase === 'merged') await store.updateTask(task.id, { state: 'done', merged: true });
    if (report!.commands && report!.status === 'done' && roleOf(run, key) === 'harness') setCommands(run, report!.commands);
  }

  async function reviewAgent(run: Run, key: string, task: Task, contract: string): Promise<Apply> {
    const { commit, summary } = run.agents[key].report!;
    const review = await reviewWork(
      task,
      {
        ...(await scopeOf(run, key, task, commit)),
        attempt: run.agents[key].attempts + 1, contract: [contract, decisionsText(run)].join('\n\n'), answer: summary,
      },
      { ask: (t, prompt) => ask(t.dir!, prompt, run.spec.models.reviewer), changed: defaultChanged },
    );
    return async (now) => {
      const state = now.agents[key];
      if (state.phase !== 'review') return;
      await store.updateTask(task.id, { review, reviewNote: undefined });
      // Only unverified is not a failure: the checks run again on the combined work.
      if (review.verdict === 'pass') state.phase = 'merging';
      else backToWork(state, fixPrompt(review, now.branch) + '\n\nThen write .seshmux/report.json again with the new commit.');
    };
  }

  /** After a review or a conflict, up to MAX_ATTEMPTS times. */
  function backToWork(state: AgentState, text: string): void {
    state.phase = 'working';
    state.message = text;
    state.attempts += 1;
    if (state.attempts >= MAX_ATTEMPTS) state.stuck = `Its work still has problems after ${MAX_ATTEMPTS} reviews`;
  }

  async function mergeAgent(run: Run, key: string, task: Task): Promise<void> {
    if (hasJob(`${run.id}:checks`)) return; // a merge would change the files under them
    const state = run.agents[key];
    const commit = task.review!.commit;
    if (!(await isClean(run))) return; // the next step asks about it
    // Already in the branch: the server stopped after the merge and before saving it.
    if (await isMerged(run, commit)) await store.updateTask(task.id, { state: 'done', merged: true, reviewNote: undefined });
    else {
      const conflicts = await mergeTask(task.id, commit);
      if (conflicts.length) {
        // All its work so far passed. Now it merges the branch, and what is in there is not its own.
        state.base = run.head;
        backToWork(state, conflictPrompt(run.branch, conflicts) + '\n\nThen write .seshmux/report.json again with the new commit.');
        return;
      }
      await followMerge(run, commit);
    }
    Object.assign(state, { phase: 'merged', attempts: 0, retried: undefined });
    deps.onMerged?.();
  }

  /** Moves one agent on. Returns a job when that needs a place. */
  async function stepAgent(run: Run, key: string, task: Task, tasks: Task[], ptys: Map<string, string>, contract: string): Promise<Want | null> {
    const state = run.agents[key];
    const want = (job: Job, always = false): Want => ({ id: `agent:${task.id}`, run, job, fails: stuck(key), always });
    const ptyId = task.dir ? ptys.get(task.dir) : undefined;
    if (state.stuck || hasJob(`agent:${task.id}`)) return null;
    switch (state.phase) {
      case 'todo':
        if (task.state === 'started') {
          Object.assign(state, { phase: 'working', base: run.head });
          return null;
        }
        if (!run.spec.agents.some((a) => a.key === key)) return null; // the user starts it
        return store.unmet(task, tasks).length ? null : want(() => startAgent(run, key, task, ptyId), true);
      case 'review':
        return want(() => reviewAgent(run, key, task, contract));
      case 'merging':
        await mergeAgent(run, key, task);
        return null;
      case 'working': {
        // Its work is needed again. Saved here and not with the decision, so a restart can't lose it.
        if (task.state === 'done') await store.updateTask(task.id, { state: 'started' });
        if (!ptyId) {
          if (state.relaunch) return want(() => startAgent(run, key, task, undefined), true);
          if (since(closedSince, task.id) < graceMs) return null;
          // Closed after its work was done, as by a reboot, and now there is more for it. A reminder
          // is not more: that one closed while it worked, and the user may have meant it.
          if (state.message && !state.reminded && !state.reopened) Object.assign(state, { relaunch: true, reopened: true });
          else state.stuck = CLOSED;
          return null;
        }
        closedSince.delete(task.id);
        state.relaunch = undefined; // it came back by itself, as after a restart
        const status = deps.statusOf(ptyId);
        if (status !== 'idle') idleSince.delete(task.id);
        // Without its goal yet, the user must press Send goal: it may be asking them something.
        if (status !== 'idle' || isWorking(task, ptyId) || !task.promptSent) return null;
        if (state.waitsFor && run.agents[state.waitsFor.agent] && run.agents[state.waitsFor.agent].phase !== 'merged') return null;
        if (state.message) return want(() => sendMessage(key, task, ptyId, state.message!), true);
        since(idleSince, task.id);
        await readAgent(run, key, task);
        return null;
      }
      default:
        return null;
    }
  }

  async function stepAgents(run: Run, tasks: Task[], ptys: Map<string, string>, contract: string): Promise<Want[]> {
    for (const t of tasks) {
      // An agent the lead added and the user started.
      if (t.runId === run.id && t.state === 'started' && !Object.values(run.taskIds).includes(t.id)) {
        run.taskIds[t.id] = t.id;
        run.agents[t.id] = { ...newAgent(), phase: 'working', base: run.head };
      }
    }
    // One role at a time: while the foundation is being changed, nobody builds on it.
    const open = Object.keys(run.agents).filter((k) => isOpen(run, k));
    const front = Math.min(...open.map((k) => ORDER.indexOf(roleOf(run, k))));
    // Except the owner of files that another agent waits for, or both would wait for ever.
    const awaited = new Set(open.map((k) => run.agents[k].waitsFor?.agent));
    const wants: Want[] = [];
    for (const key of open) {
      if (ORDER.indexOf(roleOf(run, key)) > front && !awaited.has(key)) continue;
      const task = tasks.find((t) => t.id === run.taskIds[key]);
      try {
        if (!task) throw new Error('Its task was deleted');
        const want = await stepAgent(run, key, task, tasks, ptys, contract);
        if (want) wants.push(want);
      } catch (e) {
        if (e instanceof StoreReadError) throw e; // says nothing about the agent
        run.agents[key].stuck = errorText(e);
      }
    }
    return wants;
  }

  /**
   * The user takes the findings of an agent that is out of reviews as they are. `commit` is the one
   * whose review they read: exactly that is merged, and it must still be all of the agent's work.
   */
  async function acceptReview(run: Run, key: string, commit: string, reason: string): Promise<void> {
    const task = (await store.listTasks()).find((t) => Object.hasOwn(run.taskIds, key) && t.id === run.taskIds[key]);
    const review = task?.review;
    const now = task?.dir && (await readHead(task.dir));
    const may = now && acceptance(run, key, review, now.dirty || now.commit !== review?.commit);
    if (!may || !task || !review) throw new Error('This agent has no findings to accept now. Look at the run again.');
    if (review.commit !== commit) throw new Error('There is a newer review of this agent. Read that one first.');
    if (!may.ok) throw new Error(may.why);
    const state = run.agents[key];
    // Asked again here: git decides this, not what the review says.
    const outside = await outsideFiles(task, await scopeOf(run, key, task, commit));
    if (outside.length) throw new Error(`It changed files of other agents, and that can't be accepted: ${outside.slice(0, 20).join(', ')}`);

    const at = Date.now();
    const accepted = [...(review.accepted ?? []), ...review.defects.map((text) => ({ text, reason, at }))];
    await store.updateTask(task.id, { review: { ...review, verdict: 'pass', defects: [], accepted } });
    run.decisions.push({ from: run.stage, question: `Accepted in the review of ${nameOf(run, key)}: ${review.defects.join('; ')}`, answer: 'Left as it is.', why: reason, by: 'user', at });
    Object.assign(state, { phase: 'merging', stuck: undefined, message: undefined, reminded: undefined, attempts: 0 });
  }

  /** The user wants to try again what its agents were stuck on. */
  function retry(run: Run): void {
    for (const [key, a] of Object.entries(run.agents)) {
      if (!a.stuck) continue;
      const id = run.taskIds[key];
      Object.assign(a, { stuck: undefined, attempts: 0, reminded: undefined, relaunch: a.stuck === CLOSED || undefined });
      closedSince.delete(id);
      idleSince.delete(id);
      run.tasksMade = false; // a deleted task is made again
    }
  }

  return { stepAgents, isWorking, isOpen, retry, acceptReview };
}
