// The hook that keeps a run agent's edits inside its files: the real script, spawned with stdin, and
// the same cases given to the review's rule.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeProvider } from '../../server/lib/providers/claude';
import { outsideFiles } from '../../server/lib/review';

const claudeProvider = new ClaudeProvider();
let root: string;
let dir: string;
let scope: string;
let settings: string;
let hook: { command: string; args: string[] };

const owns = ['src/a', 'README.md'];
const frozen = ['shared', 'src/a/api.ts'];
const granted = ['src/b/one.ts'];

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'scope hook '));
  dir = path.join(root, 'tree');
  mkdirSync(path.join(dir, 'src', 'a'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
  symlinkSync(dir, path.join(root, 'link'), 'junction');
  scope = path.join(root, 'task.json');
  writeFileSync(scope, JSON.stringify({ dir, owns, frozen, granted }));
  const argv = claudeProvider.commands.withFileScope!(claudeProvider.commands.withModel(['claude', '--', 'goal'], 'm1'), scope);
  expect(argv).toEqual(['claude', expect.stringMatching(/^--settings=/), '--model=m1', '--', 'goal']); // one --settings, not two
  settings = argv[1].slice('--settings='.length);
  const { env, hooks } = JSON.parse(readFileSync(settings, 'utf8'));
  expect(env).toEqual({ CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' });
  const [group] = hooks.PreToolUse;
  expect(group.matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
  hook = group.hooks[0];
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (input: object | string, args = hook.args) =>
  spawnSync(hook.command, args, { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
/** The reason it was refused with, or null when it goes through. */
const refused = (file: string, key = 'file_path', args?: string[]): string | null => {
  const out = run({ cwd: dir, tool_name: 'Write', tool_input: { [key]: file } }, args);
  expect(out.status).toBe(0);
  if (!out.stdout) return null;
  const said = JSON.parse(out.stdout).hookSpecificOutput;
  expect(said).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
  return said.permissionDecisionReason;
};

describe('the file scope hook', () => {
  const cases = [
    'src/a/x.ts', 'src/a', 'src/a/deep/new.ts', 'README.md', 'src/b/one.ts', // its own or granted
    'src/ab/x.ts', 'src/b/two.ts', 'package.json', 'shared/types.ts', 'src/a/api.ts', 'readme.md',
  ];

  it('decides as the review does', async () => {
    const outside = await outsideFiles({ owns, dir } as never, { from: 'f', commit: 'c', frozen, granted }, async () => cases);
    expect(outside).toContain('shared/types.ts');
    expect(cases.filter((f) => refused(path.join(dir, f)))).toEqual(outside);
  });

  it('lets an agent of a run that owns nothing change nothing, as the review does', async () => {
    const none = path.join(root, 'none-owned.json');
    writeFileSync(none, JSON.stringify({ dir, owns: [], frozen: [], granted }));
    const outside = await outsideFiles({ dir, runId: 'r' } as never, { from: 'f', commit: 'c', granted }, async () => cases);
    expect(outside).toHaveLength(cases.length - 1);
    expect(cases.filter((f) => refused(path.join(dir, f), 'file_path', [hook.args[0], none]))).toEqual(outside);
    expect(refused(path.join(dir, '.seshmux', 'report.json'), 'file_path', [hook.args[0], none])).toBeNull();
  });

  it('names the file and says to report blocked', () => {
    const why = refused(path.join(dir, 'src', 'b', 'two.ts'))!;
    expect(why).toContain('src/b/two.ts');
    expect(why).toContain('not one of your files in this run');
    expect(why).toContain('"status":"blocked"');
  });

  it('reads notebook paths, relative paths and links', () => {
    expect(refused(path.join(dir, 'n.ipynb'), 'notebook_path')).toContain('n.ipynb');
    expect(refused('package.json')).toContain('package.json');
    expect(refused(path.join(root, 'link', 'package.json'))).toContain('package.json');
  });

  it('leaves alone what the review does not see', () => {
    for (const f of [path.join(dir, '.seshmux', 'report.json'), path.join(dir, 'dist', 'out.js'), path.join(root, 'notes.md')]) {
      expect(refused(f)).toBeNull();
    }
  });

  it('refuses the other checkouts of the project, by any path', () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    git('commit', '-q', '--allow-empty', '-m', 'x');
    const other = path.join(root, 'other tree');
    git('worktree', 'add', '-q', '--detach', other);
    try {
      expect(refused(path.join(other, 'src', 'a', 'x.ts'))).toContain('another checkout of this project');
      expect(refused('../other tree/README.md')).toContain('another checkout');
      expect(refused(path.join(root, 'notes.md'))).toBeNull(); // in no checkout
    } finally {
      git('worktree', 'remove', '--force', other);
    }
  });

  it('fails open', () => {
    const file = path.join(dir, 'package.json');
    const bad = path.join(root, 'bad.json');
    writeFileSync(bad, '{');
    for (const other of [path.join(root, 'none.json'), bad]) expect(refused(file, 'file_path', [hook.args[0], other])).toBeNull();
    for (const input of ['not json', {}, { tool_input: {} }]) {
      expect(run(input)).toMatchObject({ status: 0, stdout: '' });
    }
  });

  it('counts a grant at once', () => {
    const file = path.join(dir, 'package.json');
    expect(refused(file)).not.toBeNull();
    writeFileSync(scope, JSON.stringify({ dir, owns, frozen, granted: ['package.json'] }));
    expect(refused(file)).toBeNull();
  });
});
