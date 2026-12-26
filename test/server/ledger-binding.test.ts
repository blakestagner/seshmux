// Stage 4 (§1a): bindSessionFromWatch writes a watch event's sessionId onto the
// newest unbound ledger entry for the same repo + provider. Hermetic — real
// live-ledger against a temp SESHMUX_CONFIG_DIR, the real derivedWorkspaceParent
// canon, and an injected fake provider registry (no chokidar, no real scan).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function seed(entry: Parameters<Awaited<typeof import('../../server/lib/live-ledger')>['addEntry']>[0]) {
  const { addEntry } = await import('../../server/lib/live-ledger');
  await addEntry(entry);
}

// Fake provider registry: scanProjects returns exactly the projects passed in.
function fakeProviders(projects: { id: string; path: string }[], sessions: { id: string; cwd: string }[] = []) {
  return async () => [
    {
      id: 'claude' as const,
      scanProjects: async () => projects as any,
      listSessions: async () => sessions as any,
    },
  ] as any;
}

describe('bindSessionFromWatch (§1a)', () => {
  let dir: string;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seshmux-bind-'));
    prevConfigDir = process.env.SESHMUX_CONFIG_DIR;
    process.env.SESHMUX_CONFIG_DIR = dir;
    const { _resetLedgerForTest } = await import('../../server/lib/live-ledger');
    _resetLedgerForTest();
  });

  afterEach(async () => {
    const { _resetLedgerForTest } = await import('../../server/lib/live-ledger');
    _resetLedgerForTest();
    if (prevConfigDir === undefined) delete process.env.SESHMUX_CONFIG_DIR;
    else process.env.SESHMUX_CONFIG_DIR = prevConfigDir;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });

  it('binds the sessionId onto the unbound entry for the project path', async () => {
    await seed({ ptyId: 'p1', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 1 });
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const { readEntries } = await import('../../server/lib/live-ledger');

    const bound = await bindSessionFromWatch('claude', 'proj-a', 'sess-1', {
      providersFn: fakeProviders([{ id: 'proj-a', path: '/repo/a' }]),
    });

    expect(bound).toBe('p1');
    expect((await readEntries())[0].sessionId).toBe('sess-1');
  });

  it('folds a worktree cwd to the parent repo path and still binds', async () => {
    // A recorded worktree cwd folds via the REAL derivedWorkspaceParent
    // (.claude/worktrees/<x>) to the parent repo the projectId names.
    await seed({
      ptyId: 'p1',
      tmuxName: null,
      provider: 'claude',
      cwd: '/repo/a/.claude/worktrees/wt1',
      startedAt: 1,
    });
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const { readEntries } = await import('../../server/lib/live-ledger');

    const bound = await bindSessionFromWatch('claude', 'proj-a', 'sess-wt', {
      providersFn: fakeProviders([{ id: 'proj-a', path: '/repo/a' }]),
    });

    expect(bound).toBe('p1');
    expect((await readEntries())[0].sessionId).toBe('sess-wt');
  });

  it('leaves an already-bound ledger untouched (fast-path skip)', async () => {
    await seed({ ptyId: 'p1', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 1, sessionId: 'old' });
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const { readEntries } = await import('../../server/lib/live-ledger');

    const bound = await bindSessionFromWatch('claude', 'proj-a', 'sess-new', {
      providersFn: fakeProviders([{ id: 'proj-a', path: '/repo/a' }]),
    });

    expect(bound).toBeNull();
    expect((await readEntries())[0].sessionId).toBe('old'); // unchanged
  });

  it('no-ops when the projectId resolves to no known project', async () => {
    await seed({ ptyId: 'p1', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 1 });
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const { readEntries } = await import('../../server/lib/live-ledger');

    const bound = await bindSessionFromWatch('claude', 'unknown-proj', 'sess-x', {
      providersFn: fakeProviders([{ id: 'proj-a', path: '/repo/a' }]),
    });

    expect(bound).toBeNull();
    expect((await readEntries())[0].sessionId).toBeUndefined(); // still unbound
  });

  it('gives a session to the agent in its own worktree, not the newest in the project', async () => {
    const wt = (n: number) => `/repo/a/.claude/worktrees/wt${n}`;
    await seed({ ptyId: 'p1', tmuxName: null, provider: 'claude', cwd: wt(1), startedAt: 1 });
    await seed({ ptyId: 'p2', tmuxName: null, provider: 'claude', cwd: wt(2), startedAt: 2 });
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const deps = { providersFn: fakeProviders([{ id: 'proj-a', path: '/repo/a' }], [{ id: 's1', cwd: wt(1) }]) };

    expect(await bindSessionFromWatch('claude', 'proj-a', 's1', deps)).toBe('p1');
    // Later writes keep naming the same owner, so a tab opened late still learns its id.
    expect(await bindSessionFromWatch('claude', 'proj-a', 's1', deps)).toBe('p1');
  });

  it('follows a terminal into the conversation that /clear began, and into no other', async () => {
    const { bindSessionFromWatch } = await import('../../server/lib/ledger-binding');
    const { readEntries } = await import('../../server/lib/live-ledger');
    const session = (id: string, startedAt: number) => ({ id, cwd: '/repo/a', startedAt });
    const providersFn = async () => [{
      id: 'claude' as const,
      scanProjects: async () => [{ id: 'proj-a', path: '/repo/a' }],
      listSessions: async () => [session('old', 10), session('cleared', 20), session('headless', 30), session('earlier', 5)],
      startedByClear: async (_p: string, id: string) => id !== 'headless',
    }] as any;
    const touch = (id: string) => bindSessionFromWatch('claude', 'proj-a', id, { providersFn });
    await seed({ ptyId: 'p1', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 1, sessionId: 'old' });

    expect(await touch('headless')).toBeNull();
    expect(await touch('earlier')).toBeNull();
    expect((await readEntries())[0].sessionId).toBe('old');
    expect(await touch('cleared')).toBe('p1');
    expect((await readEntries())[0].sessionId).toBe('cleared');
    expect(await touch('old')).toBeNull(); // a late write of the old one does not move it back

    await seed({ ptyId: 'p2', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 2, sessionId: 'old' });
    await seed({ ptyId: 'p3', tmuxName: null, provider: 'claude', cwd: '/repo/a', startedAt: 3, sessionId: 'earlier' });
    expect(await touch('headless')).toBeNull();
  });
});
