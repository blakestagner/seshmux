// What an agent's branch changed: details.work, /api/tasks/:id/diff, the count in numbers.
// Hermetic: a temp git repo with its own config.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import taskRoutes, { type TaskRouteDeps } from '../../server/routes/tasks';
import { _resetTasksForTest, addTask, updateTask } from '../../server/lib/tasks';
import { _resetRunsForTest } from '../../server/lib/runs';

let dir: string;
let repo: string;
let prev: string | undefined;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
const put = (name: string, text: string) => writeFileSync(join(repo, name), text);
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
};

function app() {
  const f = Fastify();
  f.register(taskRoutes, {
    resolveRepo: async () => repo,
    listLivePtys: async () => [],
    listRuns: async () => [],
    details: {
      resolveSession: async () => ({ projectId: 'p', sessionId: 's' }),
      statsOf: async () => ({ toolCalls: 1, turns: 1, tokens: null, byTool: [], startedAt: null, lastAt: null, recent: [] }),
    },
  } as unknown as TaskRouteDeps);
  return async (url: string) => {
    const r = await f.inject({ method: 'GET', url });
    return { code: r.statusCode, body: r.json() };
  };
}

async function make(over: object) {
  const t = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', model: undefined, name: undefined, runId: undefined, role: undefined, fromLead: undefined, owns: undefined, after: undefined });
  await updateTask(t.id, over);
  return t.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smx-work-'));
  repo = join(dir, 'repo');
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = dir;
  _resetTasksForTest();
  _resetRunsForTest();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  put('keep.txt', 'one\ntwo\n');
  put('old.txt', 'bye\n');
  commit('initial');
  git('branch', 'feature');
  git('checkout', '-q', '-b', 'agent/a', 'feature');
  put('keep.txt', 'one\nTWO\nthree\n');
  unlinkSync(join(repo, 'old.txt'));
  put('new file.txt', 'hi\n');
  commit('agent work');
  git('checkout', '-q', 'main');
});
afterEach(() => {
  _resetTasksForTest();
  _resetRunsForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const EXPECTED = [
  { path: 'keep.txt', added: 2, removed: 1, status: 'modified' },
  { path: 'new file.txt', added: 1, removed: 0, status: 'added' },
  { path: 'old.txt', added: 0, removed: 1, status: 'deleted' },
];
const work = async (id: string) => (await app()(`/api/tasks/${id}/details`)).body.work;

describe('what an agent changed', () => {
  it('lists added, modified and deleted files and the commits, without a worktree', async () => {
    const w = await work(await make({ branch: 'agent/a', base: 'feature' }));
    expect(w.files).toEqual(EXPECTED);
    expect(w).toMatchObject({ fileCount: 3, commitCount: 1 });
    expect(w.commits[0].subject).toBe('agent work');
  });

  it('starts from the task base, or from the default branch without one', async () => {
    git('checkout', '-q', 'feature');
    put('shared.txt', 's\n');
    commit('on feature');
    git('checkout', '-q', '-b', 'agent/b');
    put('b.txt', 'b\n');
    commit('b work');
    git('checkout', '-q', 'main');
    const names = async (over: object) => (await work(await make(over))).files.map((f: { path: string }) => f.path);
    expect(await names({ branch: 'agent/b', base: 'feature' })).toEqual(['b.txt']);
    expect(await names({ branch: 'agent/b' })).toEqual(['b.txt', 'shared.txt']);
  });

  it('still shows its own work after it was merged', async () => {
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-ff', '-m', 'merge a', 'agent/a');
    put('later.txt', 'x\n');
    commit('later');
    git('checkout', '-q', 'main');
    const w = await work(await make({ branch: 'agent/a', base: 'feature', merged: true }));
    expect(w.files).toEqual(EXPECTED);
    expect(w.commitCount).toBe(1);
  });

  it('still shows its work after a fast-forward merge', async () => {
    git('branch', '-f', 'feature', 'agent/a');
    const w = await work(await make({ branch: 'agent/a', base: 'feature' }));
    expect(w.files).toEqual(EXPECTED);
  });

  it('has nothing for a branch without commits', async () => {
    git('branch', 'agent/new', 'main');
    expect(await work(await make({ branch: 'agent/new' }))).toMatchObject({ files: [], commitCount: 0 });
  });

  it('says the branch is gone, and leaves a task without a branch out', async () => {
    expect(await work(await make({ branch: 'agent/none' }))).toMatchObject({ gone: true, files: [] });
    expect(await work(await make({}))).toBeUndefined();
  });

  it('gives the diff of one changed file and refuses any other path', async () => {
    const id = await make({ branch: 'agent/a', base: 'feature' });
    const ok = await app()(`/api/tasks/${id}/diff?path=${encodeURIComponent('new file.txt')}`);
    expect(ok.code).toBe(200);
    expect(ok.body.diff).toContain('+hi');
    expect(ok.body.diff).not.toContain('TWO');
    for (const path of ['../../etc/passwd', '--output=/tmp/x', ':(top)', '*', 'nope.txt', '']) {
      expect((await app()(`/api/tasks/${id}/diff?path=${encodeURIComponent(path)}`)).code).toBe(400);
    }
    expect((await app()(`/api/tasks/${id}/diff`)).code).toBe(400);
    expect((await app()('/api/tasks/nope/diff?path=keep.txt')).code).toBe(404);
  });

  it('caps a huge diff', async () => {
    git('checkout', '-q', '-b', 'agent/big', 'main');
    put('big.txt', `${'x'.repeat(100)}\n`.repeat(3000));
    commit('big');
    git('checkout', '-q', 'main');
    const id = await make({ branch: 'agent/big' });
    const { body } = await app()(`/api/tasks/${id}/diff?path=big.txt`);
    expect(body.truncated).toBe(true);
    expect(body.diff.length).toBeLessThanOrEqual(200 * 1024);
  });

  it('adds the file count to the card numbers', async () => {
    const id = await make({ branch: 'agent/a', base: 'feature', dir: repo });
    expect((await app()('/api/tasks/numbers')).body[id]).toEqual({ toolCalls: 1, sentBack: 0, files: 3 });
  });
});
