// GET    /api/tasks            -> { tasks: (Task & { ptyId? })[] }, ptyId = its live agent
// POST   /api/tasks            { projectId, goal, checks, provider }
// PATCH  /api/tasks/:id        { goal?, checks?, provider?, state?: 'done' | 'open' }
// DELETE /api/tasks/:id        forgets the task; its worktree, branch and agent are untouched
// POST   /api/tasks/:id/start  its worktree (created on first start) + an agent given the goal
// POST   /api/tasks/:id/send   type the goal into an agent that could not take it at launch
//
// Spawning reuses the shared startSession() (hard rule: one spawn path).

import type { FastifyInstance } from 'fastify';
import { getProviders } from '../lib/providers/types';
import type { ProviderId } from '../lib/providers/types';
import * as store from '../lib/tasks';
import type { Task, TaskCheck } from '../lib/tasks';
import * as workspaces from '../lib/workspaces';
import { readScratchMap } from '../lib/scratch-store';
import { startSession } from '../session-start';
import { dial } from '../daemon-client';
import { memoryPaste } from '../../lib/client/memory-paste';
import { defaultListLivePtys, defaultResolveRepo } from './bridge';

export interface TaskRouteDeps {
  onChanged?: () => void;
  // Injectable for tests.
  resolveRepo?: (projectId: string) => Promise<string | null>;
  isProvider?: (id: string) => Promise<boolean>;
  listLivePtys?: () => Promise<{ ptyId: string; cwd: string }[]>;
  workspaces?: Pick<typeof workspaces, 'create' | 'list'>;
  startSession?: typeof startSession;
  write?: (ptyId: string, data: string) => Promise<void>;
}

type Body = { projectId?: unknown; goal?: unknown; checks?: unknown; provider?: unknown; state?: unknown };
type Fields = Pick<Task, 'goal' | 'checks' | 'provider'>;

async function defaultWrite(ptyId: string, data: string): Promise<void> {
  const conn = await dial();
  try {
    await conn.write(ptyId, data);
  } finally {
    conn.close();
  }
}

// Control characters would be live keystrokes when the goal is typed into a terminal.
const clean = (s: string) =>
  s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();

export default async function taskRoutes(f: FastifyInstance, deps: TaskRouteDeps = {}) {
  const resolveRepo = deps.resolveRepo ?? defaultResolveRepo;
  const isProvider = deps.isProvider ?? (async (id: string) => (await getProviders()).some((p) => p.id === id));
  const listLivePtys = deps.listLivePtys ?? defaultListLivePtys;
  const ws = deps.workspaces ?? workspaces;
  const doStart = deps.startSession ?? startSession;
  const write = deps.write ?? defaultWrite;
  const changed = () => deps.onChanged?.();

  /** The fields present in `body`, validated. Throws a message meant for the user. */
  async function parse(body: Body): Promise<Partial<Fields>> {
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
    if (body.provider !== undefined) {
      if (typeof body.provider !== 'string' || !(await isProvider(body.provider))) throw new Error('unknown provider');
      out.provider = body.provider as ProviderId;
    }
    return out;
  }

  /** folder -> the agent running there. A scratch shell beside it shares the folder but is not it. */
  async function agentPtys(): Promise<Map<string, string>> {
    const [live, scratch] = await Promise.all([listLivePtys(), readScratchMap()]);
    const byDir = new Map<string, string>();
    for (const p of live) if (!scratch[p.ptyId] && !byDir.has(p.cwd)) byDir.set(p.cwd, p.ptyId);
    return byDir;
  }
  const find = async (id: string) => (await store.listTasks()).find((t) => t.id === id);

  f.get('/api/tasks', async () => {
    const tasks = await store.listTasks();
    const ptys = tasks.some((t) => t.dir) ? await agentPtys() : new Map<string, string>();
    return { tasks: tasks.map((t) => ({ ...t, ptyId: t.dir ? ptys.get(t.dir) : undefined })) };
  });

  f.post<{ Body: Body }>('/api/tasks', async (req, reply) => {
    const { projectId, goal = '', checks = [], provider = '' } = req.body ?? {};
    if (typeof projectId !== 'string' || !projectId || !(await resolveRepo(projectId))) {
      return reply.code(404).send({ error: 'project not found' });
    }
    let fields: Fields;
    try {
      fields = (await parse({ goal, checks, provider })) as Fields; // all three given, so all three returned
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    const task = await store.addTask({ projectId, ...fields });
    changed();
    return task;
  });

  f.patch<{ Params: { id: string }; Body: Body }>('/api/tasks/:id', async (req, reply) => {
    const task = await find(req.params.id);
    if (!task) return reply.code(404).send({ error: 'task not found' });
    const body = req.body ?? {};
    let patch: Partial<Task>;
    try {
      patch = await parse(body);
      if (body.state === 'done') patch.state = 'done';
      else if (body.state === 'open') patch.state = task.dir ? 'started' : 'todo';
      else if (body.state !== undefined) throw new Error('state must be done or open');
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    const saved = await store.updateTask(task.id, patch);
    if (!saved) return reply.code(404).send({ error: 'task not found' });
    changed();
    return saved;
  });

  f.delete<{ Params: { id: string } }>('/api/tasks/:id', async (req) => {
    await store.removeTask(req.params.id);
    changed();
    return { ok: true };
  });

  const starting = new Set<string>(); // a double click must not make two agents
  f.post<{ Params: { id: string } }>('/api/tasks/:id/start', async (req, reply) => {
    const { id } = req.params;
    if (starting.has(id)) return reply.code(409).send({ error: 'This task is already starting' });
    starting.add(id);
    try {
      const task = await find(id);
      if (!task) return reply.code(404).send({ error: 'task not found' });
      if (task.dir && (await agentPtys()).has(task.dir)) {
        return reply.code(409).send({ error: 'An agent is already working on this task' });
      }
      const repo = await resolveRepo(task.projectId);
      if (!repo) return reply.code(404).send({ error: 'project not found' });

      const kept = task.dir ? (await ws.list(repo)).find((r) => r.dir === task.dir) : undefined;
      const { dir, branch } = kept ?? (await ws.create(repo));
      // Saved before the spawn, so a failed launch can be retried in the same worktree.
      await store.updateTask(id, { dir, branch });
      const result = await doStart({
        projectPath: dir,
        provider: task.provider,
        mode: 'new',
        firstPrompt: store.taskPrompt({ ...task, branch }),
        // A new worktree can open on a "do you trust this folder?" question, which a
        // blindly typed prompt would answer.
        typeFirstPrompt: false,
      });
      await store.updateTask(id, { state: 'started', promptSent: result.promptSent === true });
      return { ...result, branch };
    } catch (e) {
      return reply.code(500).send({ error: (e as Error).message });
    } finally {
      starting.delete(id);
      changed();
    }
  });

  f.post<{ Params: { id: string } }>('/api/tasks/:id/send', async (req, reply) => {
    const task = await find(req.params.id);
    const ptyId = task?.dir ? (await agentPtys()).get(task.dir) : undefined;
    if (!task || !ptyId) return reply.code(409).send({ error: 'This task has no running agent' });
    await write(ptyId, memoryPaste(store.taskPrompt(task)));
    // Enter goes separately: sent with the paste, a TUI can take it as part of the text.
    await new Promise((r) => setTimeout(r, 300));
    await write(ptyId, '\r');
    await store.updateTask(task.id, { promptSent: true });
    changed();
    return { ok: true };
  });
}
