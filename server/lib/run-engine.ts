// Carries out an approved plan in stages:
//   harness -> foundation -> build -> integrate -> review -> ready
// The only writer of run state. The gates are here, in run-agents.ts and in run-stages.ts, so no agent can talk
// its way past one.
//
// A tick reads each run, moves it at most one step, and saves it. Ticks and the user's actions
// take turns, so they never overwrite each other. Anything slow (starting an agent, a review, the check
// commands) is a job outside that turn. A job's result is applied to the run as it is by then,
// or dropped when the run was paused or its plan changed meanwhile. Jobs live in memory only:
// after a restart the saved state asks for the same job again, so each one must be safe to repeat.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { pickNext } from './agent-slots';
import { logStoreError, StoreReadError } from './json-store';
import type { NIStatus } from './needs-input';
import { getPlan, mergeTask, type Plan } from './plans';
import type { ProviderId } from './providers/types';
import { defaultAsk } from './review';
import { createAgentSteps, errorText, newAgent, ORDER, type Apply, type Want } from './run-agents';
import { ApprovalChanged, commandsHash, contentsOf, endChecks, runChecks, uncommitted } from './run-checks';
import { askAboutFiles, blockedAnswer, chooseFiles, offerFiles } from './run-files';
import { checkGit, checkHead, isAncestor, isClean, mergedSince } from './run-head';
import { emptyRecord, lessonsOf, noteRecord } from './run-lessons';
import { addLessons, knownFindings, leadPrompt, suggested, nameOf, writeDecisions } from './run-prompts';
import { notChecked } from './script-coverage';
import { specProblem, type RunModel, type RunSpec } from './run-spec';
import * as stages from './run-stages';
import { writeScopes } from './file-scope';
import { activeRun, isSendBack, listRuns, saveRun, STAGES, type Run, type StageDecision } from './runs';
import { agentPtys, clean, tell, typeCommand, type ListLivePtys, type WritePty } from './task-agents';
import * as store from './tasks';
import type { Task } from './tasks';
import { git } from './workspaces';

export interface RunEngineDeps {
  resolveRepo: (projectId: string) => Promise<string | null>;
  listLivePtys: ListLivePtys;
  write: WritePty;
  statusOf: (ptyId: string) => NIStatus | undefined;
  startTask: (taskId: string) => Promise<unknown>;
  leadPty: (projectId: string) => Promise<{ ptyId: string; token: string } | null>;
  // How long the lead's conversation is, and what makes it smaller. Without it the lead is just asked.
  leadContext?: (projectId: string) => Promise<{ tokens: number; command: string } | null>;
  agentLimit: () => Promise<number>;
  onChanged: () => void;
  onMerged?: () => void;
  whyNot?: () => string | null; // why this server may not act now (sole-server.ts)
  // Injectable for tests.
  ask?: (dir: string, prompt: string, model: RunModel) => Promise<{ provider: ProviderId; text: string }>;
  quietMs?: number; // how long an agent must be idle before it counts as stopped
  graceMs?: number; // how long a closed terminal may take to come back, as after a restart
  enterMs?: number; // between a message and its Enter, for a real terminal
  checkTimeoutMs?: number;
}

/** A longer conversation is summarised before the lead is asked: every further request with it costs more. */
export const LEAD_COMPACT_AT = 100_000;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const planKeyOf = (plan: Plan) => sha(JSON.stringify([plan.contract, plan.branch, plan.spec]));
/** Agents go on with their work in these, whatever the run itself waits for. */
const AGENTS_GO_ON = new Set<Run['status']>(['running', 'lead', 'user', 'blocked', 'approve-commands', 'ready']);

