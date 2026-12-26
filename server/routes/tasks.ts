// GET    /api/tasks            -> { tasks: (Task & { ptyId?, reviewing?, reviewStale?, acceptReview? })[], leads, plans, runs }
//                              acceptReview = { ok, why? }, only for an agent of a run that is out
//                              of reviews: whether the user may accept its findings (runs.ts)
//                              ptyId = its live agent. A lead has a ptyId while it runs, or
//                              closed: true while it does not, with reopen: 'no' | 'unknown'
//                              unless it can be reopened
//                              plans and runs have notChecked: the project's own build, lint and
//                              test scripts that no check command runs (script-coverage.ts)
// GET    /api/models           -> { models: { [provider]: ModelOption[] }, canLead: provider[] }
// POST   /api/tasks            { projectId, goal, checks, provider, model? }
// PATCH  /api/tasks/:id        { goal?, checks?, provider?, model? ('' = default), owns?, after?, queued?: false, state?: 'done' | 'open' }
// POST   /api/tasks/:id/review a reviewer reads the committed work; defects go back to the agent
// POST   /api/tasks/:id/merge  a passed review's work into the project's shared branch
// PUT    /api/plans            { projectId, contract, branch?, spec? } save and approve the project's plan (plans.ts)
// POST   /api/leads/promote    { projectId, ptyId, model? } turn an idle chat into the lead (lead-promote.ts)
// POST   /api/leads            { projectId, model? } start the project's lead agent (leads.ts), or
//                              { projectId, resume: true } its closed lead again, on its saved model
// DELETE /api/leads/:projectId forgets a closed lead; its conversation is kept
// DELETE /api/tasks/:id        forgets the task; its worktree, branch and agent are untouched
// POST   /api/tasks/:id/start  its worktree (created on first start) + an agent given the goal,
//                              or { queued: true } while it waits for other tasks
// POST   /api/tasks/clean-up   { projectId } closes the project's merged agents and removes their
//                              worktrees -> { removed, kept: { goal, why }[] } (clean-up.ts)
// POST   /api/tasks/:id/send   type the goal into an agent that could not take it at launch
//
// Spawning reuses the shared startSession() (hard rule: one spawn path).

import path from 'node:path';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { checkModel, getProviders } from '../lib/providers/types';
import type { AgentProvider, ProviderId } from '../lib/providers/types';
import { acceptance } from '../lib/run-agents';
import { canCleanUp, cleanUp } from '../lib/clean-up';
import { runBrief } from '../lib/run-prompts';
import * as store from '../lib/tasks';
import type { Task, TaskCheck } from '../lib/tasks';
import type * as workspaces from '../lib/workspaces';
import { unsignedMerges } from '../lib/workspaces';
import { approvePlan, approvedContract, listPlans, type PlanDeps } from '../lib/plans';
import { createStarter, StartError } from '../lib/task-start';
import { startSession } from '../session-start';
import { agentPtys as findAgentPtys, clean, defaultWrite, tell } from '../lib/task-agents';
import { createReviewer, readHead } from '../lib/review';
import { canLead, listLeads, newLeadToken, removeLead, saveLead, type Lead } from '../lib/leads';
import { daemonTerminals, promoteLead, PromoteError, type PromoteDeps, type Terminal } from '../lib/lead-promote';
import { readEntries } from '../lib/live-ledger';
import { listRuns } from '../lib/runs';
import { codeFor } from '../lib/route-errors';
import { notChecked } from '../lib/script-coverage';
import { defaultListLivePtys, defaultResolveRepo } from './bridge';
import { defaultResolveSessionForCwd } from './term';
import { agentFileDiff } from '../lib/agent-work';
import { agentDetails, agentNumbers, defaultDetailDeps, type DetailDeps } from '../lib/agent-details';
import { NOTES_FILE, readSeshmuxFile } from '../lib/git-stats';

