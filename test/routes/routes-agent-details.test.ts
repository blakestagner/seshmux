// /api/tasks/:id/details, /api/tasks/numbers, /api/lessons. Hermetic: tmp config dir, tmp transcript.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import taskRoutes, { type TaskRouteDeps } from '../../server/routes/tasks';
import { _resetTasksForTest, addTask, updateTask } from '../../server/lib/tasks';
import { _resetRunsForTest } from '../../server/lib/runs';
import { _resetSessionStatsForTest, claudeSessionStats } from '../../server/lib/store/session-stats';

let dir: string;
let prev: string | undefined;
let transcript: string;

const line = (o: object) => JSON.stringify(o);
// Claude writes one line per content block, so message m1 repeats.
const FIXTURE = [
  line({ type: 'user', timestamp: '2026-07-01T10:00:00.000Z', message: { role: 'user', content: 'go' } }),
  line({ type: 'assistant', timestamp: '2026-07-01T10:00:05.000Z', message: { id: 'm1', role: 'assistant', usage: { output_tokens: 5 }, content: [{ type: 'text', text: 'ok' }] } }),
  line({ type: 'assistant', timestamp: '2026-07-01T10:00:06.000Z', message: { id: 'm1', role: 'assistant', usage: { output_tokens: 40 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
  line({ type: 'assistant', timestamp: '2026-07-01T10:00:07.000Z', message: { id: 'm1', role: 'assistant', usage: { output_tokens: 40 }, content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] } }),
  'not json',
  line({ type: 'assistant', timestamp: '2026-07-01T10:01:00.000Z', message: { id: 'm2', role: 'assistant', usage: { output_tokens: 30 }, content: [{ type: 'tool_use', id: 't3', name: 'Edit', input: {} }] } }),
].join('\n');

const review = (over: object = {}) => ({
  commit: 'c3', provider: 'claude' as const, at: 300, attempt: 3, verdict: 'defects' as const, checks: [], defects: ['d3'], minor: ['m3'], ...over,
});

function app(over: Partial<TaskRouteDeps> = {}) {
  const f = Fastify();
  f.register(taskRoutes, {
    resolveRepo: async (id: string) => (id === 'p' ? join(dir, 'repo') : null),
    listLivePtys: async () => [],
    listRuns: async () => [],
    readHead: async () => {
      throw new Error('no git');
    },
    details: {
      resolveSession: async (t: { dir?: string }) => (t.dir === '/wt/has' ? { projectId: 'p', sessionId: 's' } : null),
      statsOf: async () => claudeSessionStats(transcript),
    },
    ...over,
  } as unknown as TaskRouteDeps);
  return async (url: string) => {
    const r = await f.inject({ method: 'GET', url });
    return { code: r.statusCode, body: r.json() };
  };
}
const make = (over: object = {}) =>
  addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', model: undefined, name: undefined, runId: undefined, role: undefined, fromLead: undefined, owns: undefined, after: undefined, ...over });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smx-details-'));
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = dir;
  _resetTasksForTest();
  _resetRunsForTest();
  _resetSessionStatsForTest();
  transcript = join(dir, 's.jsonl');
  writeFileSync(transcript, FIXTURE);
});
afterEach(() => {
  _resetTasksForTest();
  _resetRunsForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /api/tasks/:id/details', () => {
  it('counts tool calls, turns, tokens and tools from the transcript', async () => {
    const t = await make();
    await updateTask(t.id, { dir: '/wt/has' });
    const { code, body } = await app()(`/api/tasks/${t.id}/details`);
    expect(code).toBe(200);
    expect(body.stats).toEqual({
      toolCalls: 3,
      turns: 2,
      tokens: 70, // 40 (largest line of m1) + 30
      byTool: [{ name: 'Read', count: 2 }, { name: 'Edit', count: 1 }],
      startedAt: Date.parse('2026-07-01T10:00:00.000Z'),
      lastAt: Date.parse('2026-07-01T10:01:00.000Z'),
    });
    expect(body.reviews).toEqual([]);
    expect(body.sentBack).toBe(0);
  });

  it('has no stats for a task without a transcript', async () => {
    const t = await make();
    expect((await app()(`/api/tasks/${t.id}/details`)).body.stats).toBeNull();
  });

  it('is 404 for an unknown task', async () => {
    expect((await app()('/api/tasks/nope/details')).code).toBe(404);
  });

  it('lists earlier rounds and the current review, oldest first, and counts those that sent it back', async () => {
    const t = await make();
    await updateTask(t.id, {
      review: review({ earlier: [{ commit: 'c1', problems: ['a', 'b'] }, { commit: 'c2', problems: ['c'], answer: 'no' }] }),
    });
    const { body } = await app()(`/api/tasks/${t.id}/details`);
    expect(body.reviews).toEqual([
      { attempt: 1, verdict: 'defects', problems: ['a', 'b'] },
      { attempt: 2, verdict: 'defects', problems: ['c'] },
      { attempt: 3, at: 300, verdict: 'defects', problems: ['d3', 'm3'] },
    ]);
    expect(body.sentBack).toBe(3);
    await updateTask(t.id, { review: review({ verdict: 'pass', defects: [], minor: [], earlier: [{ commit: 'c1', problems: ['a'] }] }) });
    const after = (await app()(`/api/tasks/${t.id}/details`)).body;
    expect(after.sentBack).toBe(1);
    expect(after.reviews.at(-1)).toMatchObject({ verdict: 'pass', problems: [] });
  });

  it('gives its place in a run, with the name of the agent it waits for', async () => {
    const t = await make({ runId: 'r1', role: 'builder' });
    const run = {
      id: 'r1',
      taskIds: { a: t.id },
      spec: { agents: [{ key: 'a', name: 'Alpha', role: 'builder' }, { key: 'b', name: 'Beta', role: 'builder' }] },
      agents: { a: { phase: 'blocked', attempts: 2, stuck: 'needs a file', waitsFor: { agent: 'b', told: 'x' } } },
    };
    const { body } = await app({ listRuns: async () => [run] } as never)(`/api/tasks/${t.id}/details`);
    expect(body.run).toEqual({ role: 'builder', phase: 'blocked', attempts: 2, stuck: 'needs a file', waitsFor: 'Beta' });
  });

  it('leaves out a report that is missing', async () => {
    const t = await make();
    await updateTask(t.id, { dir: join(dir, 'none') });
    expect((await app()(`/api/tasks/${t.id}/details`)).body.report).toBeUndefined();
  });
});

