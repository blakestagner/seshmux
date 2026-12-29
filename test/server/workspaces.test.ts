import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import * as ws from '../../server/lib/workspaces';
import { canSymlink } from '../helpers/platform';

// `git worktree list --porcelain` ALWAYS emits forward-slash paths, even on Windows, while
// node's realpathSync()/record.dir use the native separator (backslash on Windows). Mirrors
// the product's gitPath() (server/lib/workspaces.ts) at the comparison sites below — without
// it these compare backslash paths against forward-slash ones and never match, which is a
// test-side bug (off-by-one exclusion / false "orphan"), not a product one.
function gitPathOf(p: string): string {
  return p.split(path.sep).join('/');
}

let configDir: string;
let repo: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd }).toString();
}

function initRepo(dir: string): void {
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

// workspaces.ts reads configDir() lazily per-call (via server/daemon-client's
// process.env read), so a single static import + per-test env var swap gives
// every test its own isolated workspaces.json + worktrees root — no need to
// re-import the module.
async function freshWorkspaces() {
  return ws;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'seshmux-cfg-'));
  process.env.SESHMUX_CONFIG_DIR = configDir;
  repo = mkdtempSync(join(tmpdir(), 'seshmux-repo-'));
  initRepo(repo);
});

afterEach(() => {
  delete process.env.SESHMUX_CONFIG_DIR;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe('workspaces.create', () => {
  it('creates a worktree + branch named agent/<slug>-<n> off the default branch', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);
    expect(existsSync(dir)).toBe(true);
    expect(branch).toMatch(/^agent\/[a-z]+-[a-z]+-1$/);
    // worktree has its own checkout of the repo content.
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
    // Recorded in workspaces.json.
    const records = await ws.list(repo);
    expect(records).toHaveLength(1);
    // Both paths are canonicalized: git reports realpaths, so records built from `git worktree
    // list` (reconcile's adopt half) must key identically to ones create() writes.
    // .native: match the flavor the product canonicalizes with (canon() -> fs/promises
    // realpath). The JS realpathSync leaves Windows 8.3 short names unexpanded, so where
    // tmpdir() is an 8.3 path (windows-latest: C:\Users\RUNNER~1\...) this expected the
    // SHORT spelling while record.project holds the LONG one. Identity on posix.
    expect(records[0]).toMatchObject({ dir, branch, project: realpathSync.native(repo) });
  });

  it('rejects a non-git directory', async () => {
    const ws = await freshWorkspaces();
    const notRepo = mkdtempSync(join(tmpdir(), 'seshmux-notrepo-'));
    await expect(ws.create(notRepo)).rejects.toThrow(/not a git repo/);
    rmSync(notRepo, { recursive: true, force: true });
  });

  it('two workspaces on the same repo get distinct slugs/dirs (parallel-safe)', async () => {
    const ws = await freshWorkspaces();
    const a = await ws.create(repo);
    const b = await ws.create(repo);
    expect(a.dir).not.toBe(b.dir);
    expect(a.branch).not.toBe(b.branch);
    const records = await ws.list(repo);
    expect(records).toHaveLength(2);
  });

  it('avoids a branch kept by a finished workspace whose record is gone (S4-3)', async () => {
    // Deterministic: fill the ENTIRE `agent/<slug>-1` namespace with real git branches that
    // have NO workspaces.json record (exactly the 'keep'-finished state). Whatever slug
    // create() draws, its -1 is already taken on disk but invisible to a record-only scan —
    // so create MUST consult git branches and bump past it, or `worktree add -b` throws raw.
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const refsDir = join(repo, '.git', 'refs', 'heads', 'agent');
    mkdirSync(refsDir, { recursive: true });
    const adjectives = ['quiet','brisk','amber','calm','swift','bold','lucid','mellow','crisp','still','keen','sunny','misty','sharp','gentle','vivid'];
    const nouns = ['otter','falcon','ember','birch','heron','cove','meadow','quartz','willow','harbor','lantern','thistle','ridge','coral','sparrow','ferry'];
    for (const a of adjectives) for (const n of nouns) writeFileSync(join(refsDir, `${a}-${n}-1`), head + '\n');

    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo); // must not throw
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
    expect(branch).toMatch(/^agent\/[a-z]+-[a-z]+-[2-9]\d*$/); // bumped past the taken -1
  });

  it('does not touch the main tree even with uncommitted changes there', async () => {
    writeFileSync(join(repo, 'dirty.txt'), 'wip');
    const ws = await freshWorkspaces();
    await ws.create(repo);
    expect(existsSync(join(repo, 'dirty.txt'))).toBe(true); // untouched
    const status = git(repo, ['status', '--porcelain']);
    expect(status).toContain('dirty.txt');
  });
});