export interface TaskRouteDeps {
  onChanged?: () => void;
  // Injectable for tests.
  resolveRepo?: (projectId: string) => Promise<string | null>;
  isProvider?: (id: string) => Promise<boolean>;
  checkModel?: ModelCheck;
  activeRun?: PlanDeps['activeRun'];
  isStarting?: PlanDeps['isStarting'];
  whyNot?: () => string | null; // why this server may not carry out plans (sole-server.ts)
  /** The user approved a plan with agents: start its run, or let it go on. */
  onPlanApproved?: (projectId: string) => Promise<void>;
  statusOf?: PromoteDeps['statusOf']; // without it no chat counts as idle, so none can be promoted
  promote?: Partial<PromoteDeps>;
  listRuns?: typeof listRuns;
  listLivePtys?: () => Promise<{ ptyId: string; cwd: string }[]>;
  workspaces?: Pick<typeof workspaces, 'create' | 'list'>;
  cleanUp?: typeof cleanUp;
  startSession?: typeof startSession;
  write?: (ptyId: string, data: string) => Promise<void>;
  reviewer?: ReturnType<typeof createReviewer>;
  starter?: ReturnType<typeof createStarter>;
  readHead?: typeof readHead;
  details?: Partial<DetailDeps>; // where an agent's transcript is and what it counts
}

type Body = { projectId?: unknown; goal?: unknown; checks?: unknown; provider?: unknown; model?: unknown; owns?: unknown; after?: unknown; queued?: unknown; state?: unknown };
type Fields = Pick<Task, 'goal' | 'checks' | 'provider' | 'model' | 'owns' | 'after'>;
type ModelCheck = (provider: ProviderId, model: string) => Promise<void>;

const defaultIsProvider = async (id: string) => (await getProviders()).some((p) => p.id === id);

/** Trimmed and checked; '' is the CLI's default. Throws a message meant for the user. */
async function parseModel(model: unknown, provider: ProviderId | undefined, check: ModelCheck): Promise<string | undefined> {
  if (typeof model !== 'string') throw new Error('model must be text');
  const name = model.trim();
  if (!name) return undefined;
  if (!provider) throw new Error('Choose an agent for this model');
  await check(provider, name);
  return name;
}

/** The fields present in `body`, validated; `saved` is the agent of the task being changed. Throws a message meant for the user. */
export async function parseTask(
  body: Body,
  isProvider: (id: string) => Promise<boolean> = defaultIsProvider,
  check: ModelCheck = checkModel,
  saved?: ProviderId,
): Promise<Partial<Fields>> {
  const out: Partial<Fields> = {};
  if (body.goal !== undefined) {
    const goal = typeof body.goal === 'string' ? clean(body.goal) : '';
    if (!goal) throw new Error('A task needs a goal');
    if (goal.length > store.GOAL_MAX) throw new Error(`The goal is over ${store.GOAL_MAX} characters`);
    out.goal = goal;
  }
  if (body.checks !== undefined) {
    if (!Array.isArray(body.checks)) throw new Error('checks must be a list');
    const checks = body.checks
      .map((c: Partial<TaskCheck> | null) => ({
        text: typeof c?.text === 'string' ? clean(c.text).replace(/\s+/g, ' ') : '',
        done: c?.done === true,
      }))
      .filter((c) => c.text);
    if (checks.length > store.CHECKS_MAX) throw new Error(`A task can have at most ${store.CHECKS_MAX} checks`);
    if (checks.some((c) => c.text.length > store.CHECK_MAX)) {
      throw new Error(`A check is over ${store.CHECK_MAX} characters`);
    }
    out.checks = checks;
  }
  if (body.owns !== undefined) {
    if (!Array.isArray(body.owns)) throw new Error('owns must be a list');
    const owns = body.owns
      .map((p) => (typeof p === 'string' ? clean(p).replace(/\\/g, '/') : ''))
      .map((p) => p && path.posix.normalize(p).replace(/(.)\/+$/, '$1'))
      .filter(Boolean);
    if (owns.length > store.OWNS_MAX) throw new Error(`A task can own at most ${store.OWNS_MAX} paths`);
    const bad = owns.find((p) => p === '.' || /^\/|^[a-z]:|[*?\n]|(^|\/)\.\.(\/|$)/i.test(p) || p.length > 300);
    if (bad) throw new Error(`Use files or folders inside the project, without wildcards: ${bad.slice(0, 80)}`);
    out.owns = owns;
  }
  if (body.after !== undefined) {
    if (!Array.isArray(body.after) || body.after.some((id) => typeof id !== 'string')) {
      throw new Error('after must be a list of task ids');
    }
    if (body.after.length > store.AFTER_MAX) throw new Error(`A task can wait for at most ${store.AFTER_MAX} others`);
    out.after = [...new Set(body.after as string[])];
  }
  if (body.provider !== undefined) {
    if (typeof body.provider !== 'string' || !(await isProvider(body.provider))) throw new Error('unknown provider');
    out.provider = body.provider as ProviderId;
  }
  if (body.model !== undefined) out.model = await parseModel(body.model, out.provider ?? saved, check);
  else if (saved && out.provider && out.provider !== saved) out.model = undefined; // it belonged to the old agent
  return out;
}

