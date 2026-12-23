// Runs on a real git repo, with the real stores, task starter, reviewer rules, merges and check
// commands. Only the agents, the reviewers and the lead are fake. Importing this sets up each test.
import { afterEach, beforeEach, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { _resetPlansForTest, approvePlan } from '../../server/lib/plans';
import { createRunEngine } from '../../server/lib/run-engine';
import type { PlanAgent, RunSpec } from '../../server/lib/run-spec';
import { _resetRunsForTest, activeRun, listRuns, type Run, type StageDecision } from '../../server/lib/runs';
import { createStarter } from '../../server/lib/task-start';
import { _resetTasksForTest, listTasks } from '../../server/lib/tasks';

// On macOS /usr/bin/git is a wrapper that looks up the real git each time, and that doubles the time of
// the hundreds of git calls in each run. So use the same git directly.
if (process.platform === 'darwin') {
  try {
    const out = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { stdio: 'pipe' }).toString().trim();
    if (out('which', 'git') === '/usr/bin/git') process.env.PATH = `${dirname(out('xcrun', '-f', 'git'))}:${process.env.PATH}`;
  } catch {
    // then it is only slower
  }
}

export type Status = 'idle' | 'working' | 'waiting';
/** What an agent does on each message. Returns its report, or nothing when it just goes quiet. */
export type Act = (a: { dir: string; turn: number; text: string }) => Record<string, unknown> | void;

/** What the tests look at and change. New for each test. */
interface Rig {
  root: string;
  repo: string;
  live: { ptyId: string; cwd: string }[];
  status: Record<string, Status>;
  acts: Record<string, Act>; // by the agent's goal
  turns: Record<string, number>;
  started: string[]; // goals, one for each launch
  launches: { model?: string; noSubagents?: boolean; firstPrompt: string }[];
  told: { to: string; text: string }[];
  asked: { prompt: string; model: string }[];
  reply: (prompt: string) => unknown; // a reviewer's JSON, or undefined for the default
  lead: ((run: Run) => Partial<StageDecision> | null) | null;
  pending: Promise<unknown>[];
  limit: number;
  stops: (() => Promise<unknown>)[];
}
export const rig = {} as Rig;
let prev: string | undefined;

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
export const put = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};
export const commit = (dir: string, file: string, text: string) => {
  put(dir, file, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', `write ${file}`);
};
export const run = async () => (await listRuns())[0];
export const taskOf = async (key: string) => {
  const id = (await run()).taskIds[key];
  return (await listTasks()).find((t) => t.id === id)!;
};
export const merges = () => git(rig.repo, 'log', '--merges', '--format=%s', 'feature/x').split('\n').filter((l) => l.startsWith('Merge agent/'));

/** A check that passes when the file has this text. */
export const has = (file: string, text: string) => `node verify.js ${file} ${text}`;
export const writes = (file: string, text = 'good'): Act => ({ dir }) => {
  commit(dir, file, text);
  return { status: 'done' };
};

export const model = (name: string) => ({ provider: 'claude' as const, model: name });
export const agent = (key: string, over: Partial<PlanAgent> = {}): PlanAgent => ({
  key, role: 'builder', name: `Agent ${key}`, goal: key, checks: ['it works'], owns: [`src/${key}`], after: [], ...over,
});
export const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
  why: 'two parts',
  models: { harness: model('h'), foundation: model('f'), builder: model('b'), reviewer: model('r') },
  checks: [{ id: 'a', name: 'A works', proves: 'a', command: has('src/a/x', 'good') }],
  agents: [agent('a')],
  reviewers: [],
  atOnce: 5,
  repairRounds: 2,
  ...over,
});
export const approve = (over: Partial<RunSpec> = {}, contract = 'Goal: x') =>
  approvePlan('p', rig.repo, { contract, branch: 'feature/x', spec: spec(over) }, { activeRun, checkModel: async () => {} });

export async function act(ptyId: string, cwd: string, text: string): Promise<void> {
  const goal = (await listTasks()).find((t) => t.dir === cwd)!.goal;
  const turn = (rig.turns[goal] = (rig.turns[goal] ?? 0) + 1);
  const report = rig.acts[goal]?.({ dir: cwd, turn, text });
  if (!report) return;
  put(cwd, '.seshmux/report.json', JSON.stringify({ commit: git(cwd, 'rev-parse', 'HEAD'), summary: `turn ${turn}`, ...report }));
}

