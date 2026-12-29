// cleanUp closes merged agents and removes their worktrees, with real git, and touches no other.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanUp } from '../../server/lib/clean-up';
import { _resetScratchStoreForTest, addScratch } from '../../server/lib/scratch-store';
import type { Task } from '../../server/lib/tasks';
import * as ws from '../../server/lib/workspaces';
import { removeDir } from '../helpers/platform';

let config: string;
let repo: string;
let prev: string | undefined;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();

beforeEach(() => {
  prev = process.env.SESHMUX_CONFIG_DIR;
  config = process.env.SESHMUX_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'seshmux-clean-'));
  _resetScratchStoreForTest();
  repo = mkdtempSync(join(tmpdir(), 'seshmux-clean-repo-'));
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
});
afterEach(async () => {
  _resetScratchStoreForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  await removeDir(config);
  await removeDir(repo);
});

it('removes only merged agents that are idle, clean and alone in their folder', async () => {
  const tasks: Task[] = [];
  const add = async (goal: string, over: Partial<Task> = {}) => {
    const { dir, branch } = await ws.create(repo);
    tasks.push({ id: goal, projectId: 'p', goal, checks: [], provider: 'claude', state: 'done', merged: true, createdAt: 1, dir, branch, ...over });
    return { dir, branch };
  };
  const fine = await add('fine');
  const closed = await add('closed');
  const kept = [await add('busy'), await add('dirty'), await add('shell'), await add('unmerged', { merged: undefined }), await add('open', { state: 'started' })];
  writeFileSync(join(kept[1].dir, 'new.txt'), 'x');
  const live = [
    { ptyId: 'fine', cwd: fine.dir },
    { ptyId: 'busy', cwd: kept[0].dir },
    { ptyId: 'dirty', cwd: kept[1].dir },
    { ptyId: 'shell', cwd: kept[2].dir },
    { ptyId: 'side', cwd: kept[2].dir },
  ];
  await addScratch('side', { ownerPtyId: 'shell' } as never);
  const gone: string[] = [];

  const result = await cleanUp(tasks, {
    listLivePtys: async () => live,
    statusOf: (id) => (id === 'busy' ? 'working' : 'idle'),
    close: async (id) => void gone.push(id),
  });

  expect(result.removed).toBe(2);
  expect(result.kept.map((k) => k.goal)).toEqual(['busy', 'dirty', 'shell']);
  expect(gone).toEqual(['fine']);
  for (const { dir, branch } of [fine, closed]) {
    expect(existsSync(dir)).toBe(false);
    expect(git('branch', '--list', branch)).toContain(branch);
  }
  for (const { dir } of kept) expect(existsSync(dir)).toBe(true);
});