const HEAD_KEPT_MS = 5000;

export default async function taskRoutes(f: FastifyInstance, deps: TaskRouteDeps = {}) {
  const resolveRepo = deps.resolveRepo ?? defaultResolveRepo;
  const isProvider = deps.isProvider ?? defaultIsProvider;
  const listLivePtys = deps.listLivePtys ?? defaultListLivePtys;
  const doStart = deps.startSession ?? startSession;
  const write = deps.write ?? defaultWrite;
  const changed = () => deps.onChanged?.();
  const starter = deps.starter ?? createStarter({ ...deps, resolveRepo, listLivePtys, onChanged: changed });

  const check = deps.checkModel ?? checkModel;
  const parse = (body: Body, saved?: ProviderId) => parseTask(body, isProvider, check, saved);
  const agentPtys = () => findAgentPtys(listLivePtys);
  // Every open board asks for the list again and again, and each answer costs two git calls. By review
  // too, so that a new one is never judged by a commit read before it.
  const heads = new Map<string, { at: number; head: ReturnType<typeof readHead> }>();
  const headOf = (dir: string, reviewed: string) => {
    const key = `${dir}\0${reviewed}`;
    for (const [k, h] of heads) if (Date.now() - h.at >= HEAD_KEPT_MS) heads.delete(k);
    const known = heads.get(key);
    if (known) return known.head;
    const entry = { at: Infinity, head: (deps.readHead ?? readHead)(dir) }; // shared while git runs
    heads.set(key, entry);
    entry.head.then(
      () => (entry.at = Date.now()),
      () => heads.delete(key),
    );
    return entry.head;
  };
  /** True when the reviewed commit is no longer what a merge would take. Up to 5 seconds old. */
  const isStale = async (t: Task) => {
    const now = await headOf(t.dir!, t.review!.commit).catch(() => null);
    return !now || now.dirty || now.commit !== t.review!.commit;
  };
  /** The projects whose lead agent is running now. */
  async function liveLeads(): Promise<{ projectId: string; ptyId: string; provider: ProviderId; model?: string }[]> {
    const leads = await listLeads();
    if (!leads.length) return [];
    const [entries, live] = await Promise.all([readEntries(), listLivePtys()]);
    return leads.flatMap(({ projectId, sessionId, model }) => {
      const entry = entries.find((e) => !e.endedAt && e.sessionId === sessionId && live.some((p) => p.ptyId === e.ptyId));
      return entry ? [{ projectId, ptyId: entry.ptyId, provider: entry.provider, model: entry.model ?? model }] : [];
    });
  }
  /** True when some terminal still has this lead's session. The command line also counts, because
   *  the ledger moves on to the new session after a /clear. */
  async function isOpen({ sessionId }: Lead, ptys: Terminal[]): Promise<boolean> {
    const ids = new Set((await readEntries()).flatMap((e) => (!e.endedAt && e.sessionId === sessionId ? [e.ptyId] : [])));
    return ptys.some((p) => p.alive && (ids.has(p.ptyId) || p.args?.some((a) => a.includes(sessionId))));
  }
  const terminals = deps.promote?.terminals ?? daemonTerminals;
  /** Whether a lead that is not running can be opened again. Undefined = yes. */
  async function reopenOf(lead: Lead, provider: AgentProvider | undefined, ptys: Terminal[] | null): Promise<'no' | 'unknown' | undefined> {
    if (!ptys || (await isOpen(lead, ptys))) return 'unknown'; // it may still run
    if (!provider || (lead.cwd && !existsSync(lead.cwd)) || !(await resolveRepo(lead.projectId))) return 'no';
    const ids = await provider.allSessionIds?.().catch(() => undefined);
    if (!ids) return 'unknown';
    return ids.has(lead.sessionId) ? undefined : 'no'; // without a message it has no transcript to go on from
  }
  /** Every saved lead that is not running. */
  async function closedLeads(running: { projectId: string }[]) {
    const saved = (await listLeads()).filter((l) => !running.some((r) => r.projectId === l.projectId));
    if (!saved.length) return [];
    const ptys = await terminals.list().catch(() => null);
    const providers = (await getProviders()).filter(canLead);
    return Promise.all(
      saved.map(async (lead) => {
        const provider = providers.find((p) => !lead.provider || p.id === lead.provider);
        const { projectId, model } = lead;
        return { projectId, provider: lead.provider ?? provider?.id, model, closed: true, reopen: await reopenOf(lead, provider, ptys) };
      }),
    );
  }
  const IN_RUN = 'This agent is part of a run, so its task cannot be changed here. Change the plan instead, or stop the run first.';
  /** The active run `task` is part of. The engine works from the task, so nobody else may change it. */
  const runOf = async (task: Task) => {
    const run = task.runId ? await deps.activeRun?.(task.projectId) : undefined;
    return run && run.id === task.runId ? run : undefined;
  };
  const find = async (id: string) => (await store.listTasks()).find((t) => t.id === id);

  f.get('/api/tasks', async () => {
    const tasks = await store.listTasks();
    const ptys = tasks.some((t) => t.dir) ? await agentPtys() : new Map<string, string>();
    const [leads, plans, runs, shown] = await Promise.all([
      liveLeads().then(async (running) => [...running, ...(await closedLeads(running))]),
      listPlans(),
      (deps.listRuns ?? listRuns)(),
      Promise.all(
        tasks.map(async (t) => ({
          ...t,
          ptyId: t.dir ? ptys.get(t.dir) : undefined,
          canCleanUp: canCleanUp(t) || undefined,
          reviewing: deps.reviewer?.phaseOf(t.id),
          reviewStale: t.review && t.state !== 'done' ? await isStale(t) : undefined,
        })),
      ),
    ]);
    const withAcceptance = shown.map((t) => {
      const run = runs.find((r) => r.id === t.runId);
      const key = run && Object.keys(run.taskIds ?? {}).find((k) => run.taskIds[k] === t.id);
      return { ...t, acceptReview: run && key ? acceptance(run, key, t.review, !!t.reviewStale) : undefined };
    });
    const withScripts = runs.map(async (r) =>
      r.status === 'stopped'
        ? r
        : {
            ...r,
            notChecked: await notChecked(r.dir, r.commands ?? []),
            unsigned: (r.status === 'ready' && (await unsignedMerges(r.dir, r.startCommit))) || undefined,
          },
    );
    return { tasks: withAcceptance, leads, plans, runs: await Promise.all(withScripts) };
  });

  const detailDeps = (): DetailDeps => ({ ...defaultDetailDeps, ...(deps.readHead ? { readHead: deps.readHead } : {}), ...deps.details });
  // Registered as a static path: "numbers" is never taken for a task id.
  f.get('/api/tasks/numbers', async () => agentNumbers(await store.listTasks(), detailDeps()));

  f.get<{ Params: { id: string } }>('/api/tasks/:id/details', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task) return reply.code(404).send({ error: 'No such task' });
    const run = task.runId ? (await (deps.listRuns ?? listRuns)().catch(() => [])).find((r) => r.id === task.runId) : undefined;
    return agentDetails(task, run, detailDeps(), await resolveRepo(task.projectId).catch(() => null));
  });

  // The diff of one file the task's branch changed. The path only picks from that list.
  f.get<{ Params: { id: string }; Querystring: { path?: unknown } }>('/api/tasks/:id/diff', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task) return reply.code(404).send({ error: 'No such task' });
    const repo = await resolveRepo(task.projectId);
    const file = req.query.path;
    const out = repo && typeof file === 'string' ? await agentFileDiff(repo, task, file) : null;
    return out ?? reply.code(400).send({ error: 'That is not one of the files this agent changed' });
  });

  const LESSONS_MAX = 200_000;
  f.get<{ Querystring: { project?: string } }>('/api/lessons', async (req, reply) => {
    const projectId = typeof req.query.project === 'string' ? req.query.project : '';
    if (!projectId) return reply.code(400).send({ error: 'project is required' });
    const repo = await resolveRepo(projectId);
    if (!repo) return reply.code(404).send({ error: 'No such project' });
    const text = await readSeshmuxFile(repo, 'lessons.md');
    const notes = await readSeshmuxFile(repo, NOTES_FILE);
    return {
      text: text ? text.slice(0, LESSONS_MAX) : null,
      path: path.join(repo, '.seshmux', 'lessons.md'),
      notes: notes ? notes.slice(0, LESSONS_MAX) : null,
      notesPath: path.join(repo, '.seshmux', NOTES_FILE),
    };
  });

  f.get('/api/models', async () => {
    const providers = await getProviders();
    const models = Object.fromEntries(await Promise.all(providers.map(async (p) => [p.id, await p.models()])));
    return { models, canLead: providers.filter(canLead).map((p) => p.id) };
  });

  f.post<{ Body: Body }>('/api/tasks', async (req, reply) => {
    const { projectId, goal = '', checks = [], provider = '', model = '', owns = [], after = [] } = req.body ?? {};
    if (typeof projectId !== 'string' || !projectId || !(await resolveRepo(projectId))) {
      return reply.code(404).send({ error: 'project not found' });
    }
    let fields: Fields;
    try {
      fields = (await parse({ goal, checks, provider, model, owns, after })) as Fields; // all given, so all returned
      store.checkAfter(fields.after!, projectId, await store.listTasks());
    } catch (e) {
      return reply.code(codeFor(e, 400)).send({ error: (e as Error).message });
    }
    const task = await store.addTask({ projectId, ...fields });
    changed();
    return task;
  });

  f.patch<{ Params: { id: string }; Body: Body }>('/api/tasks/:id', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task) return reply.code(404).send({ error: 'task not found' });
    const body = req.body ?? {};
    // Taking back a Start is fine: the run waits only for agents that have started, or are in its plan.
    const { queued: _, ...rest } = body;
    if (Object.keys(rest).length && (await runOf(task))) return reply.code(409).send({ error: IN_RUN });
    let patch: Partial<Task>;
    try {
      patch = await parse(body, task.provider);
      if (patch.after) store.checkAfter(patch.after, task.projectId, await store.listTasks(), task.id);
      if (body.queued === false) patch.queued = undefined;
      if (body.state === 'done') patch.state = 'done';
      else if (body.state === 'open') Object.assign(patch, { state: task.dir ? 'started' : 'todo', merged: undefined });
      else if (body.state !== undefined) throw new Error('state must be done or open');
    } catch (e) {
      return reply.code(codeFor(e, 400)).send({ error: (e as Error).message });
    }
    const saved = await store.updateTask(task.id, patch);
    if (!saved) return reply.code(404).send({ error: 'task not found' });
    changed();
    void starter.advance();
    return saved;
  });

  f.delete<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
    const task = await find(req.params.id);
    const run = task && (await runOf(task));
    // An agent the lead suggested and nobody started is not the run's yet: deleting it declines it.
    if (run && (task.state !== 'todo' || Object.values(run.taskIds).includes(task.id))) {
      return reply.code(409).send({ error: IN_RUN });
    }
    await store.removeTask(req.params.id);
    changed();
    return { ok: true };
  });

  const cleaning = new Set<string>();
  f.post<{ Body: { projectId?: unknown } | null }>('/api/tasks/clean-up', async (req, reply) => {
    const projectId = req.body?.projectId;
    if (typeof projectId !== 'string' || !projectId) return reply.code(400).send({ error: 'projectId is required' });
    if (cleaning.has(projectId)) return reply.code(409).send({ error: 'Already cleaning up' });
    cleaning.add(projectId);
    try {
      const tasks = (await store.listTasks()).filter((t) => t.projectId === projectId);
      const active = await deps.activeRun?.(projectId); // it may send its finished agents more work
      return await (deps.cleanUp ?? cleanUp)(tasks.filter((t) => !active || t.runId !== active.id), { listLivePtys, statusOf: deps.statusOf });
    } catch (e) {
      return reply.code(codeFor(e, 500)).send({ error: (e as Error).message });
    } finally {
      cleaning.delete(projectId);
      changed();
    }
  });

  f.post<{ Params: { id: string } }>('/api/tasks/:id/start', async (req, reply) => {
    try {
      return await starter.start(req.params.id);
    } catch (e) {
      return reply.code(e instanceof StartError ? e.code : codeFor(e, 500)).send({ error: (e as Error).message });
    }
  });

  const sending = new Set<string>(); // a double click must not type it twice
  f.post<{ Params: { id: string } }>('/api/tasks/:id/send', async (req, reply) => {
    const task = await find(req.params.id);
    const ptyId = task?.dir ? (await agentPtys()).get(task.dir) : undefined;
    if (!task || !ptyId) return reply.code(409).send({ error: 'This task has no running agent' });
    if (task.promptSent || sending.has(task.id)) return reply.code(409).send({ error: 'Its agent already has the goal' });
    // Typed at a question, such as whether to trust the folder, the goal would answer it.
    const status = deps.statusOf?.(ptyId);
    if (deps.statusOf && status !== 'idle') {
      return reply.code(409).send({
        error: status === 'waiting' ? 'The agent is asking something. Open its terminal and answer that first.' : 'The agent is busy or still starting. Try again in a moment.',
      });
    }
    sending.add(task.id);
    try {
      const contract = task.standalone ? '' : await approvedContract(task.projectId);
      await tell(write, ptyId, store.taskPrompt(task, contract, await runBrief(task)));
      await store.updateTask(task.id, { promptSent: true });
    } finally {
      sending.delete(task.id);
    }
    changed();
    return { ok: true };
  });

  f.post<{ Params: { id: string } }>('/api/tasks/:id/review', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task || !deps.reviewer) return reply.code(404).send({ error: 'task not found' });
    try {
      await deps.reviewer.start(task);
    } catch (e) {
      return reply.code(codeFor(e, 409)).send({ error: (e as Error).message });
    }
    changed();
    return { ok: true };
  });

  f.post<{ Params: { id: string } }>('/api/tasks/:id/merge', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task || !deps.reviewer) return reply.code(404).send({ error: 'task not found' });
    try {
      await deps.reviewer.merge(task);
    } catch (e) {
      return reply.code(codeFor(e, 409)).send({ error: (e as Error).message });
    } finally {
      changed();
    }
    return { ok: true };
  });

  const starting = new Set<string>(); // a double click must not make two leads or two branches
  f.put<{ Body: { projectId?: unknown; contract?: unknown; branch?: unknown; spec?: unknown } }>('/api/plans', async (req, reply) => {
    const { projectId, contract, branch, spec } = req.body ?? {};
    const repo = typeof projectId === 'string' && projectId ? await resolveRepo(projectId) : null;
    if (typeof projectId !== 'string' || !repo) return reply.code(404).send({ error: 'project not found' });
    const why = deps.whyNot?.();
    if (why) return reply.code(409).send({ error: why });
    const key = `plan ${projectId}`;
    if (starting.has(key)) return reply.code(409).send({ error: 'The plan is already being saved' });
    starting.add(key);
    try {
      const isNew = await approvePlan(projectId, repo, { contract, branch, spec }, deps);
      // A second click on the same plan starts nothing, unless the first start failed.
      if (spec && deps.onPlanApproved && (isNew || !(await deps.activeRun?.(projectId)))) {
        await deps.onPlanApproved(projectId).catch((e: Error) => {
          throw Object.assign(new Error(`The plan is approved, but its run did not start: ${e.message}`), { code: 500 });
        });
      }
    } catch (e) {
      const { message, code } = e as Error & { code?: unknown };
      return reply.code(code === 500 ? 500 : codeFor(e, 400)).send({ error: message });
    } finally {
      starting.delete(key);
    }
    changed();
    void starter.advance();
    return { ok: true };
  });

  f.post<{ Body: { projectId?: unknown; model?: unknown; resume?: unknown } }>('/api/leads', async (req, reply) => {
    const { projectId, model: wanted = '', resume } = req.body ?? {};
    const repo = typeof projectId === 'string' && projectId ? await resolveRepo(projectId) : null;
    if (typeof projectId !== 'string' || !repo) return reply.code(404).send({ error: 'project not found' });
    const key = `lead ${projectId}`;
    if (starting.has(key)) return reply.code(409).send({ error: 'The lead agent is already starting' });
    starting.add(key);
    try {
      if ((await liveLeads()).some((l) => l.projectId === projectId)) {
        return reply.code(409).send({ error: 'This project already has a lead agent' });
      }
      const saved = resume === true ? (await listLeads()).find((l) => l.projectId === projectId) : undefined;
      if (resume === true && !saved) return reply.code(409).send({ error: 'This project has no lead agent to reopen' });
      if (saved?.cwd && !existsSync(saved.cwd)) {
        return reply.code(409).send({ error: `The lead agent can't be reopened, because its folder is gone: ${saved.cwd}` });
      }
      if (saved) {
        const ptys = await terminals.list().catch(() => null);
        if (!ptys) return reply.code(503).send({ error: 'seshmux could not check whether the lead agent is still running. Try again.' });
        if (await isOpen(saved, ptys)) {
          return reply.code(409).send({ error: "The lead agent's conversation is still open in a terminal. Close that one first." });
        }
      }
      const provider = (await getProviders()).find(
        (p) => canLead(p) && (!saved?.provider || p.id === saved.provider),
      );
      if (!provider) return reply.code(400).send({ error: 'No agent here can be a lead' });
      if (saved) {
        return await doStart({
          projectPath: saved.cwd ?? repo,
          provider: provider.id,
          resumeId: saved.sessionId,
          leadToken: saved.token,
          model: saved.model,
          noSubagents: true,
        });
      }
      let model: string | undefined;
      try {
        model = await parseModel(wanted, provider.id, check);
      } catch (e) {
        return reply.code(codeFor(e, 400)).send({ error: (e as Error).message });
      }
      const token = newLeadToken();
      const result = await doStart({ projectPath: repo, provider: provider.id, mode: 'new', leadToken: token, model, noSubagents: true });
      await saveLead({ token, projectId, sessionId: result.sessionId!, model, provider: provider.id, cwd: repo });
      return result;
    } catch (e) {
      return reply.code(codeFor(e, 500)).send({ error: (e as Error).message });
    } finally {
      starting.delete(key);
      changed();
    }
  });

  f.delete<{ Params: { projectId: string } }>('/api/leads/:projectId', async (req, reply) => {
    const { projectId } = req.params;
    const refuse = (code: number, error: string) => reply.code(code).send({ error });
    const key = `lead ${projectId}`;
    if (starting.has(key)) return refuse(409, 'The lead agent is already starting');
    starting.add(key);
    try {
      const lead = (await listLeads()).find((l) => l.projectId === projectId);
      if (!lead) return refuse(404, 'This project has no saved lead agent');
      // Also while it is ready: it can go on from there, and then asks its lead again.
      if (await deps.activeRun?.(projectId)) {
        return refuse(409, 'A run in this project may still need its lead agent. Finish or stop the run first.');
      }
      const ptys = await terminals.list().catch(() => null);
      if (!ptys) return refuse(503, 'seshmux could not check whether the lead agent is still running. Try again.');
      if (await isOpen(lead, ptys)) return refuse(409, 'The lead agent is still running. Close its terminal first.');
      await removeLead(lead.token);
      return { ok: true };
    } finally {
      starting.delete(key);
      changed();
    }
  });

  f.post<{ Body: { projectId?: unknown; ptyId?: unknown; model?: unknown } }>('/api/leads/promote', async (req, reply) => {
    const { projectId, ptyId, model } = req.body ?? {};
    if (typeof projectId !== 'string' || !projectId || !(await resolveRepo(projectId))) {
      return reply.code(404).send({ error: 'project not found' });
    }
    if (typeof ptyId !== 'string' || !ptyId) return reply.code(400).send({ error: 'ptyId is required' });
    const key = `lead ${projectId}`;
    if (starting.has(key)) return reply.code(409).send({ error: 'The lead agent is already starting' });
    starting.add(key);
    try {
      return await promoteLead(projectId, ptyId, model, {
        terminals: daemonTerminals,
        statusOf: deps.statusOf ?? (() => undefined),
        resolveSession: (cwd, spawn) => defaultResolveSessionForCwd(cwd, undefined, spawn),
        startSession: doStart,
        hasLiveLead: async (id) => (await liveLeads()).some((l) => l.projectId === id),
        activeRun: deps.activeRun,
        parseModel: (wanted, provider) => parseModel(wanted, provider, check),
        ...deps.promote,
      });
    } catch (e) {
      const { code, sessionId } = e instanceof PromoteError ? e : { code: codeFor(e, 500), sessionId: undefined };
      return reply.code(code).send({ error: (e as Error).message, sessionId });
    } finally {
      starting.delete(key);
      changed();
    }
  });
}
