// /api/tasks/:id/details, /api/tasks/numbers, /api/lessons. Hermetic: tmp config dir, tmp transcript.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import taskRoutes, { type TaskRouteDeps } from '../../server/routes/tasks';
import { _resetTasksForTest, addTask, updateTask } from '../../server/lib/tasks';
import { _resetRunsForTest } from '../../server/lib/runs';
import { sessionResolver, type ResolverDeps } from '../../server/lib/agent-details';
import { _resetSessionStatsForTest, claudeSessionStats } from '../../server/lib/providers/claude-session-stats';

let dir: string;
let prev: string | undefined;
let transcript: string;

const line = (o: object) => JSON.stringify(o);
// Claude writes one line per content block, so message m1 repeats.
const FIXTURE = [
  line({ type: 'user', timestamp: '2026-07-01T10:00:00.000Z', message: { role: 'user', content: 'go' } }),
  line({ type: 'assistant', timestamp: '2026-07-01T10:00:05.000Z', message: { id: 'm1', role: 'assistant', usage: { output_tokens: 5 }, content: [{ type: 'text', text: 'ok' }] } }),
  line({ type: 'assistant', timestamp: '2026-07-01T10:00:06.000Z', message: { id: 'm1', role: 'assistant', usage: { output_tokens: 40 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a.ts' } }] } }),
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
      recent: [
        { at: Date.parse('2026-07-01T10:01:00.000Z'), name: 'Edit', summary: '' },
        { at: Date.parse('2026-07-01T10:00:07.000Z'), name: 'Read', summary: '' },
        { at: Date.parse('2026-07-01T10:00:06.000Z'), name: 'Read', summary: '/a.ts' },
      ],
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

describe('recent tool calls', () => {
  it('keeps the last 20, newest first, with one short field of the input', async () => {
    const call = (i: number, input: object) =>
      line({ type: 'assistant', message: { id: `m${i}`, role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input }] } });
    const calls = Array.from({ length: 24 }, (_, i) => call(i, { command: `echo ${i}`, description: 'x' }));
    calls.push(call(24, { command: `a\n${'b'.repeat(300)}` }), call(25, { content: 'a whole file' }));
    writeFileSync(transcript, calls.join('\n'));
    const { recent } = await claudeSessionStats(transcript);
    expect(recent).toHaveLength(20);
    expect(recent[0]).toEqual({ at: null, name: 'Bash', summary: '' });
    expect(recent[1].summary).toHaveLength(120);
    expect(recent[1].summary.startsWith('a bbb')).toBe(true);
    expect(recent[1].summary.endsWith('…')).toBe(true);
    expect(recent[2].summary).toBe('echo 23');
    expect(recent[19].summary).toBe('echo 6');
  });
});

describe('a growing transcript', () => {
  const call = (i: number, name = 'Read') =>
    line({ type: 'assistant', message: { id: `m${i}`, role: 'assistant', usage: { output_tokens: 10 }, content: [{ type: 'tool_use', id: `t${i}`, name, input: { file_path: `/é${i}` } }] } });

  it('is read once by calls that overlap', async () => {
    const first = claudeSessionStats(transcript);
    expect(claudeSessionStats(transcript)).toBe(first);
    await first;
    const later = claudeSessionStats(transcript);
    expect(later).not.toBe(first);
    await later;
  });

  it('is read only where it grew', async () => {
    writeFileSync(transcript, `${call(1)}\n`);
    expect((await claudeSessionStats(transcript)).toolCalls).toBe(1);
    const fd = openSync(transcript, 'r+'); // spoils what was counted: a second read of it would show
    writeSync(fd, 'x'.repeat(20), 0);
    closeSync(fd);
    appendFileSync(transcript, `${call(2)}\n`);
    expect(await claudeSessionStats(transcript)).toMatchObject({ toolCalls: 2, turns: 2, tokens: 20 });
  });

  it('counts a line split across reads once, even inside a character', async () => {
    const bytes = Buffer.from(call(2));
    const cutAt = bytes.indexOf(Buffer.from('é')) + 1;
    writeFileSync(transcript, `${call(1)}\n`);
    appendFileSync(transcript, bytes.subarray(0, cutAt));
    expect((await claudeSessionStats(transcript)).toolCalls).toBe(1);
    appendFileSync(transcript, bytes.subarray(cutAt)); // whole, but no newline yet
    expect((await claudeSessionStats(transcript)).recent[0].summary).toBe('/é2');
    appendFileSync(transcript, `\n${call(3)}`);
    expect(await claudeSessionStats(transcript)).toMatchObject({ toolCalls: 3, turns: 3 });
  });

  it('starts over when the file shrank or is another file', async () => {
    writeFileSync(transcript, `${call(1)}\n${call(2)}\n`);
    expect((await claudeSessionStats(transcript)).toolCalls).toBe(2);
    writeFileSync(transcript, `${call(3, 'Edit')}\n`);
    expect((await claudeSessionStats(transcript)).byTool).toEqual([{ name: 'Edit', count: 1 }]);
    const next = `${transcript}.new`;
    writeFileSync(next, `${call(4, 'Bash')}\n${call(5, 'Bash')}\n${call(6, 'Bash')}\n`);
    renameSync(next, transcript);
    expect((await claudeSessionStats(transcript)).byTool).toEqual([{ name: 'Bash', count: 3 }]);
  });
});

describe('secrets in recent tool calls', () => {
  const summary = async (command: string) => {
    _resetSessionStatsForTest();
    writeFileSync(transcript, line({ type: 'assistant', message: { id: 'm', role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } }));
    return (await claudeSessionStats(transcript)).recent[0].summary;
  };

  it.each([
    ['TOKEN=abc123 curl x', 'TOKEN=••• curl x'],
    ['DB_PASSWORD="two words" API_KEY=\'k k\' run', 'DB_PASSWORD=••• API_KEY=••• run'],
    ['cli --api-key=abc --client-secret abc --passwd "a b" -v', 'cli --api-key=••• --client-secret ••• --passwd ••• -v'],
    ['curl -H "Authorization: Bearer xyz.123" u', 'curl -H "Authorization: Bearer •••" u'],
    ['curl "https://x.test/?access_token=abc&page=2"', 'curl "https://x.test/?access_token=•••&page=2"'],
    ['echo sk-ant-abc123def456 ghp_abcdefgh1234', 'echo ••• •••'],
    ['echo github_pat_11ABCDE_xyz xoxb-1234-abcd AKIAABCDEFGHIJKLMNOP', 'echo ••• ••• •••'],
    ['NODE_ENV=test npm run task-runner --grep auth', 'NODE_ENV=test npm run task-runner --grep auth'],
    ['git log --author x GIT_AUTHOR_NAME=x OAUTH_CALLBACK_URL=x --authors=x', 'git log --author x GIT_AUTHOR_NAME=x OAUTH_CALLBACK_URL=x --authors=x'],
    ['AUTH_TOKEN=x PGPASSWORD=x cli --auth x --authToken=x', 'AUTH_TOKEN=••• PGPASSWORD=••• cli --auth ••• --authToken=•••'],
  ])('masks %s', async (command, shown) => {
    expect(await summary(command)).toBe(shown);
  });

  it('masks before cutting', async () => {
    expect(await summary(`${'a'.repeat(100)} sk-${'z'.repeat(60)}`)).toBe(`${'a'.repeat(100)} •••`);
  });
});

describe('finding the session of a task', () => {
  const task = { id: 't', dir: '/wt/x', provider: 'claude' } as Parameters<ReturnType<typeof sessionResolver>>[0];
  const entry = (over: object = {}) => ({ ptyId: 'pty-1', tmuxName: null, provider: 'claude' as const, cwd: '/wt/x', startedAt: 1, ...over });

  function setup() {
    const state = { entries: [] as ReturnType<typeof entry>[], found: {} as { projectId?: string; sessionId?: string }, now: 0, scans: 0 };
    const providers = async () => [{ id: 'claude', sessionStats: async () => null, scanProjects: async () => [{ id: 'proj', path: '/wt/x' }] }];
    const resolve = sessionResolver({
      entries: async () => state.entries,
      providers: providers as unknown as ResolverDeps['providers'],
      byCwd: async () => (state.scans++, state.found),
      now: () => state.now,
    });
    return { state, resolve };
  }

  it('takes the session of the ledger without listing the repo', async () => {
    const { state, resolve } = setup();
    state.entries = [entry({ sessionId: 's1' })];
    expect(await resolve(task)).toEqual({ projectId: 'proj', sessionId: 's1' });
    expect(state.scans).toBe(0);
  });

  it('remembers an answer until the agent or the folder changes', async () => {
    const { state, resolve } = setup();
    state.entries = [entry()];
    state.found = { projectId: 'proj', sessionId: 'old' };
    await resolve(task);
    state.now = 60_000;
    expect(await resolve(task)).toEqual({ projectId: 'proj', sessionId: 'old' });
    expect(state.scans).toBe(1);
    state.entries = [entry({ ptyId: 'pty-2', startedAt: 2 })];
    await resolve(task);
    await resolve({ ...task, dir: '/wt/y' });
    expect(state.scans).toBe(3);
  });

  it('remembers a miss only briefly', async () => {
    const { state, resolve } = setup();
    expect(await resolve(task)).toBeNull();
    state.found = { projectId: 'proj', sessionId: 's' };
    state.now = 9_000;
    expect(await resolve(task)).toBeNull();
    state.now = 10_000;
    expect(await resolve(task)).toEqual({ projectId: 'proj', sessionId: 's' });
    expect(state.scans).toBe(2);
  });
});

describe('GET /api/tasks/numbers', () => {
  it('keeps the reviews of a task whose agent has no transcript counts', async () => {
    const t = await make({ provider: 'codex' });
    await updateTask(t.id, { dir: '/wt/codex', review: review({ earlier: [{ commit: 'c1', problems: ['a'] }] }) });
    expect((await app()('/api/tasks/numbers')).body).toEqual({ [t.id]: { toolCalls: 0, sentBack: 2, uncounted: true } });
  });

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
    const at = join(dir, 'repo', '.seshmux');
    expect(body).toEqual({ text: '# Lessons\nuse small steps\n', path: join(at, 'lessons.md'), notes: null, notesPath: join(at, 'notes.md') });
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
