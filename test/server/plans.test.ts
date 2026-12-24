// A project's plan end to end on a real git repo: approval, the shared branch, tasks that wait
// for each other, and merging reviewed work. Only the agents and the reviewer are fake.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetPlansForTest, approvePlan, approvedContract, getPlan, proposePlan } from '../../server/lib/plans';
import type { RunSpec } from '../../server/lib/run-spec';
import { createReviewer } from '../../server/lib/review';
import { createStarter } from '../../server/lib/task-start';
import { _resetTasksForTest, addTask, checkAfter, listTasks, removeTask, updateTask, type Task } from '../../server/lib/tasks';
import { remove } from '../../server/lib/workspaces';

let root: string;
let repo: string;
let prev: string | undefined;
let live: { ptyId: string; cwd: string }[];
let prompts: string[];
let written: string[];
let verdicts: string[]; // what the reviewer says about the one check, in order
let onSend: () => void;
let run: { id: string } | null; // the project's active run

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', `write ${file}`);
};
const get = async (id: string) => (await listTasks()).find((t) => t.id === id)!;
const add = (goal: string, over: Partial<Task> = {}) =>
  addTask({ projectId: 'p', goal, checks: [{ text: 'ok', done: false }], provider: 'claude', ...over });

/** One foundation and one builder. Fresh on every call, so a test can change it. */
const spec = (): RunSpec => ({
  why: 'two parts',
  models: {
    foundation: { provider: 'claude', model: 'haiku' },
    builder: { provider: 'claude', model: 'haiku' },
    reviewer: { provider: 'claude', model: 'sonnet' },
  },
  checks: [{ id: 'ok', name: 'works', proves: 'it works', command: 'npm test' }],
  agents: [
    { key: 'base', role: 'foundation', name: 'Base', goal: 'g', checks: [], owns: ['src/base'], after: [] },
    { key: 'api', role: 'builder', name: 'Api', goal: 'g', checks: [], owns: ['src/api'], after: [] },
  ],
  reviewers: [],
  atOnce: 2,
  repairRounds: 2,
});