describe('.worktreeinclude', () => {
  it('copies only ignored files it names, and finishing leaves no second copy of them', async () => {
    writeFileSync(join(repo, '.gitignore'), '.env*\nsecret.key\nnode_modules/\n');
    writeFileSync(join(repo, '.worktreeinclude'), '.env*\nREADME.md\nplain.txt\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    mkdirSync(join(repo, 'app'));
    for (const f of ['.env', 'app/.env.local', 'secret.key', 'plain.txt']) writeFileSync(join(repo, f), f);
    if (canSymlink()) symlinkSync(join(repo, 'secret.key'), join(repo, '.env.link'));

    const { dir } = await ws.create(repo);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('.env');
    expect(existsSync(join(dir, 'app/.env.local'))).toBe(true);
    for (const f of ['secret.key', 'plain.txt', '.env.link']) expect(existsSync(join(dir, f))).toBe(false);
    expect(await ws.dirtyCount(dir)).toBe(0);

    writeFileSync(join(dir, 'app/.env.local'), 'changed');
    const { leftovers } = await ws.remove(dir, { mode: 'keep' });
    expect(readFileSync(join(leftovers!, 'app/.env.local'), 'utf8')).toBe('changed');
    expect(existsSync(join(leftovers!, '.env'))).toBe(false);
  });

  it('copies nothing without that file', async () => {
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    writeFileSync(join(repo, '.env'), 'x');
    const { dir } = await ws.create(repo);
    expect(existsSync(join(dir, '.env'))).toBe(false);
  });
});

describe('workspaces.dirtyCount', () => {
  it('counts modified files in the worktree', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    expect(await ws.dirtyCount(dir)).toBe(0);
    writeFileSync(join(dir, 'new.txt'), 'hi');
    expect(await ws.dirtyCount(dir)).toBe(1);
  });
});

