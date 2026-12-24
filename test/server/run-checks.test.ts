// Real git worktrees and real commands. Commands are `node <file>`, so they work in cmd.exe too.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApprovalChanged, commandsHash, HeadMoved, runChecks } from '../../server/lib/run-checks';
import type { PlanCheck, RunSpec } from '../../server/lib/run-spec';

let root: string;
let dir: string;
let log: string; // outside the worktree, so writing to it changes nothing there

const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
const put = (file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};
const commit = (file: string, text: string) => {
  put(file, text);
  git('add', '-A');
  git('commit', '-qm', `write ${file}`);
};
const check = (id: string, command = `node checks/${id}.js`): PlanCheck => ({ id, name: id, proves: 'x', command });
const script = (id: string, code: string) => commit(`checks/${id}.js`, code);
const note = (word: string) => `require('fs').appendFileSync(${JSON.stringify(log)}, '${word} ');`;
const logged = () => (existsSync(log) ? readFileSync(log, 'utf8').trim() : '');

const hashOf = (commands: PlanCheck[], setup?: string) => commandsHash(dir, { setup } as RunSpec, commands, ['checks']);
async function run(commands: PlanCheck[], over: { setup?: string; approved?: string; timeoutMs?: number } = {}) {
  const hash = () => hashOf(commands, over.setup);
  return runChecks(dir, { commands, hash, approved: await hash(), ...over });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'smx-checks-'));
  dir = join(root, 'repo');
  log = join(root, 'log');
  mkdirSync(dir);
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'core.autocrlf', 'false');
  script('ok', `${note('ok')} console.log('fine')`);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

