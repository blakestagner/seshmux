// Saved data that is there but can't be read, as with too many open files. Nothing may take it for empty.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

let failing: RegExp | null = null;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const guard = (file: unknown) => {
    if (failing?.test(String(file))) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  };
  return {
    ...actual,
    readFile: async (...a: Parameters<typeof actual.readFile>) => (guard(a[0]), actual.readFile(...a)),
    open: async (...a: Parameters<typeof actual.open>) => (guard(a[0]), actual.open(...a)),
  };
});

const { build, drive, approve, reaches, rig, run, taskOf } = await import('../helpers/run-rig');
const { listTasks, updateTask } = await import('../../server/lib/tasks');
const { createLeadTools } = await import('../../server/lib/lead-tools');
const { readSeshmuxFile } = await import('../../server/lib/git-stats');
const { onRouteError } = await import('../../server/lib/route-errors');
const { default: taskRoutes } = await import('../../server/routes/tasks');
const { default: runRoutes } = await import('../../server/routes/runs');
const ws = await import('../../server/lib/workspaces');

afterEach(() => {
  failing = null;
  vi.restoreAllMocks();
});
const cfg = (name: string) => join(rig.root, 'cfg', name);
const STORES = ['tasks.json', 'runs.json', 'plans.json'];
const saved = () => STORES.map((n) => readFileSync(cfg(n), 'utf8'));

describe('a run', () => {
  it.each(['tasks.json', 'runs.json', 'plans.json', 'contract.md'])('a tick that cannot read %s changes nothing, says so once, and the next one goes on', async (name) => {
    const { engine } = build();
    await approve();
    await engine.startRun('p');
    await engine.settled();
    const before = saved();
    const counts = [rig.started.length, rig.told.length];
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    failing = new RegExp(name.replace('.', '\\.') + '$');
    for (let i = 0; i < 4; i++) await engine.tick().then(engine.settled);
    expect(saved()).toEqual(before);
    expect([rig.started.length, rig.told.length]).toEqual(counts);
    expect(log.mock.calls.filter(([what]) => /runs could not be checked/.test(String(what)))).toHaveLength(1);
    failing = null;
    await drive(engine, reaches('ready'));
  }, 60_000);

  it('drops the result of a job that could not read, instead of blaming the agent', async () => {
    let failed = false;
    const { engine } = build({
      startTask: async () => {
        failed = true;
        failing = /tasks\.json$/;
        await listTasks();
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await approve();
    await engine.startRun('p');
    for (let i = 0; i < 6 && !failed; i++) await engine.tick();
    await engine.settled();
    failing = null;
    expect(failed).toBe(true);
    expect((await run()).agents.a).toMatchObject({ phase: 'todo' });
    expect((await run()).agents.a.stuck).toBeUndefined();
  }, 60_000);

  it('an invalid tasks.json stops it too, and stays as it is', async () => {
    const { engine } = build();
    await approve();
    await engine.startRun('p');
    await engine.settled();
    writeFileSync(cfg('tasks.json'), '{"tasks": [');
    const before = saved();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    await expect(updateTask('x', {})).rejects.toThrow(/not valid JSON.*Repair/);
    expect(saved()).toEqual(before);
  }, 60_000);

  it('a queued task stays queued', async () => {
    const { engine, starter } = build();
    await approve();
    await engine.startRun('p');
    await engine.settled();
    const { id } = await taskOf('a');
    await updateTask(id, { state: 'todo', queued: true, dir: undefined });
    rig.live = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failing = /plans\.json$/;
    await starter.advance();
    failing = null;
    expect((await taskOf('a')).queued).toBe(true);
    expect((await taskOf('a')).reviewNote).toBeUndefined();
  }, 60_000);
});

it('routes answer 503 with the reason, and write nothing', async () => {
  const { engine, starter } = build();
  await approve();
  const { id } = await engine.startRun('p');
  await engine.settled();
  const task = await taskOf('a');
  const f = Fastify();
  f.setErrorHandler(onRouteError);
  await f.register(taskRoutes, { resolveRepo: async () => rig.repo, listLivePtys: async () => rig.live, starter });
  await f.register(runRoutes, { engine });
  const before = saved();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const store of [/tasks\.json$/, /runs\.json$/]) {
    failing = store;
    const calls = store.test('tasks.json')
      ? ([['GET', '/api/tasks'], ['PATCH', `/api/tasks/${task.id}`], ['POST', `/api/tasks/${task.id}/start`], ['DELETE', `/api/tasks/${task.id}`]] as const)
      : ([['GET', '/api/tasks'], ['POST', `/api/runs/${id}/pause`]] as const);
    for (const [method, url] of calls) {
      const r = await f.inject({ method, url, payload: method === 'GET' ? undefined : {} });
      expect([r.statusCode, r.json().error], `${method} ${url}`).toEqual([503, expect.stringMatching(/can't read its saved data .*EMFILE/)]);
    }
  }
  failing = null;
  expect(saved()).toEqual(before);
  await f.close();
}, 60_000);

it('the lead hears that the data could not be read, not that it is no longer the lead', async () => {
  const handle = createLeadTools({} as never);
  mkdirSync(join(rig.root, 'cfg'), { recursive: true });
  failing = /leads\.json$/;
  await expect(handle({ token: 't', method: 'list_agents', params: {} })).rejects.toThrow(/can't read its saved data/);
});

it('worktree records survive, also a new worktree', async () => {
  const { dir } = await ws.create(rig.repo);
  const file = cfg('workspaces.json');
  const before = readFileSync(file, 'utf8');
  failing = /workspaces\.json$/;
  await expect(ws.create(rig.repo)).rejects.toThrow(/EMFILE/);
  await expect(ws.reconcile()).rejects.toThrow(/EMFILE/);
  failing = null;
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(existsSync(dir)).toBe(true);
});

it('the lessons file is not replaced by what little could be read', async () => {
  mkdirSync(join(rig.repo, '.seshmux'), { recursive: true });
  writeFileSync(join(rig.repo, '.seshmux', 'lessons.md'), 'old');
  failing = /lessons\.md$/;
  await expect(readSeshmuxFile(rig.repo, 'lessons.md')).rejects.toThrow(/EMFILE/);
});