describe('workspaces.remove', () => {
  // On Windows git then deletes the files, forgets the worktree and fails on the folder.
  const holdFolder = (cwd: string, ms: number) =>
    new Promise<void>((ready) => {
      const child = spawn(process.execPath, ['-e', `console.log(1);setTimeout(()=>{},${ms})`], { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      child.stdout.once('data', () => ready());
    });

  it.each(['keep', 'merge', 'discard'] as const)('%s: waits for a program that still has the folder open', async (mode) => {
    const { dir, branch } = await ws.create(repo);
    writeFileSync(join(dir, 'done.txt'), 'x');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'work']);
    await holdFolder(dir, 2500);
    await ws.remove(dir, { mode, force: true });
    expect(existsSync(dir)).toBe(false);
    expect(await ws.list(repo)).toEqual([]);
    expect(git(repo, ['branch', '--list', branch]).includes(branch)).toBe(mode !== 'discard');
    expect(existsSync(join(repo, 'done.txt'))).toBe(mode === 'merge');
  }, 30_000);

  it('ends what runs in the folder only when nothing can refuse any more', async () => {
    const { dir } = await ws.create(repo);
    const freed: string[] = [];
    const freeFolder = async (d: string) => {
      expect(existsSync(join(d, '.git'))).toBe(true);
      freed.push(d);
    };
    writeFileSync(join(dir, 'README.md'), 'theirs');
    for (const mode of ['keep', 'merge', 'discard'] as const) await expect(ws.remove(dir, { mode, freeFolder })).rejects.toThrow();
    git(dir, ['commit', '-qam', 'theirs']);
    writeFileSync(join(repo, 'README.md'), 'ours');
    git(repo, ['commit', '-qam', 'ours']);
    await expect(ws.remove(dir, { mode: 'merge', freeFolder })).rejects.toThrow(); // a conflict
    expect(freed).toEqual([]);
    await ws.remove(dir, { mode: 'keep', freeFolder });
    expect(freed).toEqual([dir]);
  });

  it.each(['keep', 'merge', 'discard'] as const)('%s: keeps what the agent writes until its terminal is closed', async (mode) => {
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    const { dir } = await ws.create(repo);
    if (mode !== 'discard') {
      writeFileSync(join(dir, 'done.txt'), 'x');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'work']);
    }
    const edit = async (d: string) => writeFileSync(join(d, 'README.md'), 'late');
    await expect(ws.remove(dir, { mode, freeFolder: edit })).rejects.toThrow(/uncommitted changes/);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('late');
    if (mode === 'discard') return;
    git(dir, ['commit', '-qam', 'late']);
    const { leftovers } = await ws.remove(dir, { mode, freeFolder: async (d) => writeFileSync(join(d, '.env'), 'late') });
    expect(readFileSync(join(leftovers!, '.env'), 'utf8')).toBe('late');
  });

  it.each(['keep', 'merge', 'discard'] as const)('%s: never deletes what a linked folder points to', async (mode) => {
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'ignore']);
    mkdirSync(join(repo, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(repo, 'node_modules/pkg/index.js'), 'x');
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'done.txt'), 'x');
    git(dir, ['add', 'done.txt']);
    git(dir, ['commit', '-q', '-m', 'work']);
    // A junction on Windows. Inside a real folder, because on posix `node_modules/` does not ignore a link.
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(join(repo, 'node_modules/pkg'), join(dir, 'node_modules/pkg'), 'junction');
    await ws.remove(dir, { mode, force: true });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(repo, 'node_modules/pkg/index.js'), 'utf8')).toBe('x');
  });

  it.each(['keep', 'merge'] as const)('%s: finishes a removal that stopped halfway, but never deletes files it does not know', async (mode) => {
    const { dir } = await ws.create(repo);
    git(repo, ['worktree', 'remove', '--force', dir]);
    mkdirSync(dir);
    writeFileSync(join(dir, 'mine.txt'), 'x');
    await expect(ws.remove(dir, { mode })).rejects.toThrow(/has files in it/);
    expect(existsSync(join(dir, 'mine.txt'))).toBe(true);
    rmSync(join(dir, 'mine.txt'));
    await ws.remove(dir, { mode });
    expect(existsSync(dir)).toBe(false);
    expect(await ws.list(repo)).toEqual([]);
  });

  it('a git that takes too long is really ended, with the programs it started', async () => {
    const mark = join(repo, 'late').replace(/\\/g, '/');
    const slow = `!"${process.execPath.replace(/\\/g, '/')}" -e "setTimeout(()=>require('fs').writeFileSync('${mark}',''),4000)"`;
    const t0 = Date.now();
    await expect(ws.git(repo, ['-c', `alias.slow=${slow}`, 'slow'], 1000)).rejects.toMatchObject({ killed: true });
    expect(Date.now() - t0).toBeLessThan(4000);
    if (process.platform !== 'win32') return; // there only git itself is ended, so that it can clean up
    await new Promise((r) => setTimeout(r, 4500));
    expect(existsSync(mark)).toBe(false);
  }, 20_000);

  it('merge: merges the branch into the default branch and removes the worktree', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);
    writeFileSync(join(dir, 'feature.txt'), 'new feature');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'add feature']);

    await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true); // merged into main tree
    const log = git(repo, ['log', '--oneline', '-1']);
    expect(log).toMatch(/merge/i);
    // Branch survives a merge (only worktree removed).
    const branches = git(repo, ['branch', '--list', branch]);
    expect(branches).toContain(branch.replace('agent/', 'agent/'));
    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('merge failure (conflict) leaves worktree + branch + record intact', async () => {
    // Both sides must diverge from a COMMON ancestor for git to see a real
    // conflict — branching off main after main already changed the file just
    // gives the workspace branch a clean fast-forward-content merge.
    writeFileSync(join(repo, 'conflict.txt'), 'base version');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'add conflict.txt']);

    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);

    writeFileSync(join(repo, 'conflict.txt'), 'main version');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'main edits conflict.txt']);

    writeFileSync(join(dir, 'conflict.txt'), 'workspace version');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'workspace edits conflict.txt']);

    await expect(ws.remove(dir, { mode: 'merge' })).rejects.toThrow();
    expect(existsSync(dir)).toBe(true); // worktree untouched on failure
    expect(await ws.list(repo)).toHaveLength(1); // record untouched
  });

  it('merge: refuses when tracked files have uncommitted edits, destroying nothing (R5-1)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'feature.txt'), 'committed');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'commit one']);
    // Agent then kept editing a TRACKED file without committing. A merge moves commits, not
    // these edits — force-removing would destroy them while reporting success.
    writeFileSync(join(dir, 'feature.txt'), 'edits the agent never committed');

    await expect(ws.remove(dir, { mode: 'merge' })).rejects.toThrow(/uncommitted changes/i);

    expect(readFileSync(join(dir, 'feature.txt'), 'utf8')).toBe('edits the agent never committed');
    expect(existsSync(dir)).toBe(true);
    expect(await ws.list(repo)).toHaveLength(1); // record intact, retryable
  });

  it('merge: force-removes the worktree once the work is committed and merged, even with untracked build artifacts left behind (S4-4)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'feature.txt'), 'new feature');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'add feature']);
    // Untracked leftovers: the work IS committed, so these are artifacts — they must not
    // block the merge (guarding on any-dirty re-broke exactly this case).
    writeFileSync(join(dir, 'scratch.log'), 'build junk');

    await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true); // committed work merged
    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('merge: preserves UNTRACKED files to leftovers instead of destroying them (R5-1 other half)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'feature.txt'), 'new feature');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'add feature']);
    // Real work the agent wrote but never staged — a merge moves COMMITS, so this file
    // is in none of them and the force-remove used to silently destroy it.
    writeFileSync(join(dir, 'newfeature.ts'), 'export const real = "work";');

    const { leftovers } = await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(leftovers).toBeTruthy();
    expect(readFileSync(join(leftovers!, 'newfeature.ts'), 'utf8')).toBe('export const real = "work";');
  });

  it('merge: preserves an untracked DIRECTORY (collapsed ?? dir/ entry) to leftovers', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'feature.txt'), 'new feature');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'add feature']);
    // -unormal collapses a new untracked dir to one 'src/' entry; the whole dir
    // is real never-staged work and must survive the post-merge force-remove.
    mkdirSync(join(dir, 'newmod'));
    writeFileSync(join(dir, 'newmod', 'index.ts'), 'export {};');

    const { leftovers } = await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(leftovers).toBeTruthy();
    expect(readFileSync(join(leftovers!, 'newmod', 'index.ts'), 'utf8')).toBe('export {};');
  });

  it('merge: preserves a gitignored file with a non-ASCII name (porcelain quotepath)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), '*.env\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'ignore env']);
    // Default core.quotepath octal-escapes this in plain porcelain output; the quoted
    // literal never resolved on disk and the file was silently destroyed. -z emits raw bytes.
    writeFileSync(join(dir, 'café.env'), 'UNICODE_SECRET');

    const { leftovers } = await ws.remove(dir, { mode: 'merge' });

    expect(leftovers).toBeTruthy();
    expect(readFileSync(join(leftovers!, 'café.env'), 'utf8')).toBe('UNICODE_SECRET');
  });

  it('merge: preserves gitignored FILES instead of destroying them, and never refuses over them (R6-1/R7-1/R8)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), '.env\ndev.sqlite\ntsconfig.tsbuildinfo\nnode_modules/\n');
    writeFileSync(join(dir, 'feature.txt'), 'work');
    git(dir, ['add', '.gitignore', 'feature.txt']);
    git(dir, ['commit', '-q', '-m', 'work']);
    // A secret, a local DB with real data, and a rebuildable artifact — a name heuristic kept
    // getting this split wrong (destroying dev.sqlite, then refusing over tsbuildinfo), so we
    // preserve every ignored FILE and judge none of them.
    writeFileSync(join(dir, '.env'), 'OPENAI_KEY=sk-live-REAL');
    writeFileSync(join(dir, 'dev.sqlite'), 'THE ONLY COPY');
    writeFileSync(join(dir, 'tsconfig.tsbuildinfo'), '{}');
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'big.js'), 'rebuildable');

    const { leftovers } = await ws.remove(dir, { mode: 'merge' }); // must NOT refuse

    expect(existsSync(join(repo, 'feature.txt'))).toBe(true); // work merged
    expect(existsSync(dir)).toBe(false); // worktree gone
    expect(leftovers).toBeTruthy();
    expect(readFileSync(join(leftovers!, '.env'), 'utf8')).toBe('OPENAI_KEY=sk-live-REAL');
    expect(readFileSync(join(leftovers!, 'dev.sqlite'), 'utf8')).toBe('THE ONLY COPY');
    expect(existsSync(join(leftovers!, 'tsconfig.tsbuildinfo'))).toBe(true);
    // An ignored DIRECTORY is rebuildable and expensive to copy — deliberately not preserved.
    expect(existsSync(join(leftovers!, 'node_modules'))).toBe(false);
  });

  it('keep: also preserves gitignored files rather than deleting them (R8)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), '.env\n');
    git(dir, ['add', '.gitignore']);
    git(dir, ['commit', '-q', '-m', 'ignore']);
    writeFileSync(join(dir, '.env'), 'SECRET');

    const { leftovers } = await ws.remove(dir, { mode: 'keep' });

    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(leftovers!, '.env'), 'utf8')).toBe('SECRET');
  });

  it('merge: a gitignored DIRECTORY of build artifacts does not block the merge (R6-1 scoping)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), 'dist/\n');
    writeFileSync(join(dir, 'feature.txt'), 'work');
    git(dir, ['add', '.gitignore', 'feature.txt']);
    git(dir, ['commit', '-q', '-m', 'work']);
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'out.js'), 'rebuildable');

    await ws.remove(dir, { mode: 'merge' }); // rebuildable artifacts are disposable

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
  });

  it('merge + keep: ordinary build artifacts never block finishing (R7-1)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), 'tsconfig.tsbuildinfo\n.DS_Store\n*.log\n');
    writeFileSync(join(dir, 'feature.txt'), 'work');
    git(dir, ['add', '.gitignore', 'feature.txt']);
    git(dir, ['commit', '-q', '-m', 'work']);
    // Exactly what this repo's own "always run typecheck" instruction leaves behind. Refusing
    // here left `discard --force` as the only action — destroying the committed work.
    writeFileSync(join(dir, 'tsconfig.tsbuildinfo'), '{}');
    writeFileSync(join(dir, '.DS_Store'), 'junk');
    writeFileSync(join(dir, 'debug.log'), 'noise');

    await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
  });

  it('merge: an ignored dir still collapses under status.showUntrackedFiles=all (R7-2)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(dir, 'feature.txt'), 'work');
    git(dir, ['add', '.gitignore', 'feature.txt']);
    git(dir, ['commit', '-q', '-m', 'work']);
    // A common global setting. Without an explicit -unormal, --ignored expands node_modules/
    // into individual files and every workspace becomes unmergeable.
    git(dir, ['config', 'status.showUntrackedFiles', 'all']);
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1');

    await ws.remove(dir, { mode: 'merge' });

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
  });

  it('keep/discard: a worktree whose dir already vanished still cleans up (R7-3)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    rmSync(dir, { recursive: true, force: true }); // user deleted it by hand

    await ws.remove(dir, { mode: 'keep' }); // must not throw 'spawn git ENOENT'

    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('merge: refuses when the branch has no commits, even if the only work is untracked (R5-1)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    // Agent wrote a brand-new file and never staged it: `merge --no-ff` would be a no-op and
    // the force-remove would delete it while reporting success.
    writeFileSync(join(dir, 'agent-report.md'), 'the only copy of the work');

    await expect(ws.remove(dir, { mode: 'merge' })).rejects.toThrow(/no commits to merge/i);

    expect(readFileSync(join(dir, 'agent-report.md'), 'utf8')).toBe('the only copy of the work');
    expect(await ws.list(repo)).toHaveLength(1);
  });

  it('merge: leaves a pre-existing parent merge alone instead of aborting the user\'s work (R5-2)', async () => {
    // Parent is already mid-merge with a hand-resolved file staged. Our merge refuses to
    // start; aborting on the way out would destroy the user's resolution.
    writeFileSync(join(repo, 'shared.txt'), 'base');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'base']);
    git(repo, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(repo, 'shared.txt'), 'other-side');
    git(repo, ['commit', '-q', '-am', 'other side']);
    git(repo, ['checkout', '-q', '-']);
    writeFileSync(join(repo, 'shared.txt'), 'main-side');
    git(repo, ['commit', '-q', '-am', 'main side']);

    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'x.txt'), 'x');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'work']);

    try {
      git(repo, ['merge', 'other']); // conflicts, leaves MERGE_HEAD
    } catch {
      /* expected conflict */
    }
    writeFileSync(join(repo, 'shared.txt'), 'carefully hand-resolved by the user');
    git(repo, ['add', 'shared.txt']); // user's in-progress resolution, staged

    await expect(ws.remove(dir, { mode: 'merge' })).rejects.toThrow();

    // The user's merge state and resolution must both survive.
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('carefully hand-resolved by the user');
  });

  it('merge conflict aborts the parent merge so the repo is not left mid-merge (S4-6)', async () => {
    writeFileSync(join(repo, 'conflict.txt'), 'base version');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'add conflict.txt']);

    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);

    writeFileSync(join(repo, 'conflict.txt'), 'main version');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'main edits conflict.txt']);

    writeFileSync(join(dir, 'conflict.txt'), 'workspace version');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'workspace edits conflict.txt']);

    await expect(ws.remove(dir, { mode: 'merge' })).rejects.toThrow();
    // Parent must be restored — no MERGE_HEAD, no conflict markers left behind.
    expect(() => git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
    expect(git(repo, ['status', '--porcelain'])).not.toMatch(/^UU /m);
  });

  it('keep: removes the worktree but the branch survives', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);

    await ws.remove(dir, { mode: 'keep' });

    expect(existsSync(dir)).toBe(false);
    const branches = git(repo, ['branch', '--list', branch]);
    expect(branches).toContain(branch);
    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('discard: force-removes the worktree AND deletes the branch (clean tree, no force needed)', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);

    await ws.remove(dir, { mode: 'discard' });

    expect(existsSync(dir)).toBe(false);
    const branches = git(repo, ['branch', '--list', branch]);
    expect(branches.trim()).toBe('');
    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('discard on a dirty tree WITHOUT force refuses — never silent-discard uncommitted work', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    writeFileSync(join(dir, 'uncommitted.txt'), 'wip');

    await expect(ws.remove(dir, { mode: 'discard' })).rejects.toThrow(/uncommitted/);

    expect(existsSync(dir)).toBe(true); // untouched
    expect(await ws.list(repo)).toHaveLength(1); // record untouched
  });

  it('discard on a dirty tree WITH force proceeds', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);
    writeFileSync(join(dir, 'uncommitted.txt'), 'wip');

    await ws.remove(dir, { mode: 'discard', force: true });

    expect(existsSync(dir)).toBe(false);
    const branches = git(repo, ['branch', '--list', branch]);
    expect(branches.trim()).toBe('');
    expect(await ws.list(repo)).toHaveLength(0);
  });
});

