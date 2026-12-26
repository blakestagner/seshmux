// /api/tasks. Hermetic: tmp config dir, injected worktree/spawn/daemon seams.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { removeDir } from '../helpers/platform';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import taskRoutes, { type TaskRouteDeps } from '../../server/routes/tasks';
import { _resetTasksForTest, addTask, updateTask } from '../../server/lib/tasks';
import type { PromoteDeps } from '../../server/lib/lead-promote';
import { getProviders } from '../../server/lib/providers/types';
import { _resetLeadsForTest, listLeads, saveLead } from '../../server/lib/leads';
import { _resetLedgerForTest, addEntry, readEntries, updateEntry, removeByPtyId } from '../../server/lib/live-ledger';
import { _resetPlansForTest, approvePlan, proposePlan } from '../../server/lib/plans';
import { _resetRunsForTest, saveRun, type Run } from '../../server/lib/runs';
import { _resetScratchStoreForTest, addScratch } from '../../server/lib/scratch-store';

let dir: string;
let prev: string | undefined;
let live: { ptyId: string; cwd: string }[];
let trees: { dir: string; branch: string }[];
let written: string[];
let onChanged: ReturnType<typeof vi.fn>;
let start: ReturnType<typeof vi.fn>;

function app(promptSent = true, over: Partial<TaskRouteDeps> = {}) {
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
    ...over,
  } as unknown as TaskRouteDeps);
  return async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const r = await f.inject({ method, url: url.startsWith('/api/') ? url : `/api/tasks${url}`, payload });
    return { code: r.statusCode, body: r.json() };
  };
}
const NEW = { projectId: 'p', provider: 'claude', goal: ' Fix it ', checks: [{ text: 'tests pass' }, { text: ' ' }] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smx-tasks-'));
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = dir;
  _resetTasksForTest();
  _resetRunsForTest();
  _resetScratchStoreForTest();
  _resetLeadsForTest();
  _resetPlansForTest();
  live = [];
  trees = [];
  written = [];
  onChanged = vi.fn();
});
afterEach(async () => {
  _resetTasksForTest();
  _resetRunsForTest();
  _resetScratchStoreForTest();
  _resetLeadsForTest();
  _resetPlansForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  await removeDir(dir); // a write may still be under way
}, 30_000);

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

  it('starting again after a crash forgets the crashed session, so a restart opens no second agent there', async () => {
    _resetLedgerForTest();
    const call = app();
    const { body: task } = await call('POST', '', NEW);
    await call('POST', `/${task.id}/start`);
    const { cwd } = live[0];
    const entry = { tmuxName: null, provider: 'claude' as const, startedAt: 1, sessionId: 's' };
    await addEntry({ ...entry, ptyId: 'pty-1', cwd, endedAt: 2 });
    await addEntry({ ...entry, ptyId: 'pty-9', cwd: '/elsewhere', sessionId: 't', endedAt: 2 });
    live = [];
    start.mockImplementationOnce(async () => {
      await addEntry({ ...entry, ptyId: 'new', cwd, startedAt: 3, sessionId: 'u' });
      return { ptyId: 'new', promptSent: true };
    });
    expect((await call('POST', `/${task.id}/start`)).code).toBe(200);
    expect((await readEntries()).map((e) => e.ptyId)).toEqual(['pty-9', 'new']);
    _resetLedgerForTest();
  });

  it('a crashed lead does not count as running, also when its terminal id was given out again', async () => {
    _resetLedgerForTest();
    await saveLead({ token: 't', projectId: 'p', sessionId: 's', provider: 'claude', cwd: '/repo' });
    const entry = { ptyId: 'pty-1', tmuxName: null, provider: 'claude' as const, cwd: '/repo', startedAt: 1, sessionId: 's' };
    await addEntry({ ...entry, endedAt: 2 });
    live = [{ ptyId: 'pty-1', cwd: '/other' }];
    expect((await app()('GET', '')).body.leads.map((l: object) => ['closed' in l, 'ptyId' in l])).toEqual([[true, false]]);
    _resetLedgerForTest();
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
    expect(written[0]).toMatch(/^\u001b\[200~Your task:\n\nFix it[\s\S]*\u001b\[201~$/);
    expect(written[1]).toBe('\r');
    expect((await call('GET', '')).body.tasks[0].promptSent).toBe(true);
  });

  it('sends the goal once, and only to an agent that is idle', async () => {
    let status: 'waiting' | 'working' | 'idle' = 'waiting';
    const call = app(false, { statusOf: () => status });
    const { id } = (await call('POST', '', NEW)).body;
    await call('POST', `/${id}/start`);
    expect(await call('POST', `/${id}/send`)).toMatchObject({ code: 409, body: { error: expect.stringMatching(/asking something/) } });
    status = 'working';
    expect((await call('POST', `/${id}/send`)).code).toBe(409);
    expect(written).toEqual([]);
    status = 'idle';
    const twice = await Promise.all([call('POST', `/${id}/send`), call('POST', `/${id}/send`)]);
    expect(twice.map((r) => r.code).sort()).toEqual([200, 409]);
    expect((await call('POST', `/${id}/send`)).code).toBe(409);
    expect(written).toHaveLength(2); // the text and Enter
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

  it('a model is checked against the agent, reaches every launch, and can be cleared', async () => {
    const call = app();
    expect((await call('POST', '', { ...NEW, model: 'gpt-a' })).code).toBe(400);
    const { id, model } = (await call('POST', '', { ...NEW, model: 'haiku' })).body;
    expect(model).toBe('haiku');
    await call('POST', `/${id}/start`);
    live = [];
    await call('PATCH', `/${id}`, { goal: 'Other' });
    await call('POST', `/${id}/start`);
    expect(start.mock.calls.map(([o]) => o.model)).toEqual(['haiku', 'haiku']);
    expect(start.mock.calls[0][0].noSubagents).toBeFalsy();
    expect((await call('PATCH', `/${id}`, { model: 'nope' })).code).toBe(400);
    expect((await call('PATCH', `/${id}`, { model: 3 })).code).toBe(400);
    expect((await call('PATCH', `/${id}`, { model: '' })).body).not.toHaveProperty('model');
  });

  it('changing the agent checks the model against the new one, or drops the old model', async () => {
    const checkModel = vi.fn(async (provider: string, model: string) => {
      if (!model.startsWith(provider)) throw new Error('no such model');
    });
    const call = app(true, { checkModel, isProvider: async () => true });
    const { id } = (await call('POST', '', { ...NEW, model: 'claude-1' })).body;
    expect((await call('PATCH', `/${id}`, { provider: 'claude' })).body.model).toBe('claude-1');
    expect((await call('PATCH', `/${id}`, { provider: 'codex', model: 'claude-1' })).code).toBe(400);
    expect((await call('PATCH', `/${id}`, { provider: 'codex', model: 'codex-1' })).body.model).toBe('codex-1');
    expect((await call('PATCH', `/${id}`, { provider: 'claude' })).body).not.toHaveProperty('model');
  });

  it('a run’s task is refused without a model, and launched without subagents', async () => {
    const call = app();
    const { id } = (await call('POST', '', NEW)).body;
    await updateTask(id, { runId: 'r', role: 'builder' });
    expect(await call('POST', `/${id}/start`)).toMatchObject({ code: 409, body: { error: expect.stringMatching(/model/) } });
    expect(start).not.toHaveBeenCalled();
    await call('PATCH', `/${id}`, { model: 'haiku' });
    expect((await call('POST', `/${id}/start`)).code).toBe(200);
    expect(start.mock.calls[0][0]).toMatchObject({ model: 'haiku', noSubagents: true });
  });

  it('a queued run task that lost its model says why instead of waiting forever', async () => {
    const call = app();
    const first = (await call('POST', '', NEW)).body.id;
    const { id } = (await call('POST', '', { ...NEW, after: [first], model: 'haiku' })).body;
    await updateTask(id, { runId: 'r', role: 'builder' });
    expect((await call('POST', `/${id}/start`)).body).toEqual({ queued: true });
    await call('PATCH', `/${id}`, { model: '' });
    await call('PATCH', `/${first}`, { state: 'done' });
    await vi.waitFor(async () => {
      const task = (await call('GET', '')).body.tasks.find((t: { id: string }) => t.id === id);
      expect(task).toMatchObject({ state: 'todo', reviewNote: expect.stringMatching(/model/) });
      expect(task).not.toHaveProperty('queued');
    });
  });

  it('nobody changes the tasks of an active run behind its back', async () => {
    let run: object | null = null;
    const call = app(true, { activeRun: (async () => run) as unknown as TaskRouteDeps['activeRun'] });
    const add = async (patch: object) => {
      const { id } = (await call('POST', '', { ...NEW, model: 'haiku' })).body;
      await updateTask(id, { runId: 'r', role: 'builder', ...patch });
      return id as string;
    };
    const todo = await add({});
    const working = await add({ state: 'started' });
    const merged = await add({ state: 'done', merged: true });
    const suggested = await add({ fromLead: true, queued: true }); // by the lead, not in the plan
    const other = (await call('POST', '', NEW)).body.id; // not part of the run
    const tasks = async () => (await call('GET', '')).body.tasks;
    run = { id: 'r', taskIds: { a: todo, b: working, c: merged }, spec: { agents: [] } };

    const before = await tasks();
    const edits = [{ goal: 'x' }, { checks: [] }, { provider: 'claude' }, { model: '' }, { owns: ['a'] }, { after: [] }, { state: 'done' }, { state: 'open' }];
    for (const id of [todo, working, merged]) {
      for (const edit of edits) {
        expect(await call('PATCH', `/${id}`, edit)).toMatchObject({ code: 409, body: { error: expect.stringMatching(/part of a run/) } });
      }
      expect((await call('DELETE', `/${id}`)).code).toBe(409);
    }
    expect((await call('PATCH', `/${suggested}`, { model: '' })).code).toBe(409);
    expect((await call('POST', `/${merged}/start`)).code).toBe(409);
    expect(await tasks()).toEqual(before);

    expect((await call('PATCH', `/${suggested}`, { queued: false })).body).not.toHaveProperty('queued');
    expect((await call('POST', `/${working}/start`)).code).toBe(200); // its terminal was closed
    expect((await call('DELETE', `/${suggested}`)).code).toBe(200); // declined
    expect((await call('PATCH', `/${other}`, { state: 'done' })).code).toBe(200);

    run = null; // stopped, or its branch is finished
    expect((await call('PATCH', `/${merged}`, { state: 'open' })).code).toBe(200);
    for (const id of [todo, working, merged]) expect((await call('DELETE', `/${id}`)).code).toBe(200);
    expect((await tasks()).map((t: { id: string }) => t.id)).toEqual([other]);
  });

  it('sending the goal by hand gives exactly the prompt the starter would', async () => {
    const activeRun = (async () => ({ id: 'r', taskIds: {}, spec: { agents: [] } })) as unknown as TaskRouteDeps['activeRun'];
    const call = app(false, { activeRun });
    await approvePlan('p', dir, { contract: 'Goal: the run' });
    await saveRun({
      id: 'r', projectId: 'p', status: 'running', instructions: 'Use port 1',
      commands: [{ id: 'c1', name: 'login works', proves: 'x' }], decisions: [],
    } as unknown as Run);
    for (const runId of [undefined, 'r']) {
      const { id } = (await call('POST', '', { ...NEW, model: 'haiku' })).body;
      await updateTask(id, { runId, role: runId ? 'harness' : undefined });
      await call('POST', `/${id}/start`);
      written = [];
      await call('POST', `/${id}/send`);
      const { firstPrompt } = start.mock.lastCall![0];
      expect(written[0]).toBe(`\u001b[200~${firstPrompt}\u001b[201~`);
      for (const part of ['Goal: the run', 'c1: login works', 'Use port 1']) expect(firstPrompt.includes(part)).toBe(!!runId);
    }
  });

  it('lists for a plan and its run which scripts of the project no check runs', async () => {
    const models = { builder: { provider: 'claude', model: 'haiku' }, reviewer: { provider: 'claude', model: 'haiku' } };
    const agents = [{ key: 'a', role: 'builder', name: 'A', goal: 'g', checks: [], owns: ['src'], after: [] }];
    const checks = [{ id: 'c', name: 'c', proves: 'x', command: 'npm run lint' }];
    const spec = { why: 'one part', models, checks, agents, reviewers: [], atOnce: 1, repairRounds: 2 };
    await proposePlan('p', dir, { contract: 'Goal: x', branch: 'feature/x', spec }, { checkModel: async () => {} });
    let status = 'ready';
    const runs = async () => [{ id: 'r', status, dir, commands: [{ ...checks[0], command: 'npm run build' }] }] as unknown as Run[];
    const shown = async () => {
      const { plans, runs: all } = (await app(true, { listRuns: runs })('GET', '')).body;
      return [plans[0].notChecked, all[0].notChecked];
    };
    expect(await shown()).toEqual([undefined, undefined]); // no package.json: nothing is known
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'next build', lint: 'eslint' } }));
    expect(await shown()).toEqual([['npm run build'], ['npm run lint']]);
    status = 'stopped';
    expect(await shown()).toEqual([['npm run build'], undefined]);
  });

  it('asks git once in 5 seconds where a reviewed worktree is, and again for a new review', async () => {
    let commit = 'c1';
    const readHead = vi.fn(async () => {
      if (commit === 'broken') throw new Error('git');
      return { commit, dirty: false };
    });
    const call = app(true, { readHead });
    const { id } = (await call('POST', '', NEW)).body;
    const reviewed = (c: string) => updateTask(id, { state: 'started', dir: '/wt/1', review: { commit: c, verdict: 'pass', checks: [], defects: [] } as never });
    const stale = async () => (await call('GET', '')).body.tasks[0].reviewStale;
    await reviewed('c1');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(await Promise.all([stale(), stale(), stale()])).toEqual([false, false, false]);
      expect(await stale()).toBe(false);
      expect(readHead).toHaveBeenCalledTimes(1);
      commit = 'c2';
      await reviewed('c2');
      expect(await stale()).toBe(false);
      commit = 'broken';
      vi.setSystemTime(Date.now() + 5001);
      expect(await stale()).toBe(true);
      commit = 'c2'; // a failure is not kept
      expect(await stale()).toBe(false);
      expect(readHead).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says for an agent that is out of reviews whether its findings can be accepted, and why not', async () => {
    const { id } = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', runId: 'r' });
    let head = { commit: 'c1', dirty: false };
    const run = (over: object = {}, status = 'blocked') =>
      ({ id: 'r', status, taskIds: { a: id }, agents: { a: { phase: 'working', attempts: 3, stuck: 'x', ...over } } }) as unknown as Run;
    const shown = async (now: Run, review: object = {}) => {
      const saved = { commit: 'c1', verdict: 'defects', checks: [{ text: 'works', result: 'met', evidence: '' }], defects: ['slow'], ...review };
      await updateTask(id, { state: 'started', dir: '/wt/1', review: saved as never });
      const call = app(true, { listRuns: async () => [now], readHead: async () => head });
      return (await call('GET', '')).body.tasks.find((t: { id: string }) => t.id === id).acceptReview;
    };
    expect(await shown(run())).toEqual({ ok: true });
    // Not the question now.
    for (const now of [run({ attempts: 2 }), run({ stuck: undefined }), run({ phase: 'merging' }), run({}, 'running')]) expect(await shown(now)).toBeUndefined();
    expect(await shown(run(), { verdict: 'pass', defects: [] })).toBeUndefined();
    const no = (why: RegExp) => ({ ok: false, why: expect.stringMatching(why) });
    expect(await shown(run(), { checks: [{ text: 'works', result: 'unverified', evidence: '' }] })).toEqual(no(/did not confirm: works/));
    expect(await shown(run(), { outside: ['lib/x'] })).toEqual(no(/other agents.*lib\/x/));
    expect(await shown(run(), { defects: ['lib/x - changed, but this task may not change it'] })).toEqual(no(/other agents.*lib\/x$/)); // an old one
    head = { commit: 'c2', dirty: false };
    expect(await shown(run())).toEqual(no(/changed after that review/));
  });

  it('lists the models of each agent, and which agents can lead', async () => {
    const { body } = await app()('GET', '/api/models');
    expect(body.models.claude).toContainEqual({ id: 'haiku', label: 'Haiku' });
    expect(body.canLead).toEqual(['claude']);
  });

  it('starts the lead on the chosen model, never with subagents, and remembers the model', async () => {
    const call = app();
    expect((await call('POST', '/api/leads', { projectId: 'p', model: 'nope' })).code).toBe(400);
    expect(start).not.toHaveBeenCalled();
    start.mockResolvedValue({ ptyId: 'l', sessionId: 's' });
    expect((await call('POST', '/api/leads', { projectId: 'p', model: 'haiku' })).code).toBe(200);
    expect(start.mock.calls[0][0]).toMatchObject({ model: 'haiku', noSubagents: true });
    expect(await listLeads()).toMatchObject([{ sessionId: 's', model: 'haiku' }]);
    await call('POST', '/api/leads', { projectId: 'p' });
    expect(start.mock.calls[1][0].noSubagents).toBe(true);
    expect((await listLeads())[0].model).toBeUndefined();
  });

  it('reopens a closed lead on its own session, folder and model, and shows it with its model', async () => {
    _resetLedgerForTest();
    const call = app(true, {
      listRuns: async () => [{ id: 'r' }] as never,
      promote: { terminals: { list: async () => [], kill: async () => {} } },
    });
    const resume = () => call('POST', '/api/leads', { projectId: 'p', resume: true });
    expect(await resume()).toMatchObject({ code: 409, body: { error: expect.stringMatching(/no lead/) } });
    await saveLead({ token: 't', projectId: 'p', sessionId: 's', model: 'haiku', provider: 'claude', cwd: dir });
    expect((await resume()).code).toBe(200);
    expect(start.mock.calls).toEqual([
      [{ projectPath: dir, provider: 'claude', resumeId: 's', leadToken: 't', model: 'haiku', noSubagents: true }],
    ]);
    expect(await listLeads()).toHaveLength(1);

    await addEntry({ ptyId: 'pty-1', tmuxName: null, provider: 'claude', cwd: dir, startedAt: 1, sessionId: 's', model: 'haiku' });
    expect(await resume()).toMatchObject({ code: 409, body: { error: expect.stringMatching(/already has/) } });
    expect((await call('GET', '')).body).toMatchObject({
      leads: [{ projectId: 'p', ptyId: 'pty-1', provider: 'claude', model: 'haiku' }],
      runs: [{ id: 'r' }],
    });
    live = [];
    await saveLead({ token: 't', projectId: 'p', sessionId: 's', cwd: join(dir, 'gone') });
    expect((await resume()).body.error).toMatch(/folder is gone/);
    expect(start).toHaveBeenCalledTimes(1);
    _resetLedgerForTest();
  });

  describe('a closed lead', () => {
    let ptys: { ptyId: string; cwd: string; alive: boolean; args?: string[] }[] | null;
    let run: { id: string; status: string } | null;
    let written: string[] | null; // sessions with a transcript, null = can't be read
    const lead = { token: 't', projectId: 'p', sessionId: 's', model: 'haiku', provider: 'claude' as const };
    const entry = { ptyId: 'l', tmuxName: null, provider: 'claude' as const, startedAt: 1, sessionId: 's' };
    const shown = { projectId: 'p', provider: 'claude', model: 'haiku', closed: true };
    const list = async () => (await app(true, over())('GET', '')).body.leads;
    const forget = (id = 'p') => app(true, over())('DELETE', `/api/leads/${id}`);
    const over = (): Partial<TaskRouteDeps> => ({
      activeRun: (async () => run) as unknown as TaskRouteDeps['activeRun'],
      promote: {
        terminals: {
          list: async () => {
            if (!ptys) throw new Error('no daemon');
            return ptys;
          },
          kill: async () => {},
        },
      },
    });

    beforeEach(async () => {
      _resetLedgerForTest();
      ptys = [];
      run = null;
      written = ['s'];
      const claude = (await getProviders()).find((p) => p.id === 'claude')!;
      vi.spyOn(claude as Required<typeof claude>, 'allSessionIds').mockImplementation(async () => {
        if (!written) throw new Error('unreadable');
        return new Set(written);
      });
      await saveLead({ ...lead, cwd: dir });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      _resetLedgerForTest();
    });

    it('is listed without a terminal, and a running one as before', async () => {
      expect(await list()).toEqual([shown]);
      await addEntry({ ...entry, cwd: dir, endedAt: 2 }); // a crash is closed too
      expect(await list()).toEqual([shown]);
      await addEntry({ ...entry, ptyId: 'l2', cwd: dir });
      live = [{ ptyId: 'l2', cwd: dir }];
      expect(await list()).toEqual([{ projectId: 'p', ptyId: 'l2', provider: 'claude', model: 'haiku' }]);
    });

    it('says when it can’t be reopened, or when nobody can tell', async () => {
      const no = [{ ...shown, reopen: 'no' }];
      const unknown = [{ ...shown, reopen: 'unknown' }];
      written = []; // it was never sent a message
      expect(await list()).toEqual(no);
      ptys = null; // so it may even be running
      expect(await list()).toEqual(unknown);
      ptys = [];
      written = null;
      expect(await list()).toEqual(unknown);
      written = ['s'];
      ptys = [{ ptyId: 'l', cwd: dir, alive: true, args: ['claude', '--resume', 's'] }];
      expect(await list()).toEqual(unknown);
      ptys = [];
      await saveLead({ ...lead, provider: 'codex', cwd: dir });
      expect(await list()).toEqual([{ ...no[0], provider: 'codex' }]);
      await saveLead({ ...lead, cwd: join(dir, 'gone') });
      expect(await list()).toEqual(no);
      await saveLead({ ...lead, cwd: dir });
      await saveLead({ ...lead, projectId: 'gone', cwd: dir });
      expect(await list()).toEqual([shown, { ...no[0], projectId: 'gone' }]);
    });

    it('is not reopened while its conversation is open in a terminal, or may be', async () => {
      const reopen = async () => app(true, over())('POST', '/api/leads', { projectId: 'p', resume: true });
      ptys = [{ ptyId: 'l', cwd: dir, alive: true, args: ['claude', '--resume', 's'] }]; // after a /clear
      expect(await reopen()).toMatchObject({ code: 409, body: { error: expect.stringMatching(/still open/) } });
      ptys = null;
      expect((await reopen()).code).toBe(503);
      expect(start).not.toHaveBeenCalled();
      ptys = [];
      expect((await reopen()).code).toBe(200);
    });

    it('is forgotten only when it is closed and no run needs it', async () => {
      const refused = async (code: number, why: RegExp) => {
        expect(await forget()).toMatchObject({ code, body: { error: expect.stringMatching(why) } });
        expect(await listLeads()).toHaveLength(1);
      };
      for (const status of ['paused', 'ready']) {
        run = { id: 'r', status };
        await refused(409, /run/);
      }
      run = null;
      ptys = null;
      await refused(503, /could not check/);
      ptys = [{ ptyId: 'l', cwd: dir, alive: true }];
      await addEntry({ ...entry, cwd: dir });
      await refused(409, /still running/);
      ptys = [];
      await saveLead({ ...lead, token: 'other', projectId: 'q' });
      expect((await forget()).code).toBe(200);
      expect(await listLeads()).toMatchObject([{ projectId: 'q' }]);
      expect((await forget()).code).toBe(404);
    });
  });

  it('approves no plan while another server manages the runs', async () => {
    const onPlanApproved = vi.fn(async () => {});
    const f = Fastify();
    await f.register(taskRoutes, { resolveRepo: async () => dir, whyNot: () => 'Another server', onPlanApproved });
    const r = await f.inject({ method: 'PUT', url: '/api/plans', payload: { projectId: 'p', contract: 'x' } });
    expect([r.statusCode, r.json()]).toEqual([409, { error: 'Another server' }]);
    expect((await f.inject({ url: '/api/tasks' })).json().plans).toEqual([]);
    expect(onPlanApproved).not.toHaveBeenCalled();
  });

  it('approving a plan with agents starts its run once, also on a double click', async () => {
    const repo = join(dir, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
    let run: { id: string } | null = null;
    const onPlanApproved = vi.fn(async () => void (run = { id: 'r' }));
    const call = app(true, {
      resolveRepo: async () => repo,
      onPlanApproved,
      activeRun: (async () => run && { ...run, spec, taskIds: {} }) as unknown as TaskRouteDeps['activeRun'],
    });
    const model = { provider: 'claude', model: 'haiku' };
    const spec = {
      why: 'w', models: { builder: model, reviewer: model }, checks: [{ id: 'c', name: 'n', proves: 'p' }], atOnce: 1,
      agents: [{ key: 'a', role: 'builder', name: 'A', goal: 'g', owns: ['a'] }],
    };
    const plan = { projectId: 'p', contract: 'Goal', branch: 'feature/x', spec };
    onPlanApproved.mockRejectedValueOnce(new Error('boom'));
    expect(await call('PUT', '/api/plans', plan)).toMatchObject({ code: 500, body: { error: expect.stringMatching(/approved.*boom/) } });
    const codes = (await Promise.all([call('PUT', '/api/plans', plan), call('PUT', '/api/plans', plan)])).map((r) => r.code);
    expect(codes.sort()).toEqual([200, 409]);
    expect((await call('PUT', '/api/plans', plan)).code).toBe(200);
    expect(onPlanApproved).toHaveBeenCalledTimes(2); // the failed one and one more
    await call('PUT', '/api/plans', { ...plan, contract: 'Goal 2' }); // a changed plan is a new approval
    expect(onPlanApproved).toHaveBeenCalledTimes(3);
    expect((await call('GET', '')).body.plans[0].spec.why).toBe('w');
  }, 30_000);
});