describe('GET /api/tasks/numbers', () => {
  it('has the numbers of tasks with a transcript only, and is not taken for a task id', async () => {
    const a = await make();
    const b = await make();
    await updateTask(a.id, { dir: '/wt/has', review: review({ earlier: [{ commit: 'c1', problems: ['a'] }] }) });
    await updateTask(b.id, { dir: '/wt/none' });
    const { code, body } = await app()('/api/tasks/numbers');
    expect(code).toBe(200);
    expect(body).toEqual({ [a.id]: { toolCalls: 3, sentBack: 2 } });
  });

  it('survives a task whose transcript cannot be read', async () => {
    const a = await make();
    await updateTask(a.id, { dir: '/wt/has' });
    const call = app({
      details: {
        resolveSession: async () => ({ projectId: 'p', sessionId: 's' }),
        statsOf: async () => {
          throw new Error('gone');
        },
      },
    } as never);
    expect((await call('/api/tasks/numbers')).body).toEqual({});
  });
});

describe('GET /api/lessons', () => {
  it('reads .seshmux/lessons.md of the project folder', async () => {
    mkdirSync(join(dir, 'repo', '.seshmux'), { recursive: true });
    writeFileSync(join(dir, 'repo', '.seshmux', 'lessons.md'), '# Lessons\nuse small steps\n');
    const { code, body } = await app()('/api/lessons?project=p');
    expect(code).toBe(200);
    expect(body).toEqual({ text: '# Lessons\nuse small steps\n', path: join(dir, 'repo', '.seshmux', 'lessons.md') });
  });

  it('has null text when there is no file, and caps a huge one', async () => {
    mkdirSync(join(dir, 'repo'), { recursive: true });
    expect((await app()('/api/lessons?project=p')).body.text).toBeNull();
    mkdirSync(join(dir, 'repo', '.seshmux'), { recursive: true });
    writeFileSync(join(dir, 'repo', '.seshmux', 'lessons.md'), 'x'.repeat(300_000));
    expect((await app()('/api/lessons?project=p')).body.text).toHaveLength(200_000);
  });

  it('is 400 without a project and 404 for an unknown one', async () => {
    expect((await app()('/api/lessons')).code).toBe(400);
    expect((await app()('/api/lessons?project=../x')).code).toBe(404);
  });
});