describe('workspaces.remove while a run uses the worktree', () => {
  const modes = [{ mode: 'merge' }, { mode: 'keep' }, { mode: 'discard', force: true }] as const;
  const save = (name: string, content: unknown) =>
    writeFileSync(join(configDir, `${name}.json`), typeof content === 'string' ? content : JSON.stringify({ v: 1, [name]: content }));
  /** A worktree with committed work, an edit, a new file and an ignored one. */
  async function worktree() {
    const made = await ws.create(repo);
    writeFileSync(join(made.dir, '.gitignore'), '.env\n');
    writeFileSync(join(made.dir, `${path.basename(made.dir)}.txt`), 'work\n');
    git(made.dir, ['add', '.']);
    git(made.dir, ['commit', '-q', '-m', 'work']);
    writeFileSync(join(made.dir, '.env'), 'SECRET=1');
    writeFileSync(join(made.dir, 'new.txt'), 'new');
    return made;
  }
  async function refusedUntouched({ dir, branch }: { dir: string; branch: string }, why: RegExp) {
    const state = () => [
      git(repo, ['rev-parse', 'HEAD', branch]),
      git(dir, ['status', '--porcelain', '--ignored']),
      readFileSync(join(configDir, 'workspaces.json'), 'utf8'),
      existsSync(join(repo, '.seshmux', 'leftovers')),
    ];
    const before = state();
    for (const opts of modes) await expect(ws.remove(dir, opts)).rejects.toThrow(why);
    expect(state()).toEqual(before);
  }

  it('refuses an agent’s and the shared worktree in every mode, and allows both once it is ready or stopped', async () => {
    const trees = [];
    for (let i = 0; i < 5; i++) trees.push(await worktree());
    const [agent, shared, ordinary, agent2, shared2] = trees;
    const tasks = (dir: string) => save('tasks', [{ id: 't', runId: 'r', dir }, { id: 'u', dir: ordinary.dir }]);
    tasks(agent.dir);
    for (const status of ['running', 'lead', 'user', 'approve-commands', 'paused', 'blocked', 'exhausted']) {
      save('runs', [{ id: 'r', status, dir: shared.dir }]);
      await refusedUntouched(agent, /run is still using/);
      await refusedUntouched(shared, /run is still using/);
    }
    await ws.remove(ordinary.dir, { mode: 'merge' }); // a task of its own, beside the run
    expect(existsSync(ordinary.dir)).toBe(false);

    save('runs', [{ id: 'r', status: 'ready', dir: shared.dir }]);
    await ws.remove(shared.dir, { mode: 'merge' });
    await ws.remove(agent.dir, { mode: 'discard', force: true });
    tasks(agent2.dir);
    save('runs', [{ id: 'r', status: 'stopped', dir: shared2.dir }]);
    await ws.remove(shared2.dir, { mode: 'merge' });
    await ws.remove(agent2.dir, { mode: 'discard', force: true });
    for (const t of trees) expect(existsSync(t.dir)).toBe(false);
  }, 60_000);

  it('refuses when it can’t tell whether a run uses it', async () => {
    const tree = await worktree();
    for (const broken of ['{"v":1,"runs":[{"id"', 'null', '{}', '{"runs":[null]}']) {
      save('runs', broken);
      await refusedUntouched(tree, /can't tell whether a run uses.*runs\.json/);
    }
    save('runs', [{ id: 'r', status: 'running', dir: '/elsewhere' }]);
    await refusedUntouched(tree, /can't find its saved tasks/);
    save('tasks', '{');
    await refusedUntouched(tree, /tasks\.json/);
    save('tasks', []);
    await ws.remove(tree.dir, { mode: 'discard', force: true });
    expect(existsSync(tree.dir)).toBe(false);
  }, 30_000);
});

describe('concurrent workspace create + orphan adoption (D5-2)', () => {
  // 4 concurrent writers, not 8: the lost-update/ENOENT bug reproduces with 2+, and each
  // create() is a real `git worktree add` — 8 of them under full-suite parallel load took
  // ~25s and flaked. Explicit timeout because this test is genuinely I/O-heavy.
  it('concurrent creates on the same repo all land: zero rejections, one worktree + one record each, no orphan', { timeout: 60_000 }, async () => {
    const ws = await freshWorkspaces();
    const N = 4;

    const results = await Promise.allSettled(Array.from({ length: N }, () => ws.create(repo)));

    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

    const gitList = git(repo, ['worktree', 'list', '--porcelain']);
    const worktreeDirs = gitList
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length).trim())
      // Exclude the main tree. git reports realpaths in forward-slash form (gitPathOf), and
      // it expands 8.3 short names — so this must use the NATIVE realpath flavor too, or on
      // a runner whose tmpdir is 8.3 (C:\Users\RUNNER~1\...) the short spelling never equals
      // git's long one, the main tree survives the filter, and the count is off by one
      // (N+1 instead of N) — a test-side miscount, not a product dedup bug. Identity on posix.
      .filter((d) => d !== gitPathOf(realpathSync.native(repo)));

    expect(worktreeDirs).toHaveLength(N);

    const records = await ws.list(repo);
    expect(records).toHaveLength(N);

    // No orphan: every worktree dir on disk has a matching record, and vice versa.
    // records store the NATIVE separator form; normalize both sides to compare.
    const recordDirs = new Set(records.map((r) => gitPathOf(r.dir)));
    for (const d of worktreeDirs) expect(recordDirs.has(d)).toBe(true);
  });

  it('reconcile() adopts a worktree whose record was lost (crash window), and it becomes removable', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    expect(await ws.list(repo)).toHaveLength(1);

    // Simulate the crash window: the worktree was created on disk but the json write for it
    // never landed / was lost. Hand-edit workspaces.json to drop the record while the worktree
    // dir + git registration stay intact.
    const wsFile = join(configDir, 'workspaces.json');
    writeFileSync(wsFile, JSON.stringify([]));
    // listOwned = the ledger, which is what reconcile prunes/adopts. list()
    // would report the worktree as `external` here (git still knows it), which
    // is exactly the crash-window state this test is setting up.
    expect(await ws.listOwned(repo)).toHaveLength(0);

    await ws.reconcile();

    const recovered = await ws.list(repo);
    expect(recovered).toHaveLength(1);
    expect(recovered[0].dir).toBe(dir);

    // Before D5-2 this threw 'unknown workspace dir' — the adopted record must be a real,
    // removable workspace, not a decoration.
    await ws.remove(dir, { mode: 'discard', force: true });
    expect(existsSync(dir)).toBe(false);
    expect(await ws.list(repo)).toHaveLength(0);
  });
});

