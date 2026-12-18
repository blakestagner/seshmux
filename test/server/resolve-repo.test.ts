// Project id -> folder, on real folders. Only the transcripts and the ledger are fake.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const H = vi.hoisted(() => ({ scanned: [] as { id: string; path: string }[] }));
vi.mock('../../server/lib/providers/types', async (orig) => ({
  ...(await orig<typeof import('../../server/lib/providers/types')>()),
  getProviders: async () => [{ id: 'claude', scanProjects: async () => H.scanned, listSessions: async () => [] }],
}));

import { _resetLedgerForTest, addEntry, readEntries, removeByPtyId } from '../../server/lib/live-ledger';
import { defaultResolveRepo as resolve } from '../../server/lib/resolve-repo';
import { decodeProjectDir, encodeProjectId } from '../../server/lib/store/scan';
import taskRoutes from '../../server/routes/tasks';
import { listTasks } from '../../server/lib/tasks';

let root: string;
const make = (...names: string[]) => {
  const dir = join(root, ...names);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const opened = (cwd: string, over = {}) =>
  addEntry({ ptyId: cwd, tmuxName: null, provider: 'claude', cwd, startedAt: 1, ...over });

beforeEach(() => {
  H.scanned = [];
  _resetLedgerForTest();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'smx-resolve-')));
});
afterEach(async () => {
  for (const e of await readEntries()) await removeByPtyId(e.ptyId);
  rmSync(root, { recursive: true, force: true });
});

it('finds a folder without transcripts, whatever characters its name has', async () => {
  make('tiny'); // the start of a wrong way
  for (const name of ['tiny-site', 'site.v2', 'my_app', '.hidden', 'two words', 'a--b']) {
    const dir = make(name, 'in-side');
    expect(await resolve(encodeProjectId(dir))).toBe(dir);
    expect(await resolve(encodeProjectId(join(root, name)))).toBe(join(root, name));
  }
});

it('returns null when two folders fit, or none', async () => {
  const id = encodeProjectId(join(root, 'a-b'));
  expect(await resolve(id)).toBeNull();
  const nested = make('a', 'b');
  expect(await resolve(id)).toBe(nested);
  rmSync(nested, { recursive: true }); // a hit is remembered only while it is there
  expect(await resolve(id)).toBeNull();
  make('a-b');
  make('a', 'b');
  make('c.d');
  make('c_d');
  for (const name of ['a-b', 'c.d', 'missing']) expect(await resolve(encodeProjectId(join(root, name)))).toBeNull();
  for (const bad of ['', '-', 'demo', 'C--', '..', '/etc']) expect(await resolve(bad)).toBeNull();
});

it('a link to the same folder is not a second one', async () => {
  const dir = make('l', 'x');
  symlinkSync(dir, join(root, 'l-x'), 'junction');
  expect(realpathSync((await resolve(encodeProjectId(dir)))!)).toBe(realpathSync(dir));
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('returns null when a folder that fits can’t be read', async () => {
  make('a-b');
  chmodSync(make('a'), 0o000);
  try {
    expect(await resolve(encodeProjectId(join(root, 'a-b')))).toBeNull();
  } finally {
    chmodSync(join(root, 'a'), 0o700);
  }
});

it('a folder an agent was opened in settles it, also from a worktree or after a crash', async () => {
  const dashed = make('a-b');
  const nested = make('a', 'b');
  const id = encodeProjectId(dashed);
  await opened(make('a-b', '.claude', 'worktrees', 'w'), { endedAt: 2 });
  expect(await resolve(id)).toBe(dashed);
  await opened(nested);
  expect(await resolve(id)).toBeNull(); // both were opened
});

it('takes the recorded folder from a transcript, and no other one when that is gone', async () => {
  const dashed = make('a-b');
  const nested = make('a', 'b');
  const id = encodeProjectId(dashed);
  H.scanned = [{ id, path: dashed }];
  expect(await resolve(id)).toBe(dashed);
  rmSync(dashed, { recursive: true });
  expect(await resolve(id)).toBeNull(); // not a/b, which is another project
  H.scanned = [{ id, path: join(root, 'gone', 'by', 'decoding') }];
  expect(await resolve(id)).toBeNull();
  expect(nested).toBeTruthy();
});

it.skipIf(process.platform === 'win32')('a transcript without a folder says nothing, so the disk decides', async () => {
  const dir = make('tiny-site');
  const id = encodeProjectId(dir);
  H.scanned = [{ id, path: decodeProjectDir(id).path }];
  expect(await resolve(id)).toBe(dir);
});

it('a task is refused at save when the folder of its project can’t be found', async () => {
  const f = Fastify();
  f.register(taskRoutes, { isProvider: async () => true });
  const save = (name: string) =>
    f.inject({ method: 'POST', url: '/api/tasks', payload: { projectId: encodeProjectId(join(root, name)), provider: 'claude', goal: 'x' } });
  expect((await save('missing')).statusCode).toBe(404);
  expect(await listTasks()).toEqual([]);
  make('tiny-site');
  expect((await save('tiny-site')).statusCode).toBe(200);
  await f.close();
});