describe('POST /api/leads/promote', () => {
  type Pty = { ptyId: string; cwd: string; alive: boolean; args?: string[] };
  let ptys: Pty[];
  let log: string[];
  let status: string;
  let at: { projectId?: string; sessionId?: string };
  let quits: number; // how many launches close again at once
  let dep: Partial<PromoteDeps>;

  beforeEach(async () => {
    _resetLedgerForTest();
    ptys = [{ ptyId: 'chat', cwd: '/repo', alive: true, args: ['claude'] }];
    log = [];
    status = 'idle';
    at = { projectId: 'p', sessionId: 'sess' };
    quits = 0;
    await addEntry({ ptyId: 'chat', tmuxName: null, provider: 'claude', cwd: '/repo', startedAt: 1, sessionId: 'sess', model: 'sonnet' });
    dep = {
      terminals: {
        list: async () => ptys,
        kill: async (id) => {
          log.push(`kill ${id}, lead ${(await listLeads())[0]?.sessionId}`);
          setTimeout(() => ptys.forEach((p) => p.ptyId === id && (p.alive = false)), 20);
        },
      },
      statusOf: (() => status) as PromoteDeps['statusOf'],
      resolveSession: async () => at,
      startSession: (async (o: { resumeId: string; leadToken?: string; model?: string; noSubagents?: boolean }) => {
        const open = ptys.filter((p) => p.alive).length;
        log.push(`resume ${o.resumeId} ${o.leadToken ? 'lead' : 'plain'} ${o.model} ${!!o.noSubagents}, ${open} open`);
        const ptyId = `new-${ptys.length}`;
        ptys.push({ ptyId, cwd: '/repo', alive: quits-- <= 0, args: [`--resume=${o.resumeId}`] });
        return { ptyId, tabMeta: {} };
      }) as unknown as PromoteDeps['startSession'],
      pollMs: 2, endMs: 200, settleMs: 20,
    };
  });
  afterEach(() => _resetLedgerForTest());

  const promote = (body: object = {}, over: Partial<TaskRouteDeps> = {}) =>
    app(true, { ...over, promote: dep })('POST', '/api/leads/promote', { projectId: 'p', ptyId: 'chat', ...body });
  const untouched = async () => {
    expect(log).toEqual([]);
    expect(ptys[0].alive).toBe(true);
    expect(await listLeads()).toEqual([]);
  };

  it('saves the lead, ends the old terminal, and only then resumes the session with the tools', async () => {
    expect(await promote()).toMatchObject({ code: 200, body: { ptyId: 'new-1' } });
    expect((await readEntries()).some((e) => e.ptyId === 'chat')).toBe(false); // or its exit could restore it as a crash
    expect(log).toEqual(['kill chat, lead sess', 'resume sess lead sonnet true, 0 open']);
    expect(await listLeads()).toMatchObject([{ projectId: 'p', sessionId: 'sess', model: 'sonnet' }]);
  });

  it('is not confused by a crashed chat that had the same terminal id', async () => {
    const [chat] = await readEntries();
    const crashed = { ...chat, sessionId: 'old', model: 'opus', startedAt: 0, endedAt: 5 };
    await removeByPtyId('chat');
    await addEntry(crashed);
    expect((await promote()).body.error).toMatch(/did not start this chat/);
    await untouched();
    await addEntry(chat);
    expect((await promote()).code).toBe(200);
    expect(log[1]).toBe('resume sess lead sonnet true, 0 open');
    expect(await readEntries()).toEqual([crashed]); // still restored at the next start
  });

  it('uses the model the user picked, and refuses an unknown one', async () => {
    expect((await promote({ model: 'nope' })).code).toBe(400);
    await untouched();
    await promote({ model: 'haiku' });
    expect(log[1]).toBe('resume sess lead haiku true, 0 open');
  });

  it('refuses before touching anything', async () => {
    for (const s of ['working', 'waiting']) {
      status = s;
      expect((await promote()).code).toBe(409);
      await untouched();
    }
    status = 'idle';
    const run = (async () => ({ id: 'r' })) as unknown as TaskRouteDeps['activeRun'];
    expect((await promote({}, { activeRun: run })).body.error).toMatch(/run is active/);
    const ready = (async () => ({ id: 'r', status: 'ready' })) as unknown as TaskRouteDeps['activeRun'];
    expect((await promote({ ptyId: 'other' }, { activeRun: ready })).body.error).toMatch(/not a running agent/); // past the run
    expect((await promote({ ptyId: 'other' })).code).toBe(409);
    expect((await promote({ projectId: 'nope' })).code).toBe(404);
    at = { projectId: 'q', sessionId: 'sess' };
    expect((await promote()).body.error).toMatch(/another project/);
    at = { projectId: 'p' };
    expect((await promote()).body.error).toMatch(/Send it a message first/);
    at = { projectId: 'p', sessionId: 'sess' };
    ptys.push({ ptyId: 'twin', cwd: '/elsewhere', alive: true, args: ['claude', '--resume=sess'] });
    expect((await promote()).body.error).toMatch(/another terminal/);
    ptys.pop();
    dep.hasLiveLead = async () => true;
    expect((await promote()).body.error).toMatch(/already has a lead/);
    delete dep.hasLiveLead;
    await addScratch('chat', { ownerPtyId: 'x', ownerTmuxName: null, cwd: '/repo', createdAt: 1 });
    expect((await promote()).body.error).toMatch(/not a running agent/);
    await untouched();
  });

  it('a kind of agent that cannot lead is refused', async () => {
    await updateEntry('chat', { provider: 'codex' });
    expect((await promote()).code).toBe(409);
    await untouched();
  });

  it('reopens the chat as it was when the lead closes at once, and gives the old lead its place back', async () => {
    await saveLead({ token: 'old', projectId: 'p', sessionId: 'before' });
    quits = 1;
    const { code, body } = await promote({ model: 'haiku' });
    expect(code).toBe(200);
    expect(body).toMatchObject({ ptyId: 'new-2', error: expect.stringMatching(/reopened as it was/) });
    expect(log.slice(1)).toEqual(['resume sess lead haiku true, 0 open', 'resume sess plain sonnet false, 0 open']);
    expect(await listLeads()).toMatchObject([{ token: 'old' }]);
  });

  it('says how to find the chat when it cannot be reopened at all', async () => {
    quits = 2;
    const { code, body } = await promote();
    expect(code).toBe(500);
    expect(body).toMatchObject({ sessionId: 'sess', error: expect.stringMatching(/Open session sess from the session list/) });
    expect(await listLeads()).toEqual([]);
  });

  it('never resumes while the old terminal may still be open', async () => {
    dep.terminals = { ...dep.terminals!, kill: async () => void log.push('kill') };
    expect((await promote()).body).toMatchObject({ sessionId: 'sess', error: expect.stringMatching(/did not close/) });
    expect(log).toEqual(['kill']);
    // The daemon stops answering after the kill: silence is not proof that it ended.
    let asked = 0;
    dep.terminals = { kill: async () => {}, list: async () => (asked++ ? Promise.reject(new Error('down')) : ptys) };
    expect((await promote()).code).toBe(500);
    expect(log).toEqual(['kill']);
    expect(await listLeads()).toEqual([]);
  });

  it('does not open it twice when a failed launch may have opened it anyway', async () => {
    dep.startSession = (async () => {
      log.push('resume');
      ptys.push({ ptyId: 'ghost', cwd: '/repo', alive: true, args: ['claude', '--resume=sess'] });
      throw new Error('daemon connection closed');
    }) as unknown as PromoteDeps['startSession'];
    expect((await promote()).body).toMatchObject({ sessionId: 'sess' });
    expect(log.filter((l) => l === 'resume')).toHaveLength(1);
  });
});