describe('workspaces.reconcile', () => {
  it('prunes records whose worktree dir is gone from disk', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    rmSync(dir, { recursive: true, force: true }); // simulate a crash mid-remove

    await ws.reconcile();

    expect(await ws.listOwned(repo)).toHaveLength(0);
    // git still holds admin data for the deleted dir and reports it `prunable`.
    // It must NOT surface as an external worktree — the row would point at a
    // directory that isn't there.
    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('prunes records git no longer knows about (worktree list drift)', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo);
    // Simulate drift: git forgets the worktree but the dir + record remain.
    git(repo, ['worktree', 'remove', '--force', dir]);
    execFileSync('mkdir', ['-p', dir]); // dir exists again but git doesn't know it

    await ws.reconcile();

    expect(await ws.list(repo)).toHaveLength(0);
  });

  it('keeps the record of a shared branch while git cannot answer', async () => {
    const ws = await freshWorkspaces();
    const { dir } = await ws.create(repo, { branch: 'feature/x' });
    const PATH = process.env.PATH;
    process.env.PATH = '';
    try {
      await ws.reconcile();
    } finally {
      process.env.PATH = PATH;
    }
    expect((await ws.listOwned(repo)).map((r) => r.dir)).toEqual([dir]);
  });

  it('discard asks for force when commits are only on that branch', async () => {
    const ws = await freshWorkspaces();
    const { dir, branch } = await ws.create(repo);
    writeFileSync(join(dir, 'work.txt'), 'x');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'work']);
    await expect(ws.remove(dir, { mode: 'discard' })).rejects.toThrow(/1 commit is only on this branch.*requires force/);
    git(repo, ['branch', 'copy', branch]);
    await ws.remove(dir, { mode: 'discard' });
    expect(await ws.listOwned(repo)).toHaveLength(0);
  });

  it('keeps valid records untouched', async () => {
    const ws = await freshWorkspaces();
    await ws.create(repo);
    await ws.reconcile();
    expect(await ws.list(repo)).toHaveLength(1);
  });
});