function build() {
  const listLivePtys = async () => live;
  const starter = createStarter({
    resolveRepo: async () => repo,
    listLivePtys,
    activeRun: async () => run,
    onChanged: () => {},
    startSession: (async (o: { projectPath: string; firstPrompt: string }) => {
      const ptyId = `pty-${live.length + 1}`;
      live.push({ ptyId, cwd: o.projectPath });
      prompts.push(o.firstPrompt);
      return { ptyId, tabMeta: { ptyId, provider: 'claude' }, promptSent: true };
    }) as never,
  });
  const reviewer = createReviewer({
    listLivePtys,
    activeRun: async () => run,
    statusOf: () => 'idle',
    onChanged: () => {},
    onMerged: () => void starter.advance(),
    write: async (_p, data) => {
      written.push(data);
      if (data === '\r') onSend();
    },
    ask: async (_t, prompt) => {
      prompts.push(prompt);
      const result = verdicts.shift() ?? 'met';
      return { provider: 'codex', text: JSON.stringify({ checks: [{ n: 1, result, evidence: 'x' }], defects: [] }) };
    },
    pollMs: 1,
  });
  const review = async (id: string) => {
    await reviewer.start(await get(id));
    await vi.waitFor(() => expect(reviewer.phaseOf(id)).toBeUndefined(), { timeout: 15_000 });
  };
  return { starter, reviewer, review };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'smx-plans-'));
  repo = join(root, 'repo');
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = join(root, 'cfg');
  _resetPlansForTest();
  _resetTasksForTest();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  commit(repo, 'a.txt', 'one\n');
  live = [];
  prompts = [];
  written = [];
  verdicts = [];
  onSend = () => {};
  run = null;
});
afterEach(() => {
  _resetPlansForTest();
  _resetTasksForTest();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the plan', () => {
  it('holds back the lead’s agents until the user approves that exact text', async () => {
    const { starter } = build();
    await proposePlan('p', repo, { contract: 'Goal: x', branch: 'feature/x' });
    expect(await getPlan('p')).toMatchObject({ contract: 'Goal: x', approved: false, branch: 'feature/x' });
    expect(await approvedContract('p')).toBe('');
    expect(git(repo, 'branch', '--list', 'feature/x')).toBe(''); // nothing made yet
    const { id } = await add('work', { fromLead: true });
    await expect(starter.start(id)).rejects.toThrow(/approve the plan/);

    await approvePlan('p', repo, { contract: 'Goal: y', branch: 'feature/x' });
    expect(await approvedContract('p')).toBe('Goal: y');
    await starter.start(id);
    expect(prompts[0]).toContain('Goal: y');
    expect(git(repo, 'status', '--porcelain')).toBe(''); // .seshmux stays ignored

    // Edited behind the user's back, by the lead's tool or straight in the file.
    writeFileSync((await getPlan('p'))!.file, 'Goal: z');
    expect((await getPlan('p'))!.approved).toBe(false);
    expect(await approvedContract('p')).toBe('');
  });

  // Windows needs special rights to link a file.
  it.skipIf(process.platform === 'win32')('never reads or writes the contract through a link', async () => {
    const target = join(root, 'secret');
    writeFileSync(target, 'secret');
    const file = join(repo, '.seshmux', 'contract.md');
    const link = () => {
      rmSync(file, { force: true });
      symlinkSync(target, file);
    };
    mkdirSync(join(repo, '.seshmux'));
    for (const save of [proposePlan, approvePlan]) {
      link();
      await save('p', repo, { contract: 'Goal: x' });
      expect(readFileSync(target, 'utf8')).toBe('secret');
      expect(lstatSync(file).isFile()).toBe(true);
      expect((await getPlan('p'))!.contract).toBe('Goal: x');
    }
    expect(await approvedContract('p')).toBe('Goal: x');

    link();
    expect(await getPlan('p')).toMatchObject({ contract: '', approved: false });
    writeFileSync(target, 'Goal: x'); // not even when the text is the approved one
    expect((await getPlan('p'))!.approved).toBe(false);

    await approvePlan('p', repo, {}); // removes the link, not its target
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe('Goal: x');
  });

  it('refuses a linked .seshmux folder, and then changes nothing', async () => {
    await approvePlan('p', repo, { contract: 'Goal: x' });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'contract.md'), 'Goal: x');
    rmSync(join(repo, '.seshmux'), { recursive: true });
    symlinkSync(outside, join(repo, '.seshmux'), 'junction');

    expect(await getPlan('p')).toMatchObject({ contract: '', approved: false });
    await expect(proposePlan('p', repo, { contract: 'Goal: y' })).rejects.toThrow(/not a folder/);
    await expect(approvePlan('p', repo, { contract: 'Goal: y', branch: 'feature/x' })).rejects.toThrow(/not a folder/);
    await expect(approvePlan('p', repo, {})).rejects.toThrow(/not a folder/);
    expect(git(repo, 'branch', '--list', 'feature/x')).toBe('');
    expect(await getPlan('p')).not.toBeNull();
    expect(readdirSync(outside)).toEqual(['contract.md']);
    expect(readFileSync(join(outside, 'contract.md'), 'utf8')).toBe('Goal: x');
  });

  it('the same text with a new branch still needs a fresh approval', async () => {
    await approvePlan('p', repo, { contract: 'Goal: x' });
    await proposePlan('p', repo, { contract: 'Goal: x' });
    expect((await getPlan('p'))!.approved).toBe(true);
    await proposePlan('p', repo, { contract: 'Goal: x', branch: 'feature/x' });
    expect((await getPlan('p'))!.approved).toBe(false);
  });

  it('refuses bad, taken and second branch names, and saves nothing then', async () => {
    for (const branch of ['-x', 'a..b', 'a b', '@{-1}', 'x.lock']) {
      await expect(approvePlan('p', repo, { contract: 'c', branch })).rejects.toThrow(/valid branch name/);
    }
    await expect(approvePlan('p', repo, { contract: 'c', branch: 'main' })).rejects.toThrow(/already exists/);
    expect(await getPlan('p')).toBeNull();
    await approvePlan('p', repo, { contract: 'c', branch: 'feature/x' });
    await expect(approvePlan('p', repo, { contract: 'c', branch: 'feature/y' })).rejects.toThrow(/Finish the shared branch/);
  });
});

