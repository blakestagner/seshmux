// Hermetic unit test for the firstPrompt argv-vs-delayed-write branch in
// server/session-start.ts (no real daemon dial). Mocks daemon-client + the provider
// registry + detectEnv so we can assert argv shape and whether the delayed write fires.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// argv[0] may be resolved to an absolute, platform-native path (tmux shell-PATH proofing;
// see resolveBin() in server/session-start.ts) — e.g. C:\Users\Blake\.local\bin\claude.exe
// on win32, /usr/local/bin/claude on posix. Strip dir + runnable extension to compare
// against the bare provider-command name on both platforms.
function binName(p: string): string {
  return path.basename(p).replace(/\.(exe|cmd|bat|com)$/i, '');
}

const spawnCalls: { cwd?: string; args: string[] }[] = [];
const writeCalls: { ptyId: string; data: string }[] = [];

vi.mock('../../server/daemon-client', () => {
  const nodeOs = require('node:os');
  const nodePath = require('node:path');
  const conn = {
    spawn: vi.fn(async (params: { cwd?: string; args: string[] }) => {
      spawnCalls.push(params);
      return { ptyId: 'pty-1' };
    }),
    write: vi.fn(async (ptyId: string, data: string) => {
      writeCalls.push({ ptyId, data });
    }),
    list: vi.fn(async () => ({ ptys: [] })),
    close: vi.fn(),
  };
  // live-ledger reads configDir() from this module — honor SESHMUX_CONFIG_DIR so
  // the ledger describe below can point it at a per-test temp dir.
  return {
    dial: vi.fn(async () => conn),
    configDir: () => process.env.SESHMUX_CONFIG_DIR || nodePath.join(nodeOs.tmpdir(), 'seshmux-sst-fallback'),
  };
});

// `claude` resolves to what npm installs on this platform, whatever this machine has.
const claudeBin = vi.hoisted(() => ({
  path: process.platform === 'win32' ? 'C:\\bin\\claude.cmd' : '/usr/local/bin/claude',
}));
vi.mock('../../server/lib/which', async (orig) => {
  const real = await orig<typeof import('../../server/lib/which')>();
  return { ...real, whichBin: async (bin: string) => (bin === 'claude' ? claudeBin.path : real.whichBin(bin)) };
});

vi.mock('../../server/lib/detect', () => ({
  detectEnv: vi.fn(async () => ({
    claude: { found: true },
    codex: { found: false },
    tmux: { found: false },
    rg: { found: false },
  })),
}));

function makeProvider(withFreshPrompt: boolean) {
  return {
    id: 'claude' as const,
    commands: {
      fresh: (cwd: string) => ['claude'],
      continue: (cwd: string) => ['claude', '--continue'],
      resume: (cwd: string, id: string) => ['claude', `--resume=${id}`],
      headlessPlan: (cwd: string, task: string) => ['claude', '-p', '--permission-mode', 'plan', '--', task],
      headlessAsk: (cwd: string, prompt: string) => ['claude', '-p', '--', prompt],
      ...(withFreshPrompt
        ? { freshPrompt: (cwd: string, prompt: string) => ['claude', '--', prompt] }
        : {}),
    },
  };
}

vi.mock('../../server/lib/providers/types', () => ({
  getProviders: vi.fn(),
}));