// A worktree made with plain `git worktree add` — by the user, or by an agent
// asked to make one — has no ledger record and lives nowhere near
// worktreesRoot(), so directory scanning could never find it. list() asks git.
describe('workspaces.list — worktrees created outside seshmux', () => {
  it('reports them as external, keeps them out of the ledger, and refuses to remove them', async () => {
    const ws = await freshWorkspaces();
    const outside = join(repo, '..', `ext-${Date.now()}`);
    git(repo, ['worktree', 'add', '-b', 'hand-made', outside]);

    const listed = await ws.list(repo);
    expect(listed).toHaveLength(1);
    expect(listed[0].branch).toBe('hand-made');
    expect(listed[0].external).toBe(true);

    // The ledger stays the record of what seshmux OWNS...
    expect(await ws.listOwned(repo)).toHaveLength(0);
    // ...so the destructive path still refuses it. Nothing seshmux did not
    // create can be deleted by seshmux (hard rule 7 — fail closed).
    await expect(ws.remove(listed[0].dir, { mode: 'discard', force: true })).rejects.toThrow();
    expect(existsSync(listed[0].dir)).toBe(true);

    git(repo, ['worktree', 'remove', '--force', listed[0].dir]);
  });

  it('lists seshmux-created and hand-made worktrees together', async () => {
    const ws = await freshWorkspaces();
    const own = await ws.create(repo);
    const outside = join(repo, '..', `ext2-${Date.now()}`);
    git(repo, ['worktree', 'add', '-b', 'hand-made-2', outside]);

    const listed = await ws.list(repo);
    expect(listed).toHaveLength(2);
    expect(listed.find((r) => r.branch === own.branch)?.external).toBeUndefined();
    expect(listed.find((r) => r.branch === 'hand-made-2')?.external).toBe(true);

    git(repo, ['worktree', 'remove', '--force', outside]);
  });
});

