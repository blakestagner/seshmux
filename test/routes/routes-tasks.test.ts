// /api/tasks. Hermetic: tmp config dir, injected worktree/spawn/daemon seams.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import taskRoutes, { type TaskRouteDeps } from '../../server/routes/tasks';
import { _resetTasksForTest } from '../../server/lib/tasks';
import { _resetScratchStoreForTest, addScratch } from '../../server/lib/scratch-store';

let dir: string;
let prev: string | undefined;
let live: { ptyId: string; cwd: string }[];
let trees: { dir: string; branch: string }[];
let written: string[];
let onChanged: ReturnType<typeof vi.fn>;
let start: ReturnType<typeof vi.fn>;

function app(promptSent = true) {
  start = vi.fn(async (o: { projectPath: string; provider: string }) => {
    const ptyId = `pty-${live.length + 1}`;
    live.push({ ptyId, cwd: o.projectPath });
    return { ptyId, tabMeta: { ptyId, provider: o.provider }, promptSent };
  });
  const f = Fastify();
  f.register(taskRoutes, {
    onChanged,
    resolveRepo: async (id: string) => (id === 'p' ? '/repo' : null),
    isProvider: async (id: string) => id === 'claude',
    listLivePtys: async () => live,
    workspaces: {
      create: async () => {
        const t = { dir: `/wt/${trees.length + 1}`, branch: `agent/x-${trees.length + 1}` };
        trees.push(t);
        return t;
      },
      list: async () => trees,
    },
    startSession: start,
    write: async (_pty: string, data: string) => void written.push(data),
  } as unknown as TaskRouteDeps);
  return async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const r = await f.inject({ method, url: `/api/tasks${url}`, payload });
    return { code: r.statusCode, body: r.json() };
  };
}
const NEW = { projectId: 'p', provider: 'claude', goal: ' Fix it ', checks: [{ text: 'tests pass' }, { text: ' ' }] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smx-tasks-'));
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = dir;
  _resetTasksForTest();
  _resetScratchStoreForTest();
  live = [];
  trees = [];
  written = [];
  onChanged = vi.fn();
});
afterEach(() => {
  _resetTasksForTest();
  _resetScratchStoreForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe('/api/tasks', () => {
  it('saves a cleaned-up task and rejects bad ones', async () => {
    const call = app();
    const { body } = await call('POST', '', NEW);
    expect(body).toMatchObject({ goal: 'Fix it', checks: [{ text: 'tests pass', done: false }], state: 'todo' });
    expect((await call('GET', '')).body.tasks).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect((await call('POST', '', { ...NEW, goal: ' ' })).code).toBe(400);
    expect((await call('POST', '', { ...NEW, provider: 'nope' })).code).toBe(400);
    expect((await call('POST', '', { ...NEW, projectId: 'nope' })).code).toBe(404);
  });

  it('strips control characters, which would be keystrokes in a terminal', async () => {
    const { body } = await app()('POST', '', { ...NEW, goal: 'a\u001b[201~\u0003b\r\nc' });
    expect(body.goal).toBe('a[201~b\nc');
  });

  it('starts one agent in its own worktree with the goal and checks, even on a double click', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    const codes = (await Promise.all([call('POST', `/${id}/start`), call('POST', `/${id}/start`)])).map((r) => r.code);
    expect(codes.sort()).toEqual([200, 409]);
    expect((await call('POST', `/${id}/start`)).code).toBe(409); // still running
    expect(start).toHaveBeenCalledTimes(1);
    const opts = start.mock.calls[0][0];
    expect(opts).toMatchObject({ projectPath: '/wt/1', typeFirstPrompt: false });
    expect(opts.firstPrompt).toMatch(/Fix it[\s\S]*- tests pass[\s\S]*agent\/x-1/);
    expect((await call('GET', '')).body.tasks[0]).toMatchObject({ state: 'started', ptyId: 'pty-1', promptSent: true });
  });

  it('starting again after the agent closed reuses the same worktree', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    await call('POST', `/${id}/start`);
    live = [];
    expect((await call('GET', '')).body.tasks[0].ptyId).toBeUndefined();
    expect((await call('POST', `/${id}/start`)).code).toBe(200);
    expect(trees).toHaveLength(1);
  });

  it('a failed launch leaves the task startable, in the same worktree', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    start.mockRejectedValueOnce(new Error('boom'));
    expect(await call('POST', `/${id}/start`)).toEqual({ code: 500, body: { error: 'boom' } });
    expect((await call('GET', '')).body.tasks[0].state).toBe('todo');
    expect((await call('POST', `/${id}/start`)).code).toBe(200);
    expect(trees).toHaveLength(1);
  });

  it('does not mistake a scratch shell in the same folder for the agent', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    await call('POST', `/${id}/start`);
    live = [{ ptyId: 'shell', cwd: '/wt/1' }];
    await addScratch('shell', { ownerPtyId: 'pty-1', ownerTmuxName: null, cwd: '/wt/1', createdAt: 1 });
    expect((await call('GET', '')).body.tasks[0].ptyId).toBeUndefined();
  });

  it('sends the goal as one paste followed by Enter when launch could not carry it', async () => {
    const call = app(false);
    const { id } = (await call('POST', '', NEW)).body;
    expect((await call('POST', `/${id}/send`)).code).toBe(409); // no agent yet
    await call('POST', `/${id}/start`);
    expect((await call('GET', '')).body.tasks[0].promptSent).toBe(false);
    expect((await call('POST', `/${id}/send`)).code).toBe(200);
    expect(written).toHaveLength(2);
    expect(written[0]).toMatch(/^\u001b\[200~Fix it[\s\S]*\u001b\[201~$/);
    expect(written[1]).toBe('\r');
    expect((await call('GET', '')).body.tasks[0].promptSent).toBe(true);
  });

  it('done and reopen: back to its worktree if it had one, else to do', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    expect((await call('PATCH', `/${id}`, { state: 'done' })).body.state).toBe('done');
    expect((await call('PATCH', `/${id}`, { state: 'open' })).body.state).toBe('todo');
    await call('POST', `/${id}/start`);
    await call('PATCH', `/${id}`, { state: 'done' });
    expect((await call('PATCH', `/${id}`, { state: 'open' })).body.state).toBe('started');
    expect((await call('PATCH', `/${id}`, { state: 'started' })).code).toBe(400);
    await call('DELETE', `/${id}`);
    expect((await call('GET', '')).body.tasks).toEqual([]);
  });
});