describe('startSession firstPrompt seeding', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnCalls.length = 0;
    writeCalls.length = 0;
  });

  // win32 deliberately disables argv-seeding of firstPrompt when the agent CLI resolves
  // through a .cmd shim, even for a provider that implements freshPrompt: argv then
  // flows through cmd.exe, whose %VAR% expansion can't be safely escaped against arbitrary
  // user text (see server/session-start.ts's seedViaArgv). It falls through to the same
  // delayed-write path providers without freshPrompt use. This is intended product
  // behavior, not something to "fix" here — assert the platform-appropriate seam instead.
  it('seeds a fresh session via argv when the provider supports freshPrompt — no delayed write (posix); win32 always falls back to the delayed write', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { startSession } = await import('../../server/session-start');

    await startSession({
      projectPath: '/tmp/repo',
      provider: 'claude',
      mode: 'new',
      firstPrompt: 'build the team',
    });

    expect(spawnCalls).toHaveLength(1);
    expect(binName(spawnCalls[0].args[0])).toBe('claude');

    if (process.platform === 'win32') {
      expect(spawnCalls[0].args.slice(1)).toEqual([]); // plain fresh() argv, prompt NOT injected
      expect(writeCalls).toHaveLength(0); // not yet — still waiting out the settle delay
      await vi.advanceTimersByTimeAsync(3000);
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0].data).toBe('build the team\n'); // seeded intact via the fallback write
    } else {
      expect(spawnCalls[0].args.slice(1)).toEqual(['--', 'build the team']);
      await vi.advanceTimersByTimeAsync(5000);
      expect(writeCalls).toHaveLength(0); // never falls back — the prompt already landed in argv
    }
  });

  it('a lead gets its tools and limits at launch, and again when its session is resumed', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    const provider = makeProvider(true);
    Object.assign(provider.commands, {
      withSessionId: ([bin, ...rest]: string[], id: string) => [bin, `--session-id=${id}`, ...rest],
      withMcpConfig: ([bin, ...rest]: string[], file: string, name: string) => [bin, `mcp=${file}`, name, ...rest],
      withModel: (argv: string[], m: string) => [...argv, `model=${m}`],
      withoutSubagents: (argv: string[]) => [...argv, 'alone'],
      withoutEditing: (argv: string[]) => [...argv, 'noedit'],
      withLeadNotes: (argv: string[], _session: string, notes: string) => [...argv, `notes=${notes}`],
    });
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([provider]);
    const { startSession } = await import('../../server/session-start');
    const { saveLead } = await import('../../server/lib/leads');
    const at = { projectPath: '/tmp/repo', provider: 'claude' as const };

    const { sessionId } = await startSession({ ...at, leadToken: 'tok', model: 'haiku', noSubagents: true });
    await saveLead({ token: 'tok', projectId: 'p', sessionId: sessionId!, model: 'haiku' });
    await startSession({ ...at, resumeId: sessionId });
    await startSession({ ...at, resumeId: 'another' });
    await startSession({ ...at, resumeId: sessionId, model: 'opus' });

    const [fresh, resumed, other, changed] = spawnCalls.map((c) => c.args.slice(1));
    const file = fresh[0].replace('mcp=', '');
    const notes = `notes=${path.join('/tmp/repo', '.seshmux', 'notes.md')}`;
    expect(fresh.slice(1)).toEqual(['seshmux-lead', `--session-id=${sessionId}`, 'noedit', 'model=haiku', notes, 'alone']);
    expect(resumed).toEqual([`mcp=${file}`, 'seshmux-lead', `--resume=${sessionId}`, 'noedit', 'model=haiku', notes, 'alone']);
    expect(changed.slice(-4)).toEqual(['noedit', 'model=opus', notes, 'alone']);
    expect(other).toEqual(['--resume=another']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['seshmux-lead'].env.SESHMUX_LEAD).toBe('tok');
  });

  it('never starts a lead without its tools', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { startSession } = await import('../../server/session-start');
    await expect(startSession({ projectPath: '/tmp/repo', provider: 'claude', leadToken: 'tok' })).rejects.toThrow(/cannot be a lead/);
    expect(spawnCalls).toHaveLength(0);
  });

  it('passes the prompt at launch when the CLI is a real .exe, on any platform', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { startSession } = await import('../../server/session-start');
    const before = claudeBin.path;
    claudeBin.path = 'C:\\bin\\claude.exe';
    try {
      const firstPrompt = 'a "b" %PATH%\nc';
      const r = await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new', firstPrompt });
      expect(spawnCalls[0].args.slice(1)).toEqual(['--', firstPrompt]);
      expect(r.promptSent).toBe(true);
    } finally {
      claudeBin.path = before;
    }
  });

  it('typeFirstPrompt: false never types blindly, and reports the prompt as not sent', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { startSession } = await import('../../server/session-start');
    const r = await startSession({
      projectPath: '/tmp/repo', provider: 'claude', mode: 'new', firstPrompt: 'hi', typeFirstPrompt: false,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(writeCalls).toHaveLength(0);
    expect(r.promptSent).toBe(false);
  });

  it('multi-line prompt survives intact and unmangled (never shell-interpolated) — via argv on posix, via delayed write on win32', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { startSession } = await import('../../server/session-start');

    const prompt = 'line one\nline two\n$(rm -rf /) `evil`';
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new', firstPrompt: prompt });

    if (process.platform === 'win32') {
      expect(spawnCalls[0].args).toHaveLength(1); // no argv-seeding — prompt never touches argv/cmd.exe
      await vi.advanceTimersByTimeAsync(3000);
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0].data).toBe(prompt + '\n'); // untouched — written to the PTY, no shell involved
    } else {
      expect(spawnCalls[0].args).toHaveLength(3);
      expect(spawnCalls[0].args[2]).toBe(prompt); // untouched — one argv element, no shell escaping/splitting
    }
  });

  it('falls back to the delayed write when the provider has no freshPrompt', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { startSession } = await import('../../server/session-start');

    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new', firstPrompt: 'hi' });

    expect(binName(spawnCalls[0].args[0])).toBe('claude'); // plain fresh() argv, no prompt injected
    expect(writeCalls).toHaveLength(0); // not yet — still waiting out the settle delay

    await vi.advanceTimersByTimeAsync(3000);
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0].data).toBe('hi\n');
  });

  it('resolves argv[0] to an absolute path when the binary is on PATH; passes through when not', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    const { startSession } = await import('../../server/session-start');

    // `node` is guaranteed on the test process PATH — must resolve absolute.
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'claude', commands: { ...makeProvider(false).commands, fresh: () => ['node'] } },
    ]);
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });
    expect(path.isAbsolute(spawnCalls[0].args[0])).toBe(true);
    expect(binName(spawnCalls[0].args[0])).toBe('node');

    // Unresolvable name must pass through unchanged (which fails, spawn still attempted).
    spawnCalls.length = 0;
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'claude', commands: { ...makeProvider(false).commands, fresh: () => ['seshmux-no-such-bin-xyz'] } },
    ]);
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });
    expect(spawnCalls[0].args).toEqual(['seshmux-no-such-bin-xyz']);
  });

  it('falls back to the delayed write on resume, even when freshPrompt is supported', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { startSession } = await import('../../server/session-start');

    await startSession({
      projectPath: '/tmp/repo',
      provider: 'claude',
      mode: 'new',
      resumeId: 'sess-123',
      firstPrompt: 'hi',
    });

    // resume path, not freshPrompt
    expect(binName(spawnCalls[0].args[0])).toBe('claude');
    expect(spawnCalls[0].args.slice(1)).toEqual(['--resume=sess-123']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(writeCalls).toHaveLength(1); // seeded via the fallback write instead
  });
});