describe('a plan with agents', () => {
  const branch = 'feature/x';
  const contract = 'Goal: x';

  it('is approved as a whole: any change to the spec needs a new approval', async () => {
    expect(await approvePlan('p', repo, { contract, branch, spec: spec() })).toBe(true);
    expect(await getPlan('p')).toMatchObject({ approved: true, spec: { why: 'two parts' } });
    expect(await approvePlan('p', repo, { contract, branch, spec: spec() })).toBe(false); // nothing new
    const changes: ((s: RunSpec) => void)[] = [
      (s) => (s.why = 'other'),
      (s) => (s.models.builder.model = 'opus'),
      (s) => (s.setup = 'npm ci'),
      (s) => (s.checks[0].command = 'rm -rf x'),
      (s) => (s.agents[1].goal = 'other'),
      (s) => s.reviewers.push('security'),
      (s) => (s.atOnce = 3),
      (s) => (s.repairRounds = 1),
    ];
    for (const change of changes) {
      const next = spec();
      change(next);
      await proposePlan('p', repo, { contract, branch, spec: next });
      expect((await getPlan('p'))!.approved, String(change)).toBe(false);
      await proposePlan('p', repo, { contract, branch, spec: spec() });
      expect((await getPlan('p'))!.approved).toBe(true);
    }
    await proposePlan('p', repo, { contract, branch, spec: null });
    expect(await getPlan('p')).toMatchObject({ approved: false, spec: undefined });
  });

  it('a plan approved before specs existed stays approved', async () => {
    await approvePlan('p', repo, { contract, branch });
    const file = join(root, 'cfg', 'plans.json');
    const saved = JSON.parse(readFileSync(file, 'utf8')).plans[0];
    expect(saved.approved).toBe(createHash('sha256').update(contract).digest('hex'));
    expect(saved).not.toHaveProperty('spec');
    expect((await getPlan('p'))!.approved).toBe(true);
  });

  it('never drops or approves the agents for a caller that does not mention them', async () => {
    await proposePlan('p', repo, { contract, branch, spec: spec() });
    await expect(approvePlan('p', repo, { contract, branch })).rejects.toThrow(/has agents/);
    await expect(proposePlan('p', repo, { contract, branch })).rejects.toThrow(/has agents/);
    expect(await getPlan('p')).toMatchObject({ approved: false, spec: { why: 'two parts' } });
  });

  it('says exactly what is wrong, and saves nothing', async () => {
    const bad = spec();
    bad.models.reviewer.model = 'gpt-a';
    await expect(proposePlan('p', repo, { contract, branch, spec: bad })).rejects.toThrow(/reviewer model.*gpt-a.*haiku/);
    await expect(proposePlan('p', repo, { contract, spec: spec() })).rejects.toThrow(/shared branch/);
    const overlap = spec();
    overlap.agents[1].owns = ['src/base/x.ts'];
    await expect(approvePlan('p', repo, { contract, branch, spec: overlap })).rejects.toThrow(/Api may not own/);
    expect(await getPlan('p')).toBeNull();
    expect(git(repo, 'branch', '--list', branch)).toBe('');
  });

  it('during a run, an agent that has started keeps its role, files and model', async () => {
    const base = await add('base');
    const api = await add('api');
    await updateTask(base.id, { state: 'done' });
    const activeRun = async () => ({ id: 'r', spec: spec(), taskIds: { base: base.id, api: api.id } });
    const propose = (change: (s: RunSpec) => void) => {
      const next = spec();
      change(next);
      return proposePlan('p', repo, { contract, branch, spec: next }, { activeRun });
    };
    // The builder has not started, so all of it can still change.
    await propose((s) => (s.agents[1].owns = ['src/other']));
    await propose((s) => (s.models.builder.model = 'opus'));
    await expect(propose((s) => s.agents.shift())).rejects.toThrow(/Base \(base\) has already started.*stay in the plan/);
    await expect(propose((s) => s.agents[0].owns.push('src/b'))).rejects.toThrow(/files must stay: src\/base/);
    await expect(propose((s) => (s.models.foundation!.model = 'opus'))).rejects.toThrow(/model must stay claude haiku/);
    await expect(propose((s) => (s.agents[0].role = 'harness'))).rejects.toThrow(/no model|role must stay/);
    const drop = (spec: unknown) => approvePlan('p', repo, { contract, branch, spec }, { activeRun });
    await expect(drop(null)).rejects.toThrow(/stay in the plan/);
    await expect(approvePlan('p', repo, {}, { activeRun })).rejects.toThrow(/stay in the plan/);
    await updateTask(api.id, { state: 'started' });
    await expect(propose((s) => (s.models.builder.model = 'opus'))).rejects.toThrow(/Api .*builder model/);
  });

  it('once its branch is finished, only the contract is left, still approved', async () => {
    await approvePlan('p', repo, { contract, branch, spec: spec() });
    const { dir } = (await getPlan('p'))!;
    commit(dir!, 'b.txt', 'new\n');
    await remove(dir!, { mode: 'merge' });
    expect(await getPlan('p')).toMatchObject({ approved: true, branch: undefined, dir: undefined, spec: undefined });
    await approvePlan('p', repo, { contract }); // no spec to send any more
  }, 30_000);
});