describe('workspaces.remove merge runs no git hooks', () => {
  const HOOK = (marker: string) => `#!/bin/sh\necho ran > "${marker}"\n`;
  const marker = () => join(configDir, 'hook-ran').split(path.sep).join('/');

  function put(root: string, file: string, text: string): void {
    mkdirSync(path.dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text, { mode: 0o755 });
  }
  function commit(root: string, file: string, text: string): void {
    put(root, file, text);
    git(root, ['add', '-f', file]);
    git(root, ['commit', '-q', '--no-verify', '-m', file]);
  }
  async function finish(file: string, text: string) {
    const { dir } = await ws.create(repo);
    commit(dir, file, text);
    return ws.remove(dir, { mode: 'merge' });
  }

  it('does not run a hook the branch brings, and says so', async () => {
    git(repo, ['config', 'core.hooksPath', '.githooks']);
    const result = await finish('.githooks/pre-merge-commit', HOOK(marker()));
    expect(existsSync(marker())).toBe(false);
    expect(result.hooksNote).toMatch(/Git hooks were not run/);
    expect(existsSync(join(repo, '.githooks', 'pre-merge-commit'))).toBe(true); // still merged
  });

  it('knows that husky runs the files above its hooks folder', async () => {
    git(repo, ['config', 'core.hooksPath', '.husky/_']);
    put(repo, '.husky/_/.gitignore', '*\n');
    put(repo, '.husky/_/pre-merge-commit', '#!/bin/sh\nsh .husky/pre-merge-commit\n');
    commit(repo, '.husky/pre-merge-commit', 'exit 0\n');
    const result = await finish('.husky/pre-merge-commit', HOOK(marker()));
    expect(existsSync(marker())).toBe(false);
    expect(result.hooksNote).toBeTruthy();
  });

  it.skipIf(process.platform === 'win32')('follows a hook in .git/hooks that links to a tracked file', async () => {
    commit(repo, 'scripts/hook.sh', '#!/bin/sh\nexit 0\n');
    symlinkSync('../../scripts/hook.sh', join(repo, '.git', 'hooks', 'pre-merge-commit'));
    const result = await finish('scripts/hook.sh', HOOK(marker()));
    expect(existsSync(marker())).toBe(false);
    expect(result.hooksNote).toBeTruthy();
  });

  it('runs no hook that was there before either, and says so', async () => {
    git(repo, ['config', 'core.hooksPath', '.githooks']);
    commit(repo, '.githooks/pre-merge-commit', HOOK(marker()));
    const result = await finish('feature.txt', 'x\n');
    expect(existsSync(marker())).toBe(false);
    expect(result.hooksNote).toMatch(/Git hooks were not run/);
  });

  it('says nothing in a project without hooks', async () => {
    const result = await finish('feature.txt', 'x\n');
    expect(result.hooksNote).toBeUndefined();
  });
});