export function build(over: Partial<Parameters<typeof createRunEngine>[0]> = {}) {
  const listLivePtys = async () => rig.live;
  const starter = createStarter({
    resolveRepo: async () => rig.repo,
    listLivePtys,
    onChanged: () => {},
    activeRun,
    startSession: (async (o: { projectPath: string; firstPrompt: string; model?: string; noSubagents?: boolean }) => {
      const ptyId = `pty-${rig.live.length + 1}-${rig.started.length}`;
      rig.live.push({ ptyId, cwd: o.projectPath });
      rig.launches.push(o);
      rig.started.push((await listTasks()).find((t) => t.dir === o.projectPath)!.goal);
      await act(ptyId, o.projectPath, o.firstPrompt);
      return { ptyId, promptSent: true };
    }) as never,
  });
  let over_ = false; // set when the test is over, so that nothing new starts in its folders
  const engine = createRunEngine({
    resolveRepo: async () => rig.repo,
    listLivePtys,
    statusOf: (id) => rig.status[id] ?? 'idle',
    onChanged: () => {},
    startTask: (id) => starter.start(id, true),
    leadPty: async () => (rig.lead ? { ptyId: 'lead', token: 't' } : null),
    agentLimit: async () => rig.limit,
    write: async (ptyId, data) => {
      if (data === '\r') {
        const { to, text } = rig.told[rig.told.length - 1];
        if (to !== ptyId) return;
        if (ptyId !== 'lead') return act(ptyId, rig.live.find((p) => p.ptyId === ptyId)!.cwd, text);
        // Not awaited: the real lead answers through its tool, after this message is typed.
        rig.pending.push(
          (async () => {
            const now = await run();
            const d = rig.lead?.(now);
            if (d) await engine.decide('p', { proceed: true, answers: [], accept: [], forUser: [], instructions: '', ...d });
          })().catch(() => {}),
        );
        return;
      }
      rig.told.push({ to: ptyId, text: data });
    },
    ask: async (_dir, prompt, m) => {
      rig.asked.push({ prompt, model: m.model });
      const custom = rig.reply(prompt);
      if (typeof custom === 'string') return { provider: 'claude', text: custom };
      const checks = Array.from({ length: 9 }, (_, i) => ({ n: i + 1, result: 'met', evidence: 'seen' }));
      return { provider: 'claude', text: JSON.stringify(custom ?? { checks, defects: [], earlier: checks.map(({ n }) => ({ n, result: 'solved' })) }) };
    },
    quietMs: 0,
    graceMs: 0,
    enterMs: 0,
    ...over,
    whyNot: () => (over_ ? 'the test is over' : (over.whyNot?.() ?? null)),
  });
  rig.stops.push(async () => {
    over_ = true;
    await engine.settled();
  });
  return { engine, starter };
}

/** Ticks until `done`, as the server does every few seconds. */
export async function drive(engine: ReturnType<typeof build>['engine'], done: (r: Run) => boolean, max = 60): Promise<Run> {
  for (let i = 0; i < max; i++) {
    const now = await run();
    if (done(now)) return now;
    await engine.tick();
    await engine.settled();
    await Promise.all(rig.pending);
  }
  const now = await run();
  throw new Error(`did not get there: ${now.stage} ${now.status} ${now.note} ${JSON.stringify(now.agents)}`);
}
/** The user approves what the board shows them. */
export async function approveNow(engine: ReturnType<typeof build>['engine']): Promise<void> {
  const { id, commandsOffered } = await drive(engine, (r) => r.status === 'approve-commands' && !!r.commandsOffered);
  await engine.approveCommands(id, commandsOffered!);
}
/** The user keeps commits on the shared branch that the run did not make. */
export async function keep(engine: ReturnType<typeof build>['engine']): Promise<void> {
  const { id, questions } = await drive(engine, (r) => r.questions.some((q) => q.moved));
  await engine.answer(id, questions[0].id, 'Keep them');
}
export const reaches = (s: Run['status'], stage?: Run['stage']) => (r: Run) => r.status === s && (!stage || r.stage === stage);

beforeEach(() => {
  rig.root = mkdtempSync(join(tmpdir(), 'smx-run-'));
  rig.repo = join(rig.root, 'repo');
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = join(rig.root, 'cfg');
  for (const reset of [_resetPlansForTest, _resetTasksForTest, _resetRunsForTest]) reset();
  execFileSync('git', ['init', '-q', '-b', 'main', rig.repo]);
  git(rig.repo, 'config', 'user.email', 'test@example.com');
  git(rig.repo, 'config', 'user.name', 'Test');
  git(rig.repo, 'config', 'core.autocrlf', 'false');
  commit(
    rig.repo,
    'verify.js',
    `const [f, t] = process.argv.slice(2); let s = ''; try { s = require('fs').readFileSync(f, 'utf8'); } catch {} console.log(f, s); process.exit(s.trim() === t ? 0 : 1);`,
  );
  [rig.live, rig.started, rig.launches, rig.told, rig.asked, rig.pending] = [[], [], [], [], [], []];
  rig.status = {};
  rig.turns = {};
  rig.stops = [];
  rig.acts = { a: writes('src/a/x'), b: writes('src/b/x') };
  rig.reply = () => undefined;
  rig.lead = () => ({});
  rig.limit = 8;
});
afterEach(async () => {
  // A tick or a job that still runs writes into the folder that is removed next, and on Windows
  // its git processes keep that folder busy.
  await Promise.all(rig.stops.map((stop) => stop()));
  await Promise.all(rig.pending);
  for (const reset of [_resetPlansForTest, _resetTasksForTest, _resetRunsForTest]) reset();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(rig.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

export const decision = (over: Partial<StageDecision> = {}): StageDecision => ({ proceed: true, answers: [], accept: [], forUser: [], instructions: '', ...over });

/** Every stage in use: a harness, a foundation, two builders, a judged check and a reviewer. */
export const full = (): Partial<RunSpec> => {
  rig.acts.h = ({ dir }) => {
    commit(dir, 'checks/a.js', "require('fs').accessSync('src/a/x')");
    return { status: 'done', commands: [{ checkId: 'a', command: 'node checks/a.js', expect: 'fail' }] };
  };
  rig.acts.f = writes('lib/shared');
  return {
    checks: [
      { id: 'a', name: 'A works', proves: 'a' },
      { id: 'look', name: 'Looks right', proves: 'the layout matches' },
    ],
    agents: [
      agent('h', { role: 'harness', owns: ['checks'] }),
      agent('f', { role: 'foundation', owns: ['lib'] }),
      agent('a'),
      agent('b', { after: ['a'] }),
    ],
    reviewers: ['security'],
  };
};