// Stage 3: a successful spawn records a live-ledger entry (startup auto-restore).
describe('startSession ledger add', () => {
  let dir: string;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    vi.useRealTimers(); // the firstPrompt suite leaves fake timers active
    spawnCalls.length = 0;
    writeCalls.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seshmux-sst-ledger-'));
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

  it('records one entry with the returned ptyId after a successful start', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');

    const res = await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });
    expect(res.ptyId).toBe('pty-1');

    const entries = await readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      ptyId: 'pty-1',
      provider: 'claude',
      cwd: '/tmp/repo',
      label: 'repo',
      tmuxName: null,
    });
    expect(entries[0].sessionId).toBeUndefined(); // fresh session — bound later by §1a
    expect(typeof entries[0].startedAt).toBe('number');
  });

  it('a new session is spawned with, and recorded under, an id we chose — continue is not', async () => {
    const provider = makeProvider(false);
    const commands = { ...provider.commands, withSessionId: (argv: string[], id: string) => [...argv, `--id=${id}`] };
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([{ ...provider, commands }]);
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');

    spawnCalls.length = 0;
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'continue' });

    const [fresh, continued] = await readEntries();
    expect(fresh.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(spawnCalls[0].args).toContain(`--id=${fresh.sessionId}`);
    expect(continued.sessionId).toBeUndefined();
    expect(spawnCalls[1].args.some((a) => a.startsWith('--id='))).toBe(false);
  });

  it('a model and the subagent limit reach the command and the ledger, fresh and resumed', async () => {
    const provider = makeProvider(true);
    Object.assign(provider.commands, {
      withModel: ([bin, ...rest]: string[], m: string) => [bin, `model=${m}`, ...rest],
      withoutSubagents: ([bin, ...rest]: string[]) => [bin, 'alone', ...rest],
    });
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([provider]);
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');
    const at = { projectPath: '/tmp/repo', provider: 'claude' as const };

    await startSession({ ...at, model: 'haiku', noSubagents: true });
    await startSession({ ...at, resumeId: 's', model: 'haiku', noSubagents: true });
    await startSession({ ...at, resumeId: 's' });

    expect(spawnCalls.map((c) => c.args.slice(1))).toEqual([
      ['alone', 'model=haiku'],
      ['alone', 'model=haiku', '--resume=s'],
      ['--resume=s'],
    ]);
    const [fresh, resumed, plain] = await readEntries();
    expect(fresh).toMatchObject({ model: 'haiku', noSubagents: true });
    expect(resumed).toMatchObject({ model: 'haiku', noSubagents: true });
    expect(plain).not.toHaveProperty('model');
    expect(plain).not.toHaveProperty('noSubagents');
  });

  it('every session in a run agent’s folder gets the agent and limits of the plan', async () => {
    const commands = {
      withModel: ([bin, ...rest]: string[], m: string) => [bin, `model=${m}`, ...rest],
      withoutSubagents: ([bin, ...rest]: string[]) => [bin, 'alone', ...rest],
    };
    const claude = makeProvider(true);
    const scoped: string[] = [];
    Object.assign(claude.commands, commands, {
      withFileScope: (argv: string[], file: string) => (scoped.push(file), argv),
    });
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([claude, { ...claude, id: 'codex' }]);
    const { startSession } = await import('../../server/session-start');
    const { addTask, updateTask, _resetTasksForTest } = await import('../../server/lib/tasks');
    const { saveRun, _resetRunsForTest } = await import('../../server/lib/runs');
    _resetTasksForTest();
    _resetRunsForTest();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sst-run-'));
    try {
      const dir = path.join(root, 'tree');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'tree-2'));
      const link = path.join(root, 'link');
      fs.symlinkSync(dir, link, 'junction');
      const { id } = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', model: 'haiku', runId: 'r', role: 'builder' });
      await updateTask(id, { dir });
      const planned = { spec: { agents: [] }, taskIds: { a: id }, agents: {} };
      const run = (status: string) => saveRun({ id: 'r', projectId: 'p', status, ...planned } as never);
      const args = async (over: object) => {
        await startSession({ projectPath: dir, provider: 'claude', ...over });
        return spawnCalls.at(-1)!.args.slice(1);
      };

      for (const status of ['running', 'paused', 'ready']) {
        await run(status);
        expect(await args({})).toEqual(['alone', 'model=haiku']);
      }
      expect(await args({ mode: 'continue' })).toEqual(['alone', 'model=haiku', '--continue']);
      expect(await args({ resumeId: 's', noSubagents: false })).toEqual(['alone', 'model=haiku', '--resume=s']);
      for (const projectPath of [link, path.join(dir, 'src'), path.join(link, 'src'), fs.realpathSync(dir)]) {
        expect(await args({ projectPath })).toEqual(['alone', 'model=haiku']);
      }
      expect(await args({ model: 'opus' })).toEqual(['alone', 'model=opus']);
      // Every launch in the run's folder is held to its files, and none outside it.
      expect(new Set(scoped.map((f) => path.basename(f)))).toEqual(new Set([`${id}.json`]));
      const held = scoped.length;
      for (const projectPath of [root, path.join(root, 'tree-2')]) expect(await args({ projectPath })).toEqual([]);
      expect(scoped).toHaveLength(held);

      const before = spawnCalls.length;
      await expect(args({ provider: 'codex' })).rejects.toThrow(/approved plan uses claude/);
      expect(spawnCalls).toHaveLength(before);

      await run('stopped');
      expect(await args({ provider: 'codex' })).toEqual([]);
    } finally {
      _resetTasksForTest();
      _resetRunsForTest();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a resume start is born bound (sessionId = resumeId)', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');

    await startSession({ projectPath: '/tmp/repo', provider: 'claude', resumeId: 'sess-abc' });

    const entries = await readEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].sessionId).toBe('sess-abc');
  });

  it.skipIf(process.platform === 'win32')('a command too long for tmux runs without it', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(true)]);
    const { detectEnv } = await import('../../server/lib/detect');
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');
    (detectEnv as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ tmux: { found: true } });
    await startSession({ projectPath: '/tmp/repo', provider: 'claude', firstPrompt: 'é'.repeat(8_000) }); // the limit is in bytes
    expect((await readEntries())[0].tmuxName).toBeNull();
  });

  it('a tmux start stores the daemon-side PREFIXED tmuxName (what list() reports)', async () => {
    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { detectEnv } = await import('../../server/lib/detect');
    (detectEnv as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      claude: { found: true },
      codex: { found: false },
      tmux: { found: true },
      rg: { found: false },
    });
    const { startSession } = await import('../../server/session-start');
    const { readEntries } = await import('../../server/lib/live-ledger');

    await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });

    const entries = await readEntries();
    expect(entries).toHaveLength(1);
    // Bare name passed to spawn(); the ledger stores the seshmux- prefix the
    // daemon adds — the form list() reports and tmux-tier reconcile matches on.
    expect(entries[0].tmuxName).toMatch(/^seshmux-repo-\d+$/);
  });

  it('a ledger-write failure does not fail the spawn', async () => {
    // Point the config dir at a FILE, not a dir: the ledger's mkdir/rename then
    // rejects, but the spawn must still succeed (catch + log).
    const asFile = path.join(dir, 'not-a-dir');
    fs.writeFileSync(asFile, 'x');
    process.env.SESHMUX_CONFIG_DIR = asFile;
    const { _resetLedgerForTest } = await import('../../server/lib/live-ledger');
    _resetLedgerForTest();

    const { getProviders } = await import('../../server/lib/providers/types');
    (getProviders as ReturnType<typeof vi.fn>).mockResolvedValue([makeProvider(false)]);
    const { startSession } = await import('../../server/session-start');

    const res = await startSession({ projectPath: '/tmp/repo', provider: 'claude', mode: 'new' });
    expect(res.ptyId).toBe('pty-1'); // spawn succeeded despite the ledger failure
  });
});