describe('work on a shared branch', () => {
  beforeEach(() => approvePlan('p', repo, { contract: 'Goal: x', branch: 'feature/x' }));

  it('a passed review is merged there, and the task that waited starts from it', async () => {
    const { starter, review } = build();
    const first = await add('first');
    const second = await add('second', { after: [first.id] });
    expect(await starter.start(second.id)).toEqual({ queued: true });
    expect(live).toHaveLength(0);
    await starter.start(first.id);
    const { dir } = await get(first.id);
    commit(dir!, 'b.txt', 'new\n');

    const main = git(repo, 'rev-parse', 'HEAD');
    await review(first.id);
    expect(await get(first.id)).toMatchObject({ state: 'done', merged: true, base: 'feature/x' });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(main); // the user's branch never moves
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);

    await vi.waitFor(async () => expect((await get(second.id)).state).toBe('started'), { timeout: 15_000 });
    const started = await get(second.id);
    expect(started.queued).toBeUndefined();
    expect(readFileSync(join(started.dir!, 'b.txt'), 'utf8')).toBe('new\n');
    // Only its own work is reviewed, not what it started from.
    commit(started.dir!, 'c.txt', 'mine\n');
    await updateTask(second.id, { owns: ['c.txt'] });
    await review(second.id);
    expect(await get(second.id)).toMatchObject({ state: 'done', merged: true });

    // The user finishes the branch the normal way; later work starts from main again.
    await remove((await getPlan('p'))!.dir!, { mode: 'merge' });
    expect(existsSync(join(repo, 'c.txt'))).toBe(true);
    expect(await getPlan('p')).toMatchObject({ approved: true, branch: undefined, dir: undefined });
  }, 60_000);

  it('a single task started during a run stays outside it, also after the run ends', async () => {
    const { starter, review } = build();
    const shared = (await getPlan('p'))!;
    commit(shared.dir!, 'run.txt', 'run\n');
    run = { id: 'r' };
    const single = await add('single');
    const part = await add('part', { runId: 'r', role: 'builder', model: 'haiku' });
    await starter.start(single.id);
    await starter.start(part.id);

    const task = await get(single.id);
    expect(task).toMatchObject({ standalone: true });
    expect(task.base).toBeUndefined();
    expect(existsSync(join(task.dir!, 'run.txt'))).toBe(false);
    expect(prompts[0]).not.toContain('<plan>');
    expect(await get(part.id)).toMatchObject({ base: 'feature/x' });
    expect((await get(part.id)).standalone).toBeUndefined();
    expect(prompts[1]).toContain('<plan>');

    run = null;
    live = [];
    prompts = [];
    await starter.start(single.id);
    commit(task.dir!, 'b.txt', 'new\n');
    await review(single.id);
    expect(prompts).toHaveLength(2);
    expect(prompts.join()).not.toContain('<plan>');
    expect(await get(single.id)).toMatchObject({ state: 'started', review: { verdict: 'pass' } }); // not merged
  }, 60_000);

  it('a conflict goes back to the agent, and its fix is reviewed and merged', async () => {
    const { starter, review } = build();
    const one = await add('one');
    const two = await add('two');
    await starter.start(one.id);
    await starter.start(two.id);
    const dir = (await get(two.id)).dir!;
    commit((await get(one.id)).dir!, 'a.txt', 'from one\n');
    commit(dir, 'a.txt', 'from two\n');
    await review(one.id);
    onSend = () => {
      expect(() => git(dir, 'merge', 'feature/x')).toThrow();
      commit(dir, 'a.txt', 'from one\nfrom two\n');
    };
    await review(two.id);
    expect(written[0]).toContain('- "a.txt"');
    expect(await get(two.id)).toMatchObject({ state: 'done', merged: true, review: { attempt: 2 } });
    const shared = (await getPlan('p'))!.dir!;
    expect(readFileSync(join(shared, 'a.txt'), 'utf8')).toBe('from one\nfrom two\n');
    expect(git(shared, 'status', '--porcelain')).toBe('');
  }, 60_000);

  it('never merges by itself what the reviewer could not confirm; the user can', async () => {
    const { starter, reviewer, review } = build();
    const { id } = await add('one');
    await starter.start(id);
    const { dir } = await get(id);
    commit(dir!, 'b.txt', 'new\n');
    await expect(reviewer.merge(await get(id))).rejects.toThrow(/passed its latest review/);
    verdicts = ['unverified'];
    await review(id);
    expect(await get(id)).toMatchObject({ state: 'started', reviewNote: expect.stringMatching(/could not confirm 1 check\./) });
    commit(dir!, 'b.txt', 'sneaked in\n');
    await expect(reviewer.merge(await get(id))).rejects.toThrow(/passed its latest review/);
    git(dir!, 'reset', '-q', '--hard', 'HEAD~1');
    await reviewer.merge(await get(id));
    expect(await get(id)).toMatchObject({ state: 'done', merged: true });
  }, 60_000);

  it('leaves edits in the shared folder alone', async () => {
    const { starter, review } = build();
    const { id } = await add('one');
    await starter.start(id);
    commit((await get(id)).dir!, 'b.txt', 'new\n');
    const shared = (await getPlan('p'))!.dir!;
    writeFileSync(join(shared, 'a.txt'), 'by hand\n');
    await review(id);
    expect((await get(id)).reviewNote).toMatch(/uncommitted changes/);
    expect(readFileSync(join(shared, 'a.txt'), 'utf8')).toBe('by hand\n');
  }, 60_000);
});

it('tasks cannot wait for each other, for a stranger, or be freed by a deletion', async () => {
  const { starter } = build();
  const a = await add('a');
  const b = await add('b', { after: [a.id] });
  const other = await add('other', { projectId: 'q' });
  const tasks = await listTasks();
  expect(() => checkAfter([b.id], 'p', tasks, a.id)).toThrow(/wait for each other/);
  expect(() => checkAfter([a.id], 'p', tasks, a.id)).toThrow(/wait for each other/);
  expect(() => checkAfter([other.id], 'p', tasks)).toThrow(/no task/);
  await starter.start(b.id);
  await removeTask(a.id);
  await starter.advance();
  expect(await get(b.id)).toMatchObject({ state: 'todo', queued: true });
});