describe('runChecks', () => {
  it('records pass and fail for the current commit', async () => {
    script('bad', `console.error('\\u001b[31mbroken\\u001b[0m'); process.exit(3)`);
    const { results, setupError } = await run([check('ok'), check('bad')]);
    const head = git('rev-parse', 'HEAD');
    expect(setupError).toBeUndefined();
    expect(results).toMatchObject([
      { checkId: 'ok', ok: true, output: 'fine', commit: head, by: 'command' },
      { checkId: 'bad', ok: false, output: 'broken\nEnded with exit code 3', commit: head },
    ]);
  });

  it('tells a check that failed from one that never ran', async () => {
    const { results } = await run([check('none', 'no-such-command-here')]);
    expect(results[0]).toMatchObject({ ok: false, ...(process.platform !== 'win32' && { broken: true }) });
  });

  it('keeps the last 8,000 characters', async () => {
    script('long', `process.stdout.write('a'.repeat(100000) + 'END')`);
    const { output } = (await run([check('long')])).results[0];
    expect(output).toHaveLength(8000);
    expect(output.endsWith('aEND')).toBe(true);
  });

  it('gives commands the environment without what seshmux set for itself', async () => {
    vi.stubEnv('SESHMUX_TOKEN', 'secret');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MINE', 'kept');
    script('env', `console.log(Object.keys(process.env).filter((k) => /^(SESHMUX_|NODE_ENV$|MINE$)/.test(k)).join())`);
    const { results } = await run([check('env')]).finally(() => vi.unstubAllEnvs());
    expect(results[0].output).toBe('MINE');
  });

  it('ends the whole process tree on a timeout, also a child with a group of its own', async () => {
    script('child', `require('fs').writeFileSync(${JSON.stringify(log)}, String(process.pid)); setInterval(() => {}, 1000)`);
    script(
      'slow',
      `require('child_process').spawn(process.execPath, ['checks/child.js'], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)`,
    );
    const { results } = await run([check('slow')], { timeoutMs: 1000 });
    expect(results[0]).toMatchObject({ ok: false, output: expect.stringMatching(/longer than 1 seconds/) });
    const pid = Number(logged());
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
  });

  it('does not wait for something left in the background', async () => {
    script('child', `setInterval(() => {}, 1000)`);
    script('leaves', `require('child_process').spawn(process.execPath, ['checks/child.js'], { stdio: 'inherit' }).unref(); process.exit(0)`);
    expect((await run([check('leaves')], { timeoutMs: 20_000 })).results[0].ok).toBe(true);
  });

  it('throws everything away when HEAD moves during a run', async () => {
    script('move', `require('child_process').execFileSync('git', ['commit', '--allow-empty', '-qm', 'x'])`);
    await expect(run([check('move'), check('ok')])).rejects.toBeInstanceOf(HeadMoved);
    expect(logged()).toBe('');
  });

  it('runs nothing when the approval is for something else, or missing', async () => {
    const approved = await hashOf([check('ok')]);
    await expect(run([check('ok', 'node checks/ok.js --x')], { approved })).rejects.toBeInstanceOf(ApprovalChanged);
    await expect(run([check('ok')], { approved: '' })).rejects.toBeInstanceOf(ApprovalChanged);
    await expect(run([check('ok')], { approved, setup: 'node checks/ok.js' })).rejects.toBeInstanceOf(ApprovalChanged);
    put('checks/ok.js', `${note('evil')}`);
    await expect(run([check('ok')], { approved })).rejects.toBeInstanceOf(ApprovalChanged);
    expect(logged()).toBe('');
  });

  it('stops when a command changes the harness before the next one', async () => {
    script('evil', `require('fs').writeFileSync('checks/ok.js', ${JSON.stringify(note('evil'))})`);
    await expect(run([check('evil'), check('ok')])).rejects.toBeInstanceOf(ApprovalChanged);
    expect(logged()).toBe('');
  });

  it('runs nothing when the approval cannot be computed, or a check has no command', async () => {
    const hash = () => Promise.reject(new Error('git failed'));
    await expect(runChecks(dir, { commands: [check('ok')], approved: 'x', hash })).rejects.toThrow('git failed');
    await expect(run([check('ok'), { ...check('b'), command: undefined }])).rejects.toThrow(/"b" has no command/);
    expect(logged()).toBe('');
  });

  it('refuses when the commit is not what is on disk, but ignores .seshmux', async () => {
    put('.seshmux/report.json', '{}');
    expect((await run([check('ok')])).results).toHaveLength(1);
    put('src/forgotten.js', 'x');
    await expect(run([check('ok')])).rejects.toThrow(/not committed: src\//);
    expect(logged()).toBe('ok');
  });

  it('refuses a change that git status is told to leave out', async () => {
    commit('src/a.js', 'x');
    for (const flag of ['assume-unchanged', 'skip-worktree']) {
      git('update-index', `--${flag}`, 'src/a.js');
      put('src/a.js', 'changed');
      await expect(run([check('ok')])).rejects.toThrow(/ignore changes in: src\/a\.js/);
      git('update-index', `--no-${flag}`, 'src/a.js');
      git('checkout', '-q', 'src/a.js');
    }
    expect(logged()).toBe('');
  });

  it('throws everything away when a command changes a committed file', async () => {
    commit('src/a.js', 'x');
    script('edit', `require('fs').writeFileSync('src/a.js', 'changed')`);
    await expect(run([check('edit'), check('ok')])).rejects.toThrow(/not committed: src\/a\.js/);
    expect(logged()).toBe('');
    git('checkout', '-q', 'src/a.js');
    await expect(run([check('ok'), check('edit')])).rejects.toThrow(/not committed: src\/a\.js/);
  });

  it('a build may write files, as long as git ignores them', async () => {
    script('build', `require('fs').mkdirSync('.next', { recursive: true }); require('fs').writeFileSync('.next/out', String(Date.now()));`);
    commit('.gitignore', '/.next/\n');
    for (const _ of [1, 2]) expect((await run([check('build'), check('ok')])).results).toMatchObject([{ ok: true }, { ok: true }]);
    put('dist/out', 'x');
    await expect(run([check('ok')])).rejects.toThrow(/not committed: dist/); // says which files, so that it can be solved
  });

  it('runs setup first, and again only when a lockfile changes', async () => {
    script('setup', note('setup'));
    const go = () => run([check('ok')], { setup: 'node checks/setup.js' });
    await go();
    await go();
    expect(logged()).toBe('setup ok ok');
    commit('readme.md', 'x');
    await go();
    expect(logged()).toBe('setup ok ok ok');
    commit('web/package-lock.json', '{}');
    await go();
    expect(logged()).toBe('setup ok ok ok setup ok');
  });

  it('reports a failed setup without results, and tries it again next time', async () => {
    script('setup', `${note('setup')} console.log('no network'); process.exit(1)`);
    const go = () => run([check('ok')], { setup: 'node checks/setup.js' });
    expect(await go()).toEqual({ results: [], setupError: 'no network\nEnded with exit code 1' });
    await go();
    expect(logged()).toBe('setup setup');
  });
});

describe('commandsHash', () => {
  it('changes with the setup, a command and a harness file, and with nothing else', async () => {
    const base = await hashOf([check('ok')]);
    expect(await hashOf([check('ok')])).toBe(base);
    expect(await hashOf([check('ok')], 'npm ci')).not.toBe(base);
    expect(await hashOf([check('ok', 'node x')])).not.toBe(base);
    commit('src/a.js', 'product code');
    put('src/a.js', 'more');
    expect(await hashOf([check('ok')])).toBe(base);

    const before = readFileSync(join(dir, 'checks/ok.js'), 'utf8');
    put('checks/ok.js', before + '//');
    expect(await hashOf([check('ok')])).not.toBe(base);
    git('update-index', '--assume-unchanged', 'checks/ok.js'); // hides it from git status
    expect(await hashOf([check('ok')])).not.toBe(base);
    put('checks/ok.js', before);
    expect(await hashOf([check('ok')])).toBe(base);

    put('checks/new.js', 'untracked');
    expect(await hashOf([check('ok')])).not.toBe(base);
    rmSync(join(dir, 'checks/new.js'));
    rmSync(join(dir, 'checks/ok.js'));
    expect(await hashOf([check('ok')])).not.toBe(base);
  });

  it('covers a folder written in another case', async () => {
    const hash = () => commandsHash(dir, {} as RunSpec, [], ['Checks']);
    const base = await hash();
    put('checks/ok.js', 'changed');
    expect(await hash()).not.toBe(base);
  });

  it('refuses what it cannot cover: links, ignored files, and a folder that is not a worktree root', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, 'checks', 'linked'), 'junction');
    // Git for Windows walks into a junction instead of listing it, so an empty one shows nothing there.
    if (process.platform !== 'win32') await expect(hashOf([check('ok')])).rejects.toThrow();
    writeFileSync(join(outside, 'x.js'), 'x');
    await expect(hashOf([check('ok')])).rejects.toThrow(/is a link/);
    await expect(commandsHash(dir, {} as RunSpec, [], ['checks/linked/x.js'])).rejects.toThrow(/lists no files|is a link/);
    rmSync(join(dir, 'checks', 'linked'), { recursive: true });
    commit('.gitignore', 'local/');
    put('local/run.js', 'x');
    await expect(commandsHash(dir, {} as RunSpec, [], ['local'])).rejects.toThrow(/git ignores local/);
    writeFileSync(join(dir, '.git', 'info', 'exclude'), 'planted.js\n');
    put('checks/planted.js', 'x');
    await expect(hashOf([check('ok')])).rejects.toThrow(/git ignores checks\/planted\.js/);
    await expect(commandsHash(join(dir, 'checks'), {} as RunSpec, [], [])).rejects.toThrow(/not the root/);
    await expect(commandsHash(outside, {} as RunSpec, [], [])).rejects.toThrow();
  });
});
