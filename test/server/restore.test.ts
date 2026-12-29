// Stage 5: the restore brain. PURE planReconcile (table-driven) + effectful
// reconcile (fakes injected via RestoreDeps). No real daemon, no real providers.
import { StoreReadError } from '../../server/lib/json-store';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planReconcile, reconcile, _resetReconcileForTest, type LivePty } from '../../server/lib/restore';
import type { LedgerEntry } from '../../server/lib/live-ledger';
import { _resetScratchStoreForTest, addScratch } from '../../server/lib/scratch-store';
import { _resetLeadsForTest, saveLead } from '../../server/lib/leads';
import { _resetTasksForTest, addTask, updateTask } from '../../server/lib/tasks';

// ---- helpers ---------------------------------------------------------------

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    ptyId: 'pty-1',
    tmuxName: null,
    provider: 'claude',
    cwd: '/tmp/repo',
    startedAt: 1000,
    sessionId: 'sess-1',
    ...over,
  };
}

function live(over: Partial<LivePty> = {}): LivePty {
  return { ptyId: 'pty-1', cwd: '/tmp/repo', tmuxName: null, alive: true, ...over };
}

const HOUR = 3600_000;

// ---- planReconcile (pure) --------------------------------------------------

describe('planReconcile', () => {
  it('holder entry live in both lists -> keepLive', () => {
    const e = entry();
    const p = planReconcile([e], [live()], [live()]);
    expect(p.keepLive).toEqual([{ entry: e, live: live() }]);
    expect(p.candidates).toEqual([]);
    expect(p.removeDead).toEqual([]);
  });

  it('holder entry live only in the SECOND list (rehydrate finished between lists) -> keepLive, NOT candidate', () => {
    const e = entry();
    const p = planReconcile([e], [], [live()]);
    expect(p.keepLive).toHaveLength(1);
    expect(p.candidates).toEqual([]);
  });

  it('holder entry absent in BOTH lists -> candidate', () => {
    const e = entry();
    const p = planReconcile([e], [], []);
    expect(p.candidates).toEqual([e]);
    expect(p.keepLive).toEqual([]);
    expect(p.removeDead).toEqual([]);
  });

  it('holder entry present but alive:false in both -> removeDead', () => {
    const e = entry();
    const p = planReconcile([e], [live({ alive: false })], [live({ alive: false })]);
    expect(p.removeDead).toEqual([e]);
    expect(p.keepLive).toEqual([]);
    expect(p.candidates).toEqual([]);
  });

  it('tmux entry whose live ptyId DIFFERS but tmuxName matches -> keepLive carrying the FRESH ptyId (never a candidate)', () => {
    const e = entry({ ptyId: 'old-pty', tmuxName: 'seshmux-repo-1' });
    const freshLive = live({ ptyId: 'fresh-pty', tmuxName: 'seshmux-repo-1' });
    const p = planReconcile([e], [freshLive], [freshLive]);
    expect(p.candidates).toEqual([]);
    expect(p.keepLive).toHaveLength(1);
    expect(p.keepLive[0].entry).toBe(e);
    expect(p.keepLive[0].live.ptyId).toBe('fresh-pty');
  });

  it('server-restart case: everything matches -> empty candidates + removeDead', () => {
    const a = entry({ ptyId: 'a', sessionId: 'sa' });
    const b = entry({ ptyId: 'b', tmuxName: 'seshmux-r-1', sessionId: 'sb' });
    const p = planReconcile(
      [a, b],
      [live({ ptyId: 'a' }), live({ ptyId: 'b', tmuxName: 'seshmux-r-1' })],
      [live({ ptyId: 'a' }), live({ ptyId: 'b', tmuxName: 'seshmux-r-1' })],
    );
    expect(p.candidates).toEqual([]);
    expect(p.removeDead).toEqual([]);
    expect(p.keepLive).toHaveLength(2);
  });
});

// ---- reconcile (effectful, fakes) ------------------------------------------