export function createRunEngine(deps: RunEngineDeps) {
  const quietMs = deps.quietMs ?? 15_000;
  const graceMs = deps.graceMs ?? 60_000;
  const ask =
    deps.ask ?? ((dir: string, prompt: string, model: RunModel) => defaultAsk({ dir, provider: model.provider } as Task, prompt, model));

  const jobs = new Map<string, { run: string; projectId: string; slot: boolean; task?: string; done: Promise<void> }>();
  const firstWanted = new Map<string, number>(); // job id -> since when it waits for a place

  const agents = createAgentSteps({ ...deps, ask, quietMs, graceMs, hasJob: (id) => jobs.has(id) });

  let turn: Promise<unknown> = Promise.resolve();
  function inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const result = turn.then(fn);
    turn = result.catch(() => {});
    return result;
  }

  /** In the same save as the status: what the user is asked to approve, as it is right now. */
  async function offer(run: Run): Promise<void> {
    run.commandsOffered = undefined;
    if (run.status !== 'approve-commands') return;
    try {
      run.commandsOffered = await approvalHash(run);
    } catch (e) {
      block(run, errorText(e));
    }
  }

  /** Once when it becomes ready or is stopped. Before that is saved, so that a restart can't lose it. */
  async function writeLessons(run: Run, was: Run['status'] | undefined): Promise<void> {
    // Stopped after ready: nothing was done since its section.
    if (was === run.status || (run.status !== 'ready' && run.status !== 'stopped') || (was === 'ready' && run.status === 'stopped')) return;
    try {
      const repo = await deps.resolveRepo(run.projectId);
      if (!repo) return;
      const section = lessonsOf(run, await store.listTasks(), { notChecked: await notChecked(run.dir, run.commands), now: Date.now() });
      await addLessons(repo, run, section);
    } catch (e) {
      if (e instanceof StoreReadError) throw e; // then the run is not saved either, and both happen later
      console.error('[seshmux] could not write the lessons of a run:', e);
    }
  }

  async function save(run: Run, before?: string): Promise<void> {
    const tasks = await store.listTasks(); // before anything is saved, so that a failing read leaves all as it was
    await offer(run);
    if (run.status === 'user') await offerFiles(run, tasks).catch((e) => console.error('[seshmux] could not look for files of other agents:', e));
    if (run.status !== 'lead') run.leadSilent = undefined;
    // Kept, because a later change of the commands takes the approval away again.
    if (run.commandsApproved) for (const d of run.decisions) if (isSendBack(d)) d.settled = true;
    noteRecord(run, tasks);
    if (JSON.stringify(run) === before) return;
    await writeLessons(run, before ? (JSON.parse(before) as Run).status : undefined);
    await saveRun(run);
    await writeScopes(run, tasks).catch((e) => console.error('[seshmux] could not update the file scopes:', e));
    deps.onChanged();
  }

  /** The plan, only while the user's approval covers exactly what is there now. */
  async function approvedPlan(run: Run): Promise<(Plan & { spec: RunSpec; dir: string; branch: string }) | null> {
    const plan = await getPlan(run.projectId);
    if (!plan?.approved || !plan.spec || !plan.dir || plan.branch !== run.branch) return null;
    return plan as Plan & { spec: RunSpec; dir: string; branch: string };
  }

  // ---- jobs

  function launch(want: Want, slot: boolean, task?: string): void {
    const { id, run, job, fails, always } = want;
    const apply = async (change: Apply) =>
      inTurn(async () => {
        try {
          if (deps.whyNot?.()) return; // another server has the runs now, and does this again
          const now = (await listRuns()).find((r) => r.id === run.id);
          if (!now) return;
          const before = JSON.stringify(now);
          const plan = await approvedPlan(now);
          const current = AGENTS_GO_ON.has(now.status) && plan && planKeyOf(plan) === run.planKey;
          if (!always && !current) return;
          await change(now);
          await save(now, before);
        } finally {
          jobs.delete(id); // in the same turn as the save, or the next tick would ask for it again
        }
      });
    let unread = false;
    const done = (async () => {
      let change: Apply;
      try {
        change = await job();
      } catch (e) {
        if (e instanceof StoreReadError) throw e; // no result: a later tick asks for the job again
        change = (now) => (fails ?? block)(now, errorText(e));
      }
      await apply(change);
    })().catch((e) => {
      jobs.delete(id);
      unread = e instanceof StoreReadError;
      logStoreError('[seshmux] a run could not save a step:', e);
    });
    jobs.set(id, { run: run.id, projectId: run.projectId, slot, task, done });
    void done.then(() => (unread ? undefined : tick())); // unread: not at once, but with the next tick
  }

  function block(run: Run, note: string): void {
    run.status = 'blocked';
    run.note = note;
  }

  /** Starts what fits: the machine's limit for everyone, and each run's own. */
  async function dispatch(wants: Want[], tasks: Task[], ptys: Map<string, string>): Promise<void> {
    for (const id of firstWanted.keys()) if (!wants.some((w) => w.id === id)) firstWanted.delete(id);
    if (!wants.length) return;
    const limit = await deps.agentLimit();
    const busy: { projectId: string; run?: string }[] = [...jobs.values()]
      .filter((j) => j.slot)
      .map((j) => ({ projectId: j.projectId, run: j.run }));
    const starting = new Set([...jobs.values()].map((j) => j.task));
    for (const t of tasks) {
      if (t.dir && !starting.has(t.id) && agents.isWorking(t, ptys.get(t.dir))) busy.push({ projectId: t.projectId, run: t.runId });
    }
    for (let left = wants; left.length; ) {
      left = left.filter((w) => busy.filter((b) => b.run === w.run.id).length < w.run.spec.atOnce);
      const [next] = pickNext(
        left.map((w) => {
          if (!firstWanted.has(w.id)) firstWanted.set(w.id, Date.now());
          return { projectId: w.run.projectId, taskId: w.id, since: firstWanted.get(w.id)! };
        }),
        busy,
        limit,
      );
      const want = left.find((w) => w.id === next);
      if (!want) return;
      left = left.filter((w) => w !== want);
      busy.push({ projectId: want.run.projectId, run: want.run.id });
      firstWanted.delete(want.id);
      launch(want, true, want.id.startsWith('agent:') ? want.id.slice(6) : undefined);
    }
  }

  // ---- the plan

  async function makeTasks(run: Run): Promise<void> {
    const tasks = await store.listTasks();
    for (const a of run.spec.agents) {
      const id = run.taskIds[a.key];
      const saved = tasks.find((t) => t.id === id);
      const { provider, model } = run.spec.models[a.role]!;
      const fields = {
        goal: a.goal,
        checks: a.checks.map((text) => ({ text, done: false })),
        provider,
        model,
        name: a.name,
        role: a.role,
        owns: a.owns,
        after: a.after.map((k) => run.taskIds[k]),
      };
      if (!saved) {
        await store.addTask({ id, projectId: run.projectId, runId: run.id, fromLead: true, ...fields });
        run.agents[a.key] = newAgent();
      } else if (saved.state === 'todo') await store.updateTask(id, fields);
    }
    run.tasksMade = true;
  }

  /** After Stop, the same plan again: what an agent of that run got merged is not done a second time. */
  async function takeOver(run: Run): Promise<void> {
    const old = (await listRuns()).find((r) => r.projectId === run.projectId && r.dir === run.dir);
    if (!old) return;
    const tasks = await store.listTasks();
    for (const [key, id] of Object.entries(old.taskIds)) {
      const task = tasks.find((t) => t.id === id);
      const [was, now] = [old, run].map((r) => r.spec.agents.find((a) => a.key === key));
      const same = was && now && JSON.stringify([was.role, was.goal, was.checks, was.owns]) === JSON.stringify([now.role, now.goal, now.checks, now.owns]);
      const commit = task?.review?.commit;
      if (task?.merged && same && old.agents[key]?.phase === 'merged' && (!commit || (await isAncestor(run.dir, commit, run.head)))) {
        run.taskIds[key] = id;
        run.agents[key] = old.agents[key];
        await store.updateTask(id, { runId: run.id });
      } else if (task?.state === 'todo' && !task.dir && was) await store.removeTask(id); // never started: the new run makes its own
    }
  }

  /** Makes the run follow the plan as it is approved now. Every check has to pass again. */
  async function followPlan(run: Run, plan: Plan & { spec: RunSpec }): Promise<void> {
    const { spec } = plan;
    const tasks = await store.listTasks();
    for (const key of Object.keys(run.taskIds)) {
      const planned = run.spec.agents.some((a) => a.key === key);
      const todo = run.agents[key]?.phase === 'todo' && tasks.find((t) => t.id === run.taskIds[key])?.state !== 'started';
      if (!planned || !todo || spec.agents.some((a) => a.key === key)) continue;
      await store.removeTask(run.taskIds[key]);
      delete run.taskIds[key];
      delete run.agents[key];
    }
    for (const a of spec.agents) {
      run.taskIds[a.key] ??= randomUUID();
      run.agents[a.key] ??= newAgent();
    }
    const old = run.commands;
    run.spec = spec;
    const harness = spec.agents.some((a) => a.role === 'harness');
    // A harness's own commands stay. Their approval covers names and setup too, so a change asks again.
    run.commands = spec.checks.map((c) => {
      const was = harness && old.find((x) => x.id === c.id && x.command);
      return was ? { ...c, command: was.command, expect: was.expect } : c;
    });
    if (!harness) run.commandsApproved = await commandsHash(run.dir, spec, run.commands, []);
    stages.freshRounds(run); // what they were used for has changed
    Object.assign(run, { results: [], accepted: [], reviewedBy: {}, reviewed: undefined, tasksMade: false, decided: undefined });
    run.defects = run.defects.filter((d) => d.accepted);
    const first = Math.min(
      STAGES.indexOf('integrate'),
      ...spec.agents.filter((a) => run.agents[a.key].phase === 'todo').map((a) => ORDER.indexOf(a.role)),
    );
    if (STAGES.indexOf(run.stage) > first) run.stage = STAGES[first];
    if (run.status !== 'user' && run.status !== 'approve-commands') run.status = 'running';
    run.asking = [];
    run.note = undefined;
    run.planKey = planKeyOf(plan);
  }

  // ---- one step of one run

  async function stepRun(run: Run, tasks: Task[], ptys: Map<string, string>): Promise<Want[]> {
    if (!existsSync(run.dir)) {
      run.status = 'stopped';
      run.note = `The shared branch ${run.branch} was finished`;
      return [];
    }
    const plan = await approvedPlan(run);
    if (!plan || run.status === 'paused') return [];
    if (run.planKey !== planKeyOf(plan)) {
      // One that is being opened got its goal from the plan as it was, so first see that it started.
      if (Object.entries(run.agents).some(([key, a]) => a.phase === 'todo' && jobs.has(`agent:${run.taskIds[key]}`))) return [];
      await followPlan(run, plan);
      return [];
    }
    if (!run.tasksMade) {
      await makeTasks(run);
      return [];
    }
    if (!AGENTS_GO_ON.has(run.status)) return [];

    if (!(await checkHead(run, tasks, jobs.has(`${run.id}:checks`)))) return [];

    const wants = await agents.stepAgents(run, tasks, ptys, plan.contract);
    if ((run.status === 'running' || run.status === 'blocked') && (await askAboutFiles(run, tasks))) {
      Object.assign(run, { status: 'user', note: undefined });
      return wants;
    }
    const states = Object.entries(run.agents);
    const working = states.some(([key]) => agents.isOpen(run, key)) || [...jobs.values()].some((j) => j.run === run.id);
    if (run.status === 'ready') {
      if (working) Object.assign(run, { status: 'running', stage: 'build' });
      else if (!stages.isProven(run, await stages.headOf(run))) Object.assign(run, { status: 'running', stage: 'integrate' });
      else stages.askLost(run, tasks);
      return wants;
    }
    if (run.status === 'lead') await tellLead(run);
    if (run.status !== 'running') return wants;

    if (run.questions.length) {
      run.status = 'user';
      return wants;
    }
    if (run.decided) {
      stages.carryOut(run, run.asking.filter((k) => run.agents[k]?.phase === 'blocked'), blockedAnswer);
      return wants;
    }
    const stopped = states.filter(([, a]) => a.stuck);
    if (stopped.length) {
      block(run, stopped.map(([key, a]) => `${nameOf(run, key)}: ${a.stuck}`).join('\n'));
      return wants;
    }
    const blocked = states.filter(([, a]) => a.phase === 'blocked');
    for (const [key, a] of blocked.filter(([, x]) => x.retried)) {
      const text = a.report!.questions.join('\n') || a.report!.summary;
      run.questions.push({ id: randomUUID(), text: `${nameOf(run, key)} is still blocked: ${text}`, options: [], recommendation: '', agent: key });
    }
    if (blocked.length) {
      if (run.questions.length) run.status = 'user';
      else stages.askLead(run, blocked.map(([key]) => key));
      return wants;
    }
    if (working) return wants;

    await stages.step(run, {
      headless: (id, job) =>
        wants.push({
          id: `${run.id}:${id}`,
          run,
          job: async () => {
            const change = await job(async (prompt) => (await ask(run.dir, prompt, run.spec.models.reviewer)).text);
            return (await isClean(run)) ? change : () => {}; // it read something else than the commit
          },
        }),
      checks: () => {
        // They read the files in this folder, so nobody may be changing those meanwhile.
        const ptyId = ptys.get(run.dir);
        if (ptyId && deps.statusOf(ptyId) !== 'idle') {
          run.note = CHECKS_WAIT;
          return;
        }
        if (run.note === CHECKS_WAIT) run.note = undefined;
        launch({ id: `${run.id}:checks`, run, job: () => checksJob(run), fails: block }, false);
      },
    }, plan.contract);
    return wants;
  }

  const harnessOwns = (run: Run) => run.spec.agents.filter((a) => a.role === 'harness').flatMap((a) => a.owns);
  const approvalHash = (run: Run) => commandsHash(run.dir, run.spec, run.commands, harnessOwns(run));

  async function checksJob(run: Run): Promise<Apply> {
    if (!(await isClean(run))) return () => {}; // the next tick asks about it
    try {
      const { results, setupError } = await runChecks(run.dir, {
        setup: run.spec.setup,
        commands: run.commands.filter((c) => c.command),
        approved: run.commandsApproved ?? '',
        // Asked before each command: after Stop none may start any more.
        hash: async () => ((await listRuns()).some((r) => r.id === run.id && r.status !== 'stopped') ? approvalHash(run) : ''),
        timeoutMs: deps.checkTimeoutMs,
      });
      if (setupError !== undefined) return (now) => block(now, `The setup command failed: ${setupError.slice(-1000)}`);
      const ids = new Set(results.map((r) => r.checkId));
      const left = await uncommitted(run.dir, 'all');
      const leftovers = left.length > LEFT_MAX ? {} : await contentsOf(run.dir, left); // too many to look at again and again: then the user is asked
      return (now) => void Object.assign(now, { leftovers, results: [...now.results.filter((r) => !ids.has(r.checkId)), ...results] });
    } catch (e) {
      if (!(e instanceof ApprovalChanged)) throw e;
      return (now) => void Object.assign(now, { status: 'approve-commands', commandsApproved: undefined, note: errorText(e) });
    }
  }

  const LEFT_MAX = 200;
  const CHECKS_WAIT = 'The checks wait for the agent that is working in the folder of the shared branch.';
  const LEAD_GONE = 'The lead agent is closed. Reopen it, so that it can decide how the run goes on.';
  const LEAD_SILENT = 'The lead agent was asked twice and has not decided. Open its terminal.';

  const LEAD_OLD = 'The lead agent was opened before seshmux was updated, so it lacks what it needs to decide. Close the lead and reopen it, and then choose Try again.';
  const LEAD_COMPACTING = 'The lead agent is making its conversation smaller before it decides.';

  const leadIdleSince = new Map<string, number>(); // by its token
  const leadIdle = (token: string): number => {
    if (!leadIdleSince.has(token)) leadIdleSince.set(token, Date.now());
    return leadIdleSince.get(token)!;
  };

  /** Before a question, once: has a lead with a long conversation summarise it. True while that goes on. */
  async function compacting(run: Run, lead: { ptyId: string; token: string }): Promise<boolean> {
    const told = run.leadTold!;
    const size = await deps.leadContext?.(run.projectId).catch(() => null);
    if (told.compactedFrom) {
      // "idle" can be from before the command showed on screen. So it is done when the conversation
      // got smaller, or when the lead was idle as long as for a question it does not answer.
      return !(size && size.tokens < told.compactedFrom) && Date.now() - leadIdle(lead.token) < 8 * quietMs;
    }
    if (!size || size.tokens <= LEAD_COMPACT_AT) return false;
    told.compactedFrom = size.tokens;
    run.note = LEAD_COMPACTING;
    await saveRun(run); // before typing, so that a restart can't do it again
    await typeCommand(deps.write, lead.ptyId, size.command, deps.enterMs);
    leadIdleSince.delete(lead.token);
    return true;
  }

  async function tellLead(run: Run): Promise<void> {
    const lead = await deps.leadPty(run.projectId);
    if (!lead) {
      run.note = LEAD_GONE;
      run.leadSilent = undefined;
      return;
    }
    if (run.note === LEAD_GONE) run.note = undefined;
    if (run.leadTold?.token !== lead.token) {
      run.leadTold = { token: lead.token, times: 0 }; // another lead knows nothing yet
      run.leadSilent = undefined;
      if (run.note === LEAD_SILENT) run.note = undefined;
    }
    if (deps.statusOf(lead.ptyId) !== 'idle') {
      leadIdleSince.delete(lead.token);
      return;
    }
    const { times } = run.leadTold;
    if (times && Date.now() - leadIdle(lead.token) < 8 * quietMs) return;
    if (times >= 2) {
      run.note = LEAD_SILENT;
      run.leadSilent = true;
      return;
    }
    if (!times && (await compacting(run, lead))) return;
    if (run.note === LEAD_COMPACTING) run.note = undefined;
    const tasks = await store.listTasks();
    // Answers saved before they had a time are in the decisions too.
    const when = (a: { answer: string; at?: number }) => a.at ?? [...run.decisions].reverse().find((d) => d.answer === a.answer)?.at ?? Date.now();
    const text = leadPrompt(run, stages.findings(run), knownFindings(run, tasks), {
      since: await Promise.all((run.answered ?? []).map((a) => mergedSince(run, when(a)))),
      merged: await mergedSince(run, run.startedAt),
      waiting: suggested(run, tasks),
    });
    run.leadTold.times += 1;
    await saveRun(run); // before typing, so that a restart can't ask it again and again
    await tell(deps.write, lead.ptyId, text, deps.enterMs);
    leadIdleSince.delete(lead.token);
  }

  // ---- ticks

  let ticking: Promise<void> | null = null;
  let next: Promise<void> | null = null;

  async function pass(): Promise<void> {
    const runs = (await listRuns()).filter((r) => r.status !== 'stopped');
    if (!runs.length) return;
    const ptys = await agentPtys(deps.listLivePtys);
    const wants: Want[] = [];
    for (const run of runs) {
      const before = JSON.stringify(run);
      const used = run.autoUsed;
      try {
        wants.push(...(await stepRun(run, await store.listTasks(), ptys)));
      } catch (e) {
        if (e instanceof StoreReadError) throw e; // nothing of this step is saved
        console.error('[seshmux] a run stopped at an error:', e);
        if (run.status !== 'paused') block(run, errorText(e));
      }
      await save(run, before);
      if (run.autoUsed !== used) await copyDecisions(run.projectId);
    }
    await dispatch(wants, await store.listTasks(), ptys);
  }

  /**
   * Never throws. One at a time: a call during a tick waits for the one after it. Not for all that
   * follow, or it would never end when ticks come faster than one takes.
   */
  function tick(): Promise<void> {
    if (deps.whyNot?.()) return Promise.resolve();
    if (ticking) {
      return (next ??= ticking.then(() => {
        next = null;
        return tick();
      }));
    }
    ticking = inTurn(pass)
      .catch((e) => logStoreError('[seshmux] runs could not be checked:', e))
      .finally(() => (ticking = null));
    return ticking;
  }

  // ---- the user and the lead

  function mustAct(): void {
    const why = deps.whyNot?.();
    if (why) throw new Error(why);
  }

  /** Changes the run `id` in its turn. Throws a message for the user, and then nothing is saved. */
  async function change(id: string, allowed: Run['status'][] | null, fn: (run: Run) => void | Promise<void>): Promise<void> {
    await inTurn(async () => {
      mustAct();
      const run = (await listRuns()).find((r) => r.id === id);
      if (!run || run.status === 'stopped') throw new Error('This run has ended');
      if (allowed && !allowed.includes(run.status)) throw new Error('The run does not wait for that now. Look at it again.');
      const before = JSON.stringify(run);
      await fn(run);
      await save(run, before);
    });
    void tick();
  }

  async function copyDecisions(projectId: string): Promise<void> {
    try {
      const [repo, run] = await Promise.all([deps.resolveRepo(projectId), activeRun(projectId)]);
      if (!repo || !run) return;
      await writeDecisions(repo, run);
    } catch (e) {
      console.error('[seshmux] could not write the decisions file:', e);
    }
  }

  const required = (text: string, what: string): string => {
    const out = clean(text);
    if (!out) throw new Error(`${what} is missing`);
    return out.slice(0, 4000);
  };

  return {
    tick,
    /** Resolves once no job is left and the last tick is done. For tests. */
    async settled(): Promise<void> {
      while (jobs.size || ticking) await Promise.all([ticking, ...[...jobs.values()].map((j) => j.done)]);
    },

    /** Starts the project's approved plan, or lets its run go on with the plan as it is now. */
    async startRun(projectId: string): Promise<Run> {
      const id = await inTurn(async () => {
        mustAct();
        const plan = await getPlan(projectId);
        if (!plan?.approved) throw new Error('Approve the plan first');
        const { spec, dir, branch } = plan;
        if (!spec || !dir || !branch) throw new Error('This plan has no agents to run');
        const problem = specProblem(spec, branch);
        if (problem) throw new Error(problem);
        const active = await activeRun(projectId);
        if (active && active.dir === dir) return active.id; // the tick sees that its plan changed
        // The new run takes its place, so this is the last chance to write what it recorded.
        if (active) await writeLessons({ ...active, status: 'stopped' }, active.status);
        await checkGit(dir);
        const startCommit = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        const run: Run = {
          id: randomUUID(), projectId, spec, planKey: '', branch, dir, startCommit, head: startCommit, heads: [startCommit],
          stage: STAGES[Math.min(...spec.agents.map((a) => ORDER.indexOf(a.role)))], status: 'running', round: 0, reviewRounds: 0, extraRounds: 0,
          taskIds: {}, tasksMade: false, agents: {}, commands: [], results: [], accepted: [], defects: [], seen: [],
          reviewedBy: {}, decisions: [], questions: [], asking: [], instructions: '', startedAt: Date.now(),
        };
        await takeOver(run);
        await followPlan(run, { ...plan, spec });
        await makeTasks(run);
        await save(run);
        return run.id;
      });
      await tick();
      return (await listRuns()).find((r) => r.id === id)!;
    },

    /** `hash` is the run's commandsOffered as the user read it, so nothing newer gets approved by it. */
    async approveCommands(id: string, hash: string): Promise<void> {
      let same = false;
      let projectId = '';
      await change(id, ['approve-commands'], async (run) => {
        projectId = run.projectId;
        same = !!hash && hash === run.commandsOffered && hash === (await approvalHash(run));
        if (!same) return; // saving offers what is there now
        run.commandsApproved = hash;
        run.status = 'running';
        run.note = undefined;
      });
      if (!same) throw new Error('The commands or their files changed while you were reading. Look at them again.');
      await copyDecisions(projectId);
    },

    async sendBackCommands(id: string, reason: string): Promise<void> {
      let projectId = '';
      await change(id, ['approve-commands'], (run) => {
        projectId = run.projectId;
        stages.sendBackCommands(run, required(reason, 'The reason'));
      });
      await copyDecisions(projectId);
    },

    async answer(id: string, questionId: string, text: string): Promise<void> {
      let projectId = '';
      await change(id, ['user'], async (run) => {
        const question = run.questions.find((q) => q.id === questionId);
        if (!question) throw new Error('That question was already answered');
        const answer = required(text, 'The answer');
        projectId = run.projectId;
        run.questions = run.questions.filter((q) => q !== question);
        run.decisions.push({ from: run.stage, question: question.text, answer, why: '', by: 'user', at: Date.now(), followed: true, ...(question.check && { commit: question.check.commit }) });
        if (!(await chooseFiles(run, question, answer, await store.listTasks()))) await stages.useAnswer(run, question, answer, blockedAnswer);
        if (run.status === 'user' && !run.questions.length) run.status = 'running';
      });
      await copyDecisions(projectId);
    },

    /** A ready run goes back to the lead, which makes this a fix for the agent that owns the files. */
    async askChange(id: string, text: string): Promise<void> {
      let projectId = '';
      await change(id, ['ready'], (run) => {
        projectId = run.projectId;
        const [question, answer] = ['What else should change, now that the run is ready?', required(text, 'The change')];
        run.decisions.push({ from: 'ready', question, answer, why: '', by: 'user', at: Date.now(), followed: true });
        stages.wish(run, question, answer);
      });
      await copyDecisions(projectId);
    },

    /** One failed check or finding. The run goes on once none is open. */
    async acceptFailure(id: string, reason: string, target: stages.AcceptTarget): Promise<void> {
      let projectId = '';
      await change(id, ['exhausted'], async (run) => {
        projectId = run.projectId;
        if (!(await stages.accept(run, required(reason, 'The reason'), target))) return; // more is open
        run.status = 'running';
        run.note = undefined;
      });
      await copyDecisions(projectId);
    },

    /** An agent that is out of reviews: its open findings stay as they are, and `commit` is merged. */
    async acceptReview(id: string, agent: string, commit: string, reason: string): Promise<void> {
      let projectId = '';
      await change(id, ['blocked'], async (run) => {
        projectId = run.projectId;
        await agents.acceptReview(run, agent, commit, required(reason, 'The reason'));
        run.status = 'running'; // it blocks again by itself if another agent is stuck
        run.note = undefined;
      });
      await copyDecisions(projectId);
    },

    oneMoreRound: (id: string) =>
      change(id, ['exhausted'], (run) => {
        run.extraRounds += 1;
        run.status = 'running';
        run.note = undefined;
      }),

    pause: (id: string) =>
      change(id, null, (run) => {
        if (run.status === 'paused') return;
        run.held = run.status;
        run.status = 'paused';
      }),

    /** Goes on after a pause, or tries again what blocked the run. */
    resume: (id: string) =>
      change(id, ['paused', 'blocked'], (run) => {
        if (run.status === 'paused') {
          run.status = run.held ?? 'running';
          run.held = undefined;
          return;
        }
        run.status = 'running';
        run.note = undefined;
        agents.retry(run);
      }),

    /** Closes no terminal and deletes nothing. */
    async stop(id: string): Promise<void> {
      let dir = '';
      await change(id, null, (run) => {
        run.status = 'stopped';
        dir = run.dir;
      });
      endChecks(dir); // the user may finish the branch now, which removes this folder
    },

    /** The lead's decision. It can't accept a failed check, nor go on past an open finding. */
    async decide(projectId: string, decision: StageDecision): Promise<void> {
      const active = await activeRun(projectId);
      if (active?.status !== 'lead') throw new Error('The run does not wait for your decision now');
      await change(active.id, ['lead'], (run) => {
        stages.applyDecision(run, decision);
        if (decision.lessons) (run.record ??= emptyRecord()).lead.push(decision.lessons);
      });
      await copyDecisions(projectId);
    },

    /** The lead decided with tools from before an update. The user has to reopen it; nothing it said is used. */
    async leadTooOld(projectId: string): Promise<void> {
      const active = await activeRun(projectId);
      if (active?.status !== 'lead') throw new Error('The run does not wait for your decision now');
      await change(active.id, ['lead'], (run) => block(run, LEAD_OLD));
    },
  };
}