describe('reconcile', () => {
  let dir: string;
  let prevConfigDir: string | undefined;
  let existingCwd: string;
  let holdersDir: string;

  // module handles rebound per-test after the config dir moves
  let ledger: typeof import('../../server/lib/live-ledger');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smx-rec-'));
    prevConfigDir = process.env.SESHMUX_CONFIG_DIR;
    process.env.SESHMUX_CONFIG_DIR = dir;
    existingCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'smx-cwd-'));
    holdersDir = path.join(dir, 'holders');
    fs.mkdirSync(holdersDir, { recursive: true });

    ledger = await import('../../server/lib/live-ledger');
    ledger._resetLedgerForTest();
    _resetReconcileForTest();
  });

  afterEach(() => {
    ledger._resetLedgerForTest();
    _resetReconcileForTest();
    if (prevConfigDir === undefined) delete process.env.SESHMUX_CONFIG_DIR;
    else process.env.SESHMUX_CONFIG_DIR = prevConfigDir;
    for (const d of [dir, existingCwd]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  // fake daemon: same conn returns list1 then list2 on successive list() calls
  function makeDial(list1: LivePty[], list2: LivePty[] = list1) {
    let n = 0;
    const conn = {
      list: async () => ({ ptys: n++ === 0 ? list1 : list2 }),
      close: () => {},
    };
    return (async () => conn) as any;
  }

  // fake provider registry: a single project at `existingCwd` and a session
  // table keyed by id -> mtime (absent id = unresumable).
  function makeProviders(sessions: Record<string, number>, projectPath = existingCwd) {
    const provider = {
      id: 'claude' as const,
      scanProjects: async () => [{ id: 'proj', path: projectPath, missing: false }],
      listSessions: async () => Object.entries(sessions).map(([id, mtime]) => ({ id, mtime })),
    };
    return (async () => [provider]) as any;
  }

  // a startSession fake that mimics Stage 3: it addEntry's a fresh ptyId for the
  // resumed session, exactly as the real startSession does.
  function makeStartSession() {
    let n = 0;
    const fn = vi.fn(async (input: any) => {
      const ptyId = `restored-${n++}`;
      await ledger.addEntry({
        ptyId,
        tmuxName: null,
        provider: input.provider,
        cwd: input.projectPath,
        startedAt: 5000,
        sessionId: input.resumeId,
      });
      return { ptyId, tabMeta: { ptyId, provider: input.provider, projectPath: input.projectPath, projectId: 'p', mode: 'resume', tmux: false } };
    });
    return fn;
  }

  const NOW = 1_000_000_000;
  const baseDeps = () => ({
    now: () => NOW,
    settleMs: 0,
    holdersDir,
    providersFn: makeProviders({ 'sess-1': NOW }),
  });

  it('restores a session on its own model and subagent limit', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, model: 'haiku', noSubagents: true }));
    const startSessionFn = makeStartSession();
    await reconcile({ ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any });
    expect(startSessionFn.mock.calls[0][0]).toMatchObject({ resumeId: 'sess-1', model: 'haiku', noSubagents: true });
  });

  it('restores a session in a git worktree, which its provider lists under the repo', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' });
    const repo = fs.realpathSync.native(existingCwd);
    git(repo, 'init');
    git(repo, 'commit', '--allow-empty', '-m', 'first');
    const wt = path.join(fs.realpathSync.native(dir), 'wt');
    git(repo, 'worktree', 'add', wt);
    await ledger.addEntry(entry({ ptyId: 'old', cwd: wt, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();
    const deps = { ...baseDeps(), providersFn: makeProviders({ 'sess-1': NOW }, repo), dialFn: makeDial([]) };
    expect(await reconcile({ ...deps, startSessionFn: startSessionFn as any })).toBe(1);
    expect(startSessionFn.mock.calls[0][0]).toMatchObject({ projectPath: wt, resumeId: 'sess-1' });
  });

  it('restores the lead before newer agents when not all can be', async () => {
    _resetLeadsForTest();
    await saveLead({ token: 't', projectId: 'p', sessionId: 'lead' });
    await ledger.addEntry(entry({ ptyId: 'l', cwd: existingCwd, sessionId: 'lead', startedAt: 1 }));
    await ledger.addEntry(entry({ ptyId: 'a', cwd: existingCwd, sessionId: 'agent', startedAt: 2 }));
    const startSessionFn = makeStartSession();
    const deps = { ...baseDeps(), providersFn: makeProviders({ lead: NOW, agent: NOW }), dialFn: makeDial([]), maxRestores: 1 };
    await reconcile({ ...deps, startSessionFn: startSessionFn as any });
    expect(startSessionFn.mock.calls.map((c) => c[0].resumeId)).toEqual(['lead']);
    _resetLeadsForTest();
  });

  it('happy path: one lost holder entry with a fresh, resumable session is re-spawned once; old entry removed', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([]), // absent in both lists -> candidate
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(1);
    expect(startSessionFn).toHaveBeenCalledTimes(1);
    expect(startSessionFn.mock.calls[0][0]).toMatchObject({
      projectPath: existingCwd,
      provider: 'claude',
      resumeId: 'sess-1',
    });
    const entries = await ledger.readEntries();
    expect(entries.map((e) => e.ptyId)).not.toContain('old'); // old removed
    expect(entries).toHaveLength(1); // the spawn's own addEntry stands
    expect(entries[0].sessionId).toBe('sess-1');
  });

  it('a candidate whose sessionId is already live under another entry is NOT re-spawned', async () => {
    // stale row for the same session that is currently alive under a tmux entry —
    // without the keepLive seed this resumed a duplicate agent on every boot.
    await ledger.addEntry(entry({ ptyId: 'live-pty', tmuxName: 'seshmux-r-1', cwd: existingCwd, sessionId: 'sess-1' }));
    await ledger.addEntry(entry({ ptyId: 'stale', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([{ ptyId: 'live-pty', cwd: existingCwd, tmuxName: 'seshmux-r-1', alive: true }]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
  });

  it('B3: candidate with no sessionId is dropped, never spawned', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: undefined }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({ ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect(await ledger.readEntries()).toHaveLength(0); // dropped
  });

  it('C2: cwd ENOENT drops the entry from the ledger', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: path.join(existingCwd, 'gone'), sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({ ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect(await ledger.readEntries()).toHaveLength(0);
  });

  it('C2: a non-ENOENT stat error (EACCES) skips but KEEPS the entry', async () => {
    // Injected stat: a real filesystem repro is OS-dependent (a file-as-parent
    // path throws ENOTDIR on posix but plain ENOENT on win32 — it broke Windows
    // CI). The code branches purely on e.code, so inject the errno.
    await ledger.addEntry(entry({ ptyId: 'old', cwd: path.join(dir, 'blocked'), sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();
    const statFn = async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };

    const n = await reconcile({ ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any, statFn: statFn as any });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect(await ledger.readEntries()).toHaveLength(1); // kept for a later boot
  });

  it('Edge E: a holder-tier candidate with a live-pid holder json is skipped and kept', async () => {
    await ledger.addEntry(entry({ ptyId: 'wedged', cwd: existingCwd, sessionId: 'sess-1' }));
    fs.writeFileSync(path.join(holdersDir, 'wedged.json'), JSON.stringify({ ptyId: 'wedged', pid: 4242 }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([]),
      pidAlive: (pid) => pid === 4242, // wedged holder still alive
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect((await ledger.readEntries()).map((e) => e.ptyId)).toEqual(['wedged']); // kept
  });

  it('Edge E: a holder json whose pid is dead does NOT block the restore', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: 'sess-1' }));
    fs.writeFileSync(path.join(holdersDir, 'old.json'), JSON.stringify({ ptyId: 'old', pid: 4242 }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([]),
      pidAlive: () => false, // holder is dead
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(1);
  });

  it('Recency: a session older than 48h is dropped, not restored', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      providersFn: makeProviders({ 'sess-1': NOW - 49 * HOUR }), // 49h stale
      dialFn: makeDial([]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect(await ledger.readEntries()).toHaveLength(0); // dropped
  });

  it('Unresumable: provider reports no such session -> dropped', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      providersFn: makeProviders({}), // empty session table
      dialFn: makeDial([]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(await ledger.readEntries()).toHaveLength(0);
  });

  it('Volume cap: 12 candidates -> 10 spawned, 2 kept', async () => {
    const sessions: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      await ledger.addEntry(entry({ ptyId: `old-${i}`, cwd: existingCwd, sessionId: `s-${i}`, startedAt: 1000 + i }));
      sessions[`s-${i}`] = NOW;
    }
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      providersFn: makeProviders(sessions),
      dialFn: makeDial([]),
      maxRestores: 10,
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(10);
    expect(startSessionFn).toHaveBeenCalledTimes(10);
    // newest startedAt first: s-11..s-2 restored; s-1 and s-0 kept in the ledger.
    const restoredIds = startSessionFn.mock.calls.map((c: any) => c[0].resumeId);
    expect(restoredIds).toContain('s-11');
    expect(restoredIds).not.toContain('s-0');
    const remaining = await ledger.readEntries();
    const keptOld = remaining.filter((e) => e.ptyId.startsWith('old-'));
    expect(keptOld.map((e) => e.sessionId).sort()).toEqual(['s-0', 's-1']);
  });

  it('Idempotence (B2): a second reconcile() in the same process restores nothing', async () => {
    await ledger.addEntry(entry({ ptyId: 'old', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();
    const deps = { ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any };

    const first = await reconcile(deps);
    const second = await reconcile(deps); // no _resetReconcileForTest between

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(startSessionFn).toHaveBeenCalledTimes(1);
  });

  it('Settle-recheck: an entry present only in list2 is treated as live, not restored', async () => {
    await ledger.addEntry(entry({ ptyId: 'p9', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([], [live({ ptyId: 'p9', cwd: existingCwd })]), // absent list1, present list2
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
  });

  it('spawn failure: the failed entry is dropped, remaining candidates still processed', async () => {
    await ledger.addEntry(entry({ ptyId: 'old-a', cwd: existingCwd, sessionId: 's-a', startedAt: 2000 }));
    await ledger.addEntry(entry({ ptyId: 'old-b', cwd: existingCwd, sessionId: 's-b', startedAt: 1000 }));

    let n = 0;
    const startSessionFn = vi.fn(async (input: any) => {
      if (n++ === 0) throw new Error('spawn boom'); // newest (s-a) fails
      await ledger.addEntry({ ptyId: 'restored-b', tmuxName: null, provider: input.provider, cwd: input.projectPath, startedAt: 5000, sessionId: input.resumeId });
      return { ptyId: 'restored-b', tabMeta: {} };
    });

    const count = await reconcile({
      ...baseDeps(),
      providersFn: makeProviders({ 's-a': NOW, 's-b': NOW }),
      dialFn: makeDial([]),
      startSessionFn: startSessionFn as any,
    });

    expect(count).toBe(1);
    expect(startSessionFn).toHaveBeenCalledTimes(2);
    const entries = await ledger.readEntries();
    expect(entries.map((e) => e.ptyId)).not.toContain('old-a'); // failed -> dropped
    expect(entries.map((e) => e.ptyId)).not.toContain('old-b'); // succeeded -> old removed
    expect(entries.map((e) => e.ptyId)).toContain('restored-b');
  });

  it('removeDead: an entry matched alive:false is removed and never restored', async () => {
    await ledger.addEntry(entry({ ptyId: 'dead', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([live({ ptyId: 'dead', alive: false })]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    expect(startSessionFn).not.toHaveBeenCalled();
    expect(await ledger.readEntries()).toHaveLength(0);
  });

  it('restores a crashed session even while the daemon still lists its dead PTY', async () => {
    await ledger.addEntry(entry({ ptyId: 'crashed', cwd: existingCwd, sessionId: 'sess-1' }));
    await ledger.recordExit('crashed', 1);
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([live({ ptyId: 'crashed', alive: false })]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(1);
    expect(startSessionFn).toHaveBeenCalledWith(expect.objectContaining({ resumeId: 'sess-1' }));
    expect((await ledger.readEntries()).map((e) => e.ptyId)).not.toContain('crashed');
  });

  it('keeps the restored entry when a restarted daemon reuses the crashed ptyId', async () => {
    await ledger.addEntry(entry({ ptyId: 'pty-1', cwd: existingCwd, sessionId: 'sess-1' }));
    await ledger.recordExit('pty-1', 1);
    const startSessionFn = vi.fn(async () => {
      await ledger.addEntry(entry({ ptyId: 'pty-1', startedAt: 2000, cwd: existingCwd, sessionId: 'sess-1' }));
      return { ptyId: 'pty-1' };
    });

    await reconcile({ ...baseDeps(), dialFn: makeDial([]), startSessionFn: startSessionFn as any });

    const left = await ledger.readEntries();
    expect(left).toHaveLength(1);
    expect(left[0].startedAt).toBe(2000);
    expect(left[0].endedAt).toBeUndefined();
  });

  it('tmux keepLive refresh: a matched tmux entry gets its ptyId rewritten to the live one', async () => {
    await ledger.addEntry(entry({ ptyId: 'stale', tmuxName: 'seshmux-repo-1', cwd: existingCwd, sessionId: 'sess-1' }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      dialFn: makeDial([live({ ptyId: 'fresh', tmuxName: 'seshmux-repo-1', cwd: existingCwd })]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(0);
    const entries = await ledger.readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].ptyId).toBe('fresh'); // refreshed
    expect(entries[0].tmuxName).toBe('seshmux-repo-1');
  });

  describe('one agent in a task’s worktree', () => {
    const ended = (n: number) => entry({ ptyId: `old-${n}`, cwd: existingCwd, sessionId: `s-${n}`, startedAt: n, endedAt: 9 });
    async function restored(ptys: LivePty[], task = true) {
      if (task) {
        // Through a link, as /tmp is on macOS: the folder counts, not how it is written.
        const link = path.join(dir, 'link');
        fs.symlinkSync(existingCwd, link, 'junction');
        const { id } = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude' });
        await updateTask(id, { dir: link });
      }
      const startSessionFn = makeStartSession();
      await reconcile({ ...baseDeps(), providersFn: makeProviders({ 's-1': NOW, 's-2': NOW }), dialFn: makeDial(ptys), startSessionFn: startSessionFn as any });
      return startSessionFn.mock.calls.map((c) => c[0].resumeId);
    }
    const ledgerIds = async () => (await ledger.readEntries()).map((e) => e.ptyId);
    beforeEach(() => [_resetTasksForTest, _resetScratchStoreForTest].forEach((f) => f()));
    afterEach(() => [_resetTasksForTest, _resetScratchStoreForTest].forEach((f) => f()));

    it('drops a crashed session when another agent was opened there', async () => {
      await ledger.addEntry(ended(1));
      expect(await restored([live({ ptyId: 'new', cwd: existingCwd })])).toEqual([]);
      expect(await ledgerIds()).toEqual([]);
    });

    it('keeps a session it may not reopen because the tasks cannot be read', async () => {
      await ledger.addEntry(ended(1));
      fs.writeFileSync(path.join(dir, 'tasks.json'), '{"tasks": [');
      expect(await restored([live({ ptyId: 'new', cwd: existingCwd })], false)).toEqual([]);
      expect(await ledgerIds()).toEqual(['old-1']);
      _resetReconcileForTest();
      expect(await restored([], false)).toEqual(['s-1']); // nobody else is there, so it is safe
    });

    it('keeps a session whose start failed only because saved data cannot be read', async () => {
      await ledger.addEntry(ended(1));
      const startSessionFn = async () => {
        throw new StoreReadError('runs.json', 'EMFILE');
      };
      await reconcile({ ...baseDeps(), providersFn: makeProviders({ 's-1': NOW }), dialFn: makeDial([]), startSessionFn: startSessionFn as any });
      expect(await ledgerIds()).toEqual(['old-1']);
    });

    it('restores only the newest of several, also when it was saved last', async () => {
      await ledger.addEntry(ended(1));
      await ledger.addEntry(ended(2));
      expect(await restored([])).toEqual(['s-2']);
      expect(await ledgerIds()).toEqual(['restored-0']);
    });

    it('does not count a scratch shell or a closed terminal', async () => {
      await ledger.addEntry(ended(1));
      await addScratch('shell', { ownerPtyId: 'x', ownerTmuxName: null, cwd: existingCwd, createdAt: 1 });
      expect(await restored([live({ ptyId: 'shell', cwd: existingCwd }), live({ ptyId: 'gone', cwd: existingCwd, alive: false })])).toEqual(['s-1']);
    });

    it('opens nothing beside an agent the daemon lost but that still runs', async () => {
      await ledger.addEntry(ended(1));
      await ledger.addEntry({ ...ended(2), endedAt: undefined });
      fs.writeFileSync(path.join(holdersDir, 'old-2.json'), JSON.stringify({ pid: process.pid }));
      expect(await restored([])).toEqual([]);
      expect(await ledgerIds()).toEqual(['old-2']);
    });

    it('leaves other folders alone: several chats in one repo are normal', async () => {
      await ledger.addEntry(ended(1));
      await ledger.addEntry(ended(2));
      expect(await restored([live({ ptyId: 'new', cwd: existingCwd })], false)).toEqual(['s-2', 's-1']);
    });
  });

  it('B2 dedupe: two candidates sharing a sessionId spawn only once', async () => {
    await ledger.addEntry(entry({ ptyId: 'old-a', cwd: existingCwd, sessionId: 'dup', startedAt: 2000 }));
    await ledger.addEntry(entry({ ptyId: 'old-b', cwd: existingCwd, sessionId: 'dup', startedAt: 1000 }));
    const startSessionFn = makeStartSession();

    const n = await reconcile({
      ...baseDeps(),
      providersFn: makeProviders({ dup: NOW }),
      dialFn: makeDial([]),
      startSessionFn: startSessionFn as any,
    });

    expect(n).toBe(1);
    expect(startSessionFn).toHaveBeenCalledTimes(1);
  });
});
