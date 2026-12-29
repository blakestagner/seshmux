// Workspaces: one-click isolated git worktree + branch per agent session.
// ALL git calls go through execFile with arg arrays (no shell) — same posture
// as validateStart in server/routes/term.ts. This file owns workspaces.json,
// the ONLY record of which worktree dir belongs to which parent repo (scan.ts
// grouping reads it; never derive the relationship any other way).
//
// Naming: branch `agent/<slug>-<n>`, worktree dir
// `<configDir>/worktrees/<repo-basename>/<slug>-<n>/`. Deliberately NOT under
// the repo itself (keeps `git status`/watchers on the main tree unaffected).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, lstat, mkdir, readdir, readFile, rename, realpath, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonStore } from './json-store';
import { configDir } from '../daemon-client';
import { ensureSeshmuxIgnored } from './git-stats';
import { killTree } from './kill-tree';
import { refuseWhileRunUses } from './run-folder';

const execFileP = promisify(execFile);

export interface WorkspaceRecord {
  dir: string; // absolute worktree path
  branch: string;
  project: string; // parent repo absolute path
  createdAt: number;
  // Set on worktrees git reports that seshmux did NOT create (no ledger
  // record) — `git worktree add` run by hand or by an agent. Listed and
  // usable, but not finishable: remove() only accepts recorded dirs.
  external?: boolean;
}

export type RemoveMode = 'merge' | 'keep' | 'discard';

const ADJECTIVES = [
  'quiet', 'brisk', 'amber', 'calm', 'swift', 'bold', 'lucid', 'mellow',
  'crisp', 'still', 'keen', 'sunny', 'misty', 'sharp', 'gentle', 'vivid',
];
const NOUNS = [
  'otter', 'falcon', 'ember', 'birch', 'heron', 'cove', 'meadow', 'quartz',
  'willow', 'harbor', 'lantern', 'thistle', 'ridge', 'coral', 'sparrow', 'ferry',
];

function randSlug(): string {
  const a = ADJECTIVES[randomBytes(1)[0] % ADJECTIVES.length];
  const n = NOUNS[randomBytes(1)[0] % NOUNS.length];
  return `${a}-${n}`;
}

function workspacesFile(): string {
  return path.join(configDir(), 'workspaces.json');
}

/**
 * Canonical form of a path, for use as a record KEY. git always reports realpaths in
 * `worktree list`, so a record created from a caller's symlinked path (macOS /tmp ->
 * /private/tmp) would never match one adopted from git's output — list()/remove() would miss
 * adopted workspaces entirely. Canonicalize on every write and every lookup so the two agree.
 * Falls back to the input when the path doesn't exist yet (nothing to resolve).
 */
async function canon(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/**
 * A native path in the form `git worktree list` reports it.
 *
 * git ALWAYS emits forward slashes, even on native Windows ("C:/Users/b/wt"),
 * while node's realpath() returns the native form ("C:\Users\b\wt"). Comparing
 * the two raw made `dirs.includes(real)` ALWAYS false on Windows, so reconcile()
 * pruned every valid record on every boot (it runs unconditionally at startup)
 * and findOrphanWorktrees() never adopted anything — the crash-recovery path was
 * dead. Same class of bug as the macOS /tmp -> /private/tmp realpath note above.
 *
 * Only for COMPARING against git output. Records keep the native form: scan.ts
 * groups by path equality against the agent-recorded cwd, which is native
 * (Windows agents record "C:\Users\..."), so the stored shape must not change.
 *
 * path.sep is '/' on posix, so this is identity there.
 */
function gitPath(nativePath: string): string {
  return nativePath.split(path.sep).join('/');
}

function worktreesRoot(): string {
  return path.join(configDir(), 'worktrees');
}

const recordStore = () => createJsonStore<WorkspaceRecord[]>(workspacesFile(), () => []);

/** Throws when the file is there but can't be read, or the next write would forget every worktree. */
async function readAll(): Promise<WorkspaceRecord[]> {
  const parsed = await recordStore().read();
  return Array.isArray(parsed) ? parsed : [];
}

// Serialized read-modify-write. json-store uses a unique temp name per write (a shared one made
// concurrent writers fail ENOENT after `git worktree add` had run, orphaning the worktree, D5-2), and
// retries when Windows briefly locks the file, which orphaned it the same way. The unique tmp name above stops the ENOENT crash but NOT the
// lost update underneath it: create() did readAll() … slow `git worktree add` … writeAll(stale
// + mine), so N concurrent creates each appended to the SAME stale snapshot and the last writer
// won — measured 8 worktrees on disk, 1 record in json, 7 permanently orphaned. Every mutation
// must re-read INSIDE the critical section so the mutator sees the records as they are now, not
// as they were before the caller's slow git work (D5-2).
// ponytail: in-process promise chain, not a lockfile — the server is the sole writer of
// workspaces.json and is a single process. Needs a real file lock only if two seshmux servers
// ever share one config dir.
let writeChain: Promise<unknown> = Promise.resolve();
function update<T>(mutate: (records: WorkspaceRecord[]) => { records: WorkspaceRecord[]; result: T }): Promise<T> {
  const run = writeChain.then(async () => {
    let result!: T;
    await recordStore().update((cur) => {
      const next = mutate(Array.isArray(cur) ? cur : []);
      result = next.result;
      return next.records;
    });
    return result;
  });
  writeChain = run.catch(() => {}); // a failed mutation must not poison the chain
  return run;
}

export async function git(cwd: string, args: string[], timeout = 0): Promise<string> {
  // 64MB, not execFile's 1MB default: `status --porcelain` in a worktree after a big codemod
  // (~17k modified files) exceeds 1MB and throws ENOBUFS. A dirty check that ERRORS is one a
  // destructive path must never mistake for "clean" (R6-2) — callers below fail closed, and
  // this keeps the common case from erroring at all.
  // On Windows `git` is often a wrapper that starts the real one, and node's timeout ends only the wrapper.
  const win = process.platform === 'win32';
  const run = execFileP('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: win ? 0 : timeout });
  if (!win || !timeout) return (await run).stdout;
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    const { pid, exitCode, signalCode } = run.child;
    if (pid && exitCode === null && signalCode === null) killTree(pid);
    run.child.stdout?.destroy(); // something that got away may still hold them open
    run.child.stderr?.destroy();
  }, timeout);
  try {
    return (await run).stdout;
  } catch (e) {
    throw killed ? Object.assign(e as Error, { killed }) : e;
  } finally {
    clearTimeout(timer);
  }
}

// Agents can write in .git/hooks, so what seshmux does by itself in a run runs no hooks, and neither
// does the merge of a workspace the user finishes. Windows has no
// /dev/null, so there it is a folder that is never made. fsmonitor can name a program to run, too.
const NO_HOOKS =
  process.platform === 'win32' ? path.join(tmpdir(), `seshmux-no-hooks-${randomBytes(8).toString('hex')}`) : '/dev/null';
const gitWithoutHooks = async (cwd: string, args: string[], timeout?: number) =>
  git(cwd, ['-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'core.fsmonitor=false', ...(await signingPrograms(cwd)), ...args], timeout);

/**
 * The programs that make and check signatures, from the user's own config or else git's defaults.
 * Agents can write the repository's config, and what is given with -c wins over it, whenever they do.
 */
async function signingPrograms(cwd: string): Promise<string[]> {
  const use: Record<string, string> = {
    'gpg.openpgp.program': 'gpg',
    'gpg.x509.program': 'gpgsm',
    'gpg.ssh.program': 'ssh-keygen',
    'gpg.ssh.defaultkeycommand': 'false', // git has none. Then signing without a key fails, as it does there
  };
  const out = await git(cwd, ['config', '-z', '--show-scope', '--get-regexp', '^gpg\\..*(program|command)$']).catch((e) => {
    if (e.code === 1) return ''; // none is set
    throw e;
  });
  const parts = out.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [name, ...value] = parts[i + 1].split('\n');
    const key = name === 'gpg.program' ? 'gpg.openpgp.program' : name; // the older name for the same
    if (['system', 'global'].includes(parts[i]) && key in use) use[key] = value.join('\n');
  }
  return Object.entries(use).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

/**
 * Whether the project has git hooks at all, only to say that they were not run. A wrong answer costs
 * a note, never a hook that runs: the merge below runs none, whatever this finds.
 */
async function hasHooks(project: string): Promise<boolean> {
  try {
    const hooks = path.resolve(project, (await git(project, ['rev-parse', '--git-path', 'hooks'])).trim());
    return (await readdir(hooks)).some((name) => !name.endsWith('.sample') && name !== '.gitignore');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export const HOOKS_NOTE =
  "Git hooks were not run for this merge: the branch can change them. Run them yourself if you rely on them."

/**
 * PRESERVE, don't guess. `git worktree remove` deletes gitignored files (even without
 * --force), and this guard has now been wrong in three different ways trying to decide which
 * of them matter: it destroyed `.env` (R6-1), then refused on ANY ignored file — including the
 * `tsconfig.tsbuildinfo` this repo's own instructions generate — which left `discard --force`
 * as the user's only exit and thus guaranteed the very loss it was preventing (R7-1). A name
 * heuristic can't separate "irreplaceable" from "rebuildable": a probe found `.env` and
 * `*.pem` caught, but `dev.sqlite`, `terraform.tfstate`, `.npmrc` and a Firebase service-account
 * key all silently destroyed.
 *
 * So stop deciding. Before removing the worktree, MOVE its ignored files somewhere safe and
 * tell the user where. Nothing irreplaceable is destroyed, nothing legitimate is refused, and
 * there is no list to keep getting wrong. Ignored DIRECTORIES (node_modules/, dist/) collapse
 * to a single entry under `-unormal` and are NOT preserved — those are the genuinely
 * rebuildable, expensive-to-copy ones.
 */
async function preserveIgnoredFiles(project: string, dir: string, files: string[]): Promise<string | null> {
  if (files.length === 0) return null;
  // These are gitignored files rescued from a worktree; keep them ignored at
  // their new home too, so finishing a worktree never adds noise to the repo.
  await ensureSeshmuxIgnored(project);
  const dest = path.join(project, '.seshmux', 'leftovers', path.basename(dir));
  const failed: string[] = [];
  let moved = false;
  for (const rel of files) {
    const from = path.join(dir, rel);
    if (await sameFile(from, path.join(project, rel))) continue; // a copy, such as from copyIncluded
    moved = true;
    const to = path.join(dest, rel);
    await mkdir(path.dirname(to), { recursive: true });
    try {
      await rename(from, to);
    } catch {
      // rename fails across filesystems (the worktrees root can live on a different volume
      // than the repo) — fall back to a copy. cp(recursive), NOT copyFile: untracked
      // DIRECTORIES are preserved too, and copyFile EISDIRs on them (cross-fs + untracked
      // dir would then wedge a merge whose commits already landed). An entry that BOTH
      // paths fail on must abort the finish (fail closed, hard rule 7): the old swallow
      // here reported the leftovers dir while the file was still in the worktree the
      // caller was about to force-remove.
      try {
        await cp(from, to, { recursive: true });
      } catch {
        failed.push(rel);
      }
    }
  }
  if (failed.length > 0) {
    throw new Error(
      `could not preserve ${failed.join(', ')} from the workspace — refusing to remove it; ` +
        `move the file(s) out of ${dir} by hand and retry`,
    );
  }
  return moved ? dest : null;
}

/** Whether both are plain files with the same content. False when that can't be read. */
async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([lstat(a), lstat(b)]);
    if (!x.isFile() || !y.isFile() || x.size !== y.size) return false;
    const [p, q] = await Promise.all([readFile(a), readFile(b)]);
    return p.equals(q);
  } catch {
    return false;
  }
}

/**
 * Copies the ignored files that the project's .worktreeinclude names (gitignore syntax, the same
 * file Claude Code reads), such as .env, into a new worktree. Without that file nothing is copied:
 * the user decides which secrets an agent gets. Tracked files and links are never copied.
 */
async function copyIncluded(project: string, dir: string): Promise<void> {
  const list = path.join(project, '.worktreeinclude');
  if (!(await lstat(list).then((s) => s.isFile(), () => false))) return;
  const ignored = async (from: string) =>
    (await git(project, ['ls-files', '-z', '--others', '--ignored', from])).split('\0').filter(Boolean);
  const all = new Set(await ignored('--exclude-standard'));
  for (const rel of (await ignored(`--exclude-from=${list}`)).filter((f) => all.has(f))) {
    const from = path.join(project, rel);
    if (!(await lstat(from)).isFile()) continue;
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await cp(from, path.join(dir, rel), { force: false });
  }
}

/**
 * What a `git worktree remove` would destroy. THROWS if git can't answer — every destructive
 * caller must fail closed rather than read a failure as "clean" (R6-2: the old dirtyCount
 * swallowed every error and returned 0, green-lighting a force-remove).
 *
 * Returns null when the worktree dir is GONE: there is nothing left to destroy, so the guards
 * must not fire — `git worktree remove` cleans up such a record happily, and throwing here
 * wedged that cleanup behind a "spawn git ENOENT" 500 (R7-3).
 *
 * `--ignored=matching`, because the default also collapses a new folder that only HOLDS ignored files
 * (`app/` for app/.env.local), which then looked rebuildable and was deleted.
 *
 * `-unormal` is passed EXPLICITLY: `--ignored` only collapses an ignored
 * directory to `node_modules/` under normal untracked-mode, and a user with a global
 * `status.showUntrackedFiles=all` would otherwise see every file inside it listed individually
 * — making every workspace with node_modules unmergeable (R7-2).
 */
async function worktreeState(dir: string): Promise<{
  trackedDirty: boolean;
  untracked: number;
  untrackedFiles: string[];
  ignoredFiles: string[];
} | null> {
  if (!existsSync(dir)) return null; // nothing to lose — let the caller clean up the record
  if (!existsSync(path.join(dir, '.git'))) {
    // What a removal left that could not delete the folder (see removeWorktree). Git would answer
    // for a repository around it, if there is one.
    if (!(await readdir(dir)).length) return null;
    throw notOurs(dir);
  }
  // -z: NUL-separated, UNQUOTED paths. Plain porcelain quotes/octal-escapes any path with
  // non-ASCII/quote/backslash/tab (core.quotepath) — the quoted literal then never resolved
  // on disk, preserveIgnoredFiles' rename+copy both ENOENT'd, and the force-remove destroyed
  // the real file while reporting the leftovers dir. -z emits the raw bytes.
  const out = await git(dir, ['status', '--porcelain', '-z', '--ignored=matching', '-unormal']);
  let trackedDirty = false;
  const untrackedFiles: string[] = [];
  const ignoredFiles: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    // Renames/copies carry a SECOND NUL-separated field (the origin path) — consume it so
    // it isn't misread as a standalone status entry.
    if (code[0] === 'R' || code[0] === 'C') i++;
    if (code === '!!') {
      // A trailing '/' is a collapsed ignored DIR (rebuildable, not preserved). Everything
      // else is an individual ignored FILE — preserved rather than judged (see
      // preserveIgnoredFiles).
      if (!file.endsWith('/')) ignoredFiles.push(file);
    } else if (code === '??') {
      // Unlike ignored dirs (rebuildable by definition), an untracked dir is real work the
      // agent never staged — keep the collapsed 'dir/' entry too; rename() moves a whole
      // directory, and a cross-fs fallback failure now fails closed in preserveIgnoredFiles.
      untrackedFiles.push(file.endsWith('/') ? file.slice(0, -1) : file);
    } else {
      trackedDirty = true;
    }
  }
  return { trackedDirty, untracked: untrackedFiles.length, untrackedFiles, ignoredFiles };
}

// Branch names already present in the repo under our `agent/` namespace. A 'keep'-finished
// workspace removes its worktree and drops its workspaces.json record but leaves the branch
// behind — invisible to a records-only scan, yet `git worktree add -b <name>` onto it fails
// raw (S4-3). Consulting real git branches closes that gap.
async function listAgentBranches(repoPath: string): Promise<string[]> {
  try {
    const out = await git(repoPath, ['branch', '--list', '--format=%(refname:short)', 'agent/*']);
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const out = await git(repoPath, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * The repo's default branch — the base both worktree CREATION and the diff
 * stats (routes/git.ts) use, deliberately ONE function so a workspace is
 * always diffed against what it was branched from.
 *
 * Resolution: origin's HEAD, but only as a local name if that local branch
 * actually exists (a deleted local main otherwise breaks merge-base
 * downstream — fall back to the remote ref itself, which git resolves fine);
 * then a local main/master (an originless repo parked on a feature branch
 * should not diff/branch against that feature); current branch as a last resort.
 */
export async function defaultBranch(repoPath: string): Promise<string> {
  const localExists = async (name: string) => {
    try {
      await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const out = await git(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const ref = out.trim().replace(/^origin\//, '');
    if (ref) return (await localExists(ref)) ? ref : `origin/${ref}`;
  } catch {
    /* no origin / no symbolic ref — fall through */
  }
  for (const name of ['main', 'master']) {
    if (await localExists(name)) return name;
  }
  const out = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '');
  return out.trim() || 'main';
}

/**
 * Create an isolated worktree + branch off the repo's default branch. Never
 * couples to session spawn — callers spawn separately via the shared
 * startSession() (hard rule: one spawn path).
 */
// Serialize creates. Two concurrent create()s on the same repo scan for a free branch/dir,
// then both race into `git worktree add` — and git itself takes repo-wide locks (index.lock,
// .git/worktrees), so one of them loses and rejects. The old comment below called this TOCTOU
// "not worth a retry loop"; it is real, and CI caught it on Linux (4 concurrent creates, one
// rejection, every run — macOS wins the race even at 16, which is why it hid for so long).
//
// A queue, not a retry loop: creates are user-initiated and rare (a click), git worktree add
// is ~200ms, and serializing removes BOTH the name TOCTOU and git's lock contention instead of
// papering over the symptom. In-process is sufficient — one server owns the records file.
let createQueue: Promise<unknown> = Promise.resolve();

// `base` = start from this branch instead of the default one. `branch` = use this name instead
// of a generated one; it must not exist yet. `noHooks` = for a run, not asked for by the user.
export function create(
  repoPath: string,
  opts: { base?: string; branch?: string; noHooks?: boolean } = {},
): Promise<{ dir: string; branch: string }> {
  const run = createQueue.then(
    () => createOne(repoPath, opts),
    () => createOne(repoPath, opts), // a previous create's failure must not poison the queue
  );
  createQueue = run.catch(() => {});
  return run;
}

async function createOne(
  repoPath: string,
  opts: { base?: string; branch?: string; noHooks?: boolean },
): Promise<{ dir: string; branch: string }> {
  if (!(await isGitRepo(repoPath))) {
    throw new Error(`not a git repo: ${repoPath}`);
  }
  const repoBase = path.basename(repoPath).replace(/[^a-zA-Z0-9_-]/g, '-') || 'repo';
  const base = opts.base ?? defaultBranch(repoPath); // kick off in parallel with existing-record scan
  const branchList = listAgentBranches(repoPath); // and with the git branch scan
  const existing = await readAll();
  const takenBranches = new Set(existing.map((r) => r.branch));
  // Fold in real git branches (S4-3): a kept branch has no record but still exists on disk.
  for (const b of await branchList) takenBranches.add(b);
  const takenDirs = new Set(existing.map((r) => r.dir));

  const slug = opts.branch?.replace(/[^a-zA-Z0-9_-]/g, '-') ?? randSlug();
  let n = 1;
  let branch = opts.branch ?? `agent/${slug}-${n}`;
  let dir = path.join(worktreesRoot(), repoBase, `${slug}-${n}`);
  // Bump -n (never -f) on any collision — recorded branch, kept git branch, dir, OR an
  // existing dir on disk. The scan-then-add TOCTOU this used to wave off is now closed by the
  // createQueue above: only one create is in flight at a time, so nothing can take the name
  // between this scan and `worktree add`.
  // A requested name is never bumped: if that branch exists, `worktree add` refuses.
  while ((!opts.branch && takenBranches.has(branch)) || takenDirs.has(dir) || existsSync(dir)) {
    n++;
    branch = opts.branch ?? `agent/${slug}-${n}`;
    dir = path.join(worktreesRoot(), repoBase, `${slug}-${n}`);
  }

  await mkdir(path.dirname(dir), { recursive: true });
  const defBranch = await base;
  await (opts.noHooks ? gitWithoutHooks : git)(repoPath, ['worktree', 'add', dir, '-b', branch, defBranch]);

  // Store the REALPATH (symlinks resolved), not the raw join()'d dir: git
  // itself reports worktree paths canonicalized (macOS /tmp -> /private/tmp,
  // and any symlinked ~/.config setup), and the agent's own jsonl records
  // getcwd() output, which is also canonicalized. Recording the raw path here
  // would make scan.ts's grouping (path equality against the agent-recorded
  // cwd) and reconcile()'s `git worktree list` check silently miss.
  const realDir = await realpath(dir);
  // `project` is canonicalized for the same reason `dir` is: reconcile's adopt half builds
  // records from `git worktree list`, which always reports realpaths — a raw project here
  // would key the two kinds of record differently and list() would never return an adopted
  // workspace (its own D5-2 test caught this).
  const record: WorkspaceRecord = { dir: realDir, branch, project: await canon(repoPath), createdAt: Date.now() };
  // Append under the lock against a FRESH read — `existing` above is now stale (the git work
  // took time, and a concurrent create() may have landed its own record meanwhile).
  await update((records) => ({ records: [...records, record], result: undefined }));
  // The worktree works without them, so a failure must not lose it.
  await copyIncluded(repoPath, realDir).catch((e) => console.error('[seshmux] could not copy the files of .worktreeinclude:', e));
  return { dir: realDir, branch };
}

/** Workspace records seshmux itself created for a parent repo. */
export async function listOwned(repoPath: string): Promise<WorkspaceRecord[]> {
  const all = await readAll();
  // Match either form: records written before project paths were canonicalized hold the raw
  // caller path, new + adopted ones hold the realpath.
  const real = await canon(repoPath);
  return all.filter((r) => r.project === repoPath || r.project === real);
}

/**
 * Every worktree git reports for a repo, main tree EXCLUDED. Authoritative
 * where the workspaces.json ledger is not: a worktree the user (or an agent
 * run outside seshmux) made with `git worktree add ../foo` has no record and
 * lives nowhere near worktreesRoot(), so no amount of directory scanning finds
 * it. Read-only — this never writes the ledger, which stays the record of what
 * seshmux OWNS.
 */
export async function listGitWorktrees(repoPath: string): Promise<{ dir: string; branch: string }[]> {
  let out: string;
  try {
    out = await git(repoPath, ['worktree', 'list', '--porcelain']);
  } catch {
    return []; // not a repo / git unreachable — nothing to report
  }
  // Parsed as blank-line-separated BLOCKS, not line by line: `prunable` (the
  // dir is gone but git still has the admin data) is emitted AFTER `branch`,
  // so a streaming parser would have already emitted the record. Those are
  // phantoms — listing one puts a row in the UI whose dir doesn't exist.
  const found: { dir: string; branch: string }[] = [];
  const blocks = out.split(/\n\s*\n/).filter((b) => b.trim());
  // Skip block 0: git always emits the main worktree first, and that's the repo
  // itself. Indexed rather than slicing `found` at the end — a detached or
  // prunable main tree never makes it into `found`, and slicing there would
  // then silently swallow a real worktree instead.
  for (const block of blocks.slice(1)) {
    let dir: string | null = null;
    let branch: string | null = null;
    let usable = true;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) dir = line.slice('worktree '.length).trim();
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      // Two exclusions, and only two. `detached`: no branch to name it by and
      // nothing sane to finish. `prunable`: the dir is gone, so a row for it
      // would point at nothing (and `prunable` is emitted AFTER `branch`, which
      // is why this parses blocks rather than streaming lines).
      //
      // `locked` is deliberately NOT excluded — an earlier version of this
      // comment claimed it was. A locked worktree's directory is present and
      // perfectly usable; `git worktree lock` only bars prune/remove. Hiding it
      // would drop a real checkout the user can work in, and the destructive
      // path needs no help here: external worktrees have no ledger record so
      // remove() already refuses them, and for an owned one git itself refuses
      // to remove a locked worktree. Fails closed either way.
      else if (line.startsWith('prunable') || line.startsWith('detached')) usable = false;
    }
    if (dir && branch && usable) found.push({ dir, branch });
  }
  return found;
}

/**
 * All workspaces for a repo: the ones seshmux created (full records) plus any
 * OTHER worktree git knows about, flagged `external`. External entries are
 * listed so the UI can see them, never adopted into workspaces.json — remove()
 * keys on the ledger and so still refuses them, which is the fail-closed
 * behavior we want on a path that deletes directories (hard rule 7).
 */
export async function list(repoPath: string): Promise<WorkspaceRecord[]> {
  const owned = await listOwned(repoPath);
  const ownedDirs = new Set(await Promise.all(owned.map((r) => canon(r.dir))));
  const project = await canon(repoPath);
  const external: WorkspaceRecord[] = [];
  for (const wt of await listGitWorktrees(repoPath)) {
    const dir = await canon(wt.dir);
    if (ownedDirs.has(dir)) continue;
    let createdAt = Date.now();
    try {
      createdAt = Math.floor((await stat(dir)).birthtimeMs || Date.now());
    } catch {
      /* keep now() */
    }
    external.push({ dir, branch: wt.branch, project, createdAt, external: true });
  }
  return [...owned, ...external];
}

/** All workspace records, regardless of parent (scan.ts grouping lookup). */
export async function listAll(): Promise<WorkspaceRecord[]> {
  return readAll();
}

/**
 * Count of dirty files in a worktree (`git status --porcelain | wc -l`
 * equivalent). Returns 0 for a clean tree or if git fails (removed dir etc).
 */
export async function dirtyCount(dir: string): Promise<number> {
  try {
    const out = await git(dir, ['status', '--porcelain']);
    return out.split('\n').filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/**
 * True when no TRACKED file has uncommitted changes (staged or not). Untracked files are
 * deliberately ignored — unlike dirtyCount, which counts them. Merge uses this to tell
 * "real edits a merge would not carry" (refuse) from "a build artifact left in the tree"
 * (safe to discard once the commits are merged). Fails CLOSED: if git can't answer, report
 * dirty so the caller refuses rather than force-removing on a bad read.
 */
async function isTrackedClean(dir: string): Promise<boolean> {
  try {
    await git(dir, ['diff', '--quiet', 'HEAD']); // non-zero exit → throws → dirty
    return true;
  } catch {
    return false;
  }
}

/** How many commits `branch` has that `project`'s current HEAD does not. 0 = nothing to merge. */
async function commitsAhead(project: string, branch: string): Promise<number> {
  try {
    const out = await git(project, ['rev-list', '--count', `HEAD..${branch}`]);
    return Number(out.trim()) || 0;
  } catch {
    return 0; // can't tell → treat as nothing to merge (guard refuses; never force-removes)
  }
}

const notOurs = (dir: string) =>
  new Error(`${dir} is no longer a worktree, but it has files in it. Move or delete that folder, then try again.`);

/** Whether git still has this folder as a worktree. Throws when git can't answer. */
async function gitLists(project: string, dir: string): Promise<boolean> {
  const out = await git(project, ['worktree', 'list', '--porcelain']);
  const same = gitPath(await realpath(dir).catch(() => dir)).toLowerCase();
  return out.split('\n').some((l) => l.startsWith('worktree ') && l.slice('worktree '.length).trim().toLowerCase() === same);
}

/**
 * Git for Windows deletes THROUGH a junction: a node_modules linked from the main checkout would be
 * emptied there. So every link goes first, and only the link. Links in git's own list are left: git
 * made those itself and removes them as links. Throws when anything can't be read or unlinked.
 */
async function unlinkJunctions(dir: string, force: boolean): Promise<void> {
  const tracked = new Set(
    (await git(dir, ['ls-files', '-s', '-z'])).split('\0').filter((l) => l.startsWith('120000 ')).map((l) => path.join(dir, l.slice(l.indexOf('\t') + 1))),
  );
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const at = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        if (force || !tracked.has(at)) await unlink(at);
      } else if (entry.isDirectory()) await walk(at);
    }
  };
  await walk(dir);
}

/**
 * `git worktree remove`, finished when Windows stops it halfway. While any process has its cwd in the
 * folder, git deletes the files and forgets the worktree, and only then fails on the folder itself.
 * The caller has moved away what must be kept. When git refuses, nothing was deleted, and it throws.
 */
async function removeWorktree(project: string, dir: string, force: boolean, run: typeof git = git): Promise<void> {
  const wasWorktree = existsSync(path.join(dir, '.git'));
  if (wasWorktree && process.platform === 'win32') await unlinkJunctions(dir, force);
  try {
    await run(project, ['worktree', 'remove', ...(force ? ['--force'] : []), dir]);
    return;
  } catch (e) {
    if (existsSync(path.join(dir, '.git')) || (await gitLists(project, dir))) throw e;
  }
  for (const end = Date.now() + 10_000; existsSync(dir); await new Promise((r) => setTimeout(r, 200))) {
    try {
      // Files that are here later, after an earlier try, are not known to be git's leftovers.
      if (wasWorktree) await rm(dir, { recursive: true, force: true });
      else await rmdir(dir);
    } catch (e) {
      if (!wasWorktree && (e as NodeJS.ErrnoException).code === 'ENOTEMPTY') throw notOurs(dir);
      if (Date.now() > end) throw new Error(`The worktree is removed, but a program still uses its folder: ${dir}. Close that program, then try again.`);
    }
  }
}

/**
 * Finish a workspace. merge: `git merge --no-ff <branch>` in the parent repo
 * (failure surfaces stderr, nothing else happens — worktree/branch/record all
 * survive so the user can resolve manually and retry). keep: remove the
 * worktree, branch survives. discard: force-remove worktree + delete branch.
 * The record is dropped from workspaces.json only on success. `hooksNote` = the merge ran no git
 * hooks, and the message for the user that says so.
 *
 * Server-side dirty guard on discard: never silent-discard uncommitted work
 * even if a stale/never-polled client sends the request — `force` must be
 * explicit (the client sets it only after its typed "discard" confirm). This
 * is the durable half of the guard; the client-side typed confirm is the UX
 * half, and both must independently hold.
 */
export async function remove(
  dir: string,
  // freeFolder: called when nothing can refuse any more, to end what still runs in the folder.
  opts: { mode: RemoveMode; force?: boolean; freeFolder?: (dir: string) => Promise<void> },
): Promise<{ leftovers: string | null; hooksNote?: string }> {
  const all = await readAll();
  const record = all.find((r) => r.dir === dir);
  if (!record) throw new Error(`unknown workspace dir: ${dir}`);
  await refuseWhileRunUses(dir); // in every mode, also with force
  // Where this workspace's gitignored files were moved, if any — surfaced to the client so a
  // preserved .env / dev.sqlite isn't a silent surprise.
  let leftovers: string | null = null;
  let hooksNote: string | undefined;
  // When it fails, the removal says that the folder is in use.
  const freeFolder = () => opts.freeFolder?.(dir).catch((e) => console.error('[seshmux] could not close the terminals of a workspace:', e));

  if (opts.mode === 'merge') {
    // Merge is the mode users pick to KEEP work, so it must never destroy any — but it also
    // must not refuse a finished workspace just because a build artifact is lying around.
    // Precise guards instead of a blanket "is anything dirty" (which re-broke S4-4).
    // worktreeState THROWS if git can't answer, so a bad read refuses instead of removing.
    // null = the worktree dir is already gone; nothing to destroy, so no guard applies and the
    // remove below just cleans up git's record (R7-3).
    const state = await worktreeState(dir);
    //   1. Uncommitted edits to TRACKED files are real work that a merge does NOT move (it
    //      moves commits) and the force-remove below would destroy them (R5-1).
    if (state?.trackedDirty) {
      throw new Error('workspace has uncommitted changes — commit them in the workspace before merging');
    }
    //   2. Ignored FILES (.env, dev.sqlite, tsbuildinfo …) are in no commit and are deleted by
    //      the remove below — even a non-force one (R6-1). Preserve them instead of judging
    //      which ones matter (R7-1); done after the merge succeeds, just before removal.
    //   3. Nothing committed to merge at all: `merge --no-ff` would exit 0 ("Already up to
    //      date") and the force-remove would silently delete an untracked-but-real file the
    //      agent wrote and never staged, while reporting success (the other half of R5-1).
    // With no worktree left there is no such file, and a merge that already landed may be finished.
    if (state && (await commitsAhead(record.project, record.branch)) === 0) {
      throw new Error('workspace has no commits to merge — commit the work in the workspace first');
    }
    // Past the guards the worktree holds only untracked leftovers inside rebuildable dirs and
    // the branch has real commits, so the merge genuinely moves the work.
    // Was the PARENT already mid-merge (the user's own conflict, maybe hand-resolved) before
    // we touched it? If so our merge refuses to start ("You have not concluded your merge"),
    // and aborting on the way out would destroy THEIR work (R5-2). Only abort a mid-merge we
    // created ourselves.
    const parentWasMidMerge = await git(record.project, ['rev-parse', '--verify', 'MERGE_HEAD'])
      .then(() => true)
      .catch(() => false);
    // Never with hooks: agents write the branch, and which of its files git would run as a hook
    // (links, husky, lefthook) is a list that can only be got wrong.
    if (await hasHooks(record.project)) hooksNote = HOOKS_NOTE;
    const run = gitWithoutHooks;
    try {
      await run(record.project, ['merge', '--no-ff', record.branch]);
    } catch (e) {
      // A real conflict leaves the parent mid-merge (MERGE_HEAD set, conflict markers). Abort
      // so the parent is restored to its pre-merge HEAD, then rethrow — the route reports 409
      // and worktree/branch/record all survive for a manual retry (S4-6).
      if (!parentWasMidMerge) {
        await run(record.project, ['merge', '--abort']).catch(() => {});
      }
      throw e;
    }
    if (!hooksNote && (await hasHooks(record.project))) hooksNote = HOOKS_NOTE; // the branch brought them
    // Merge succeeded and (per the guards above) the worktree holds no tracked edits and the
    // branch's commits are now in the parent. Move its ignored files AND untracked files to
    // safety, then force-remove: a plain remove refuses on untracked leftovers, which would
    // misreport a DONE merge as a 409 and wedge every retry (the re-merge is a no-op, the
    // remove fails again). Untracked files are the other half of R5-1: a merge moves COMMITS,
    // so a never-staged file the agent wrote (`?? newfeature.ts`) is in none of them — the old
    // ignored-only preserve let the force-remove destroy it while reporting success.
    await freeFolder();
    const last = await worktreeState(dir); // its agent may have written until now
    if (last?.trackedDirty) {
      throw new Error('The merge is done, but the workspace got uncommitted changes in the meantime. Commit them there and merge again, or undo them and choose Keep.');
    }
    if (last) {
      leftovers = await preserveIgnoredFiles(record.project, dir, [...last.ignoredFiles, ...last.untrackedFiles]);
    }
    await removeWorktree(record.project, dir, true, run);
  } else if (opts.mode === 'keep') {
    // `worktree remove` deletes ignored files too, even without --force (R6-1). A vanished
    // worktree (state null) has nothing to lose — remove still cleans up the record (R7-3).
    const state = await worktreeState(dir);
    // git would refuse it too, but only after the ignored files were moved away.
    if (state && (state.trackedDirty || state.untracked > 0)) {
      throw new Error('workspace has uncommitted changes: commit or remove them first');
    }
    await freeFolder();
    const last = await worktreeState(dir); // its agent may have written until now
    if (last && (last.trackedDirty || last.untracked > 0)) throw new Error('workspace has uncommitted changes: commit or remove them first');
    if (last) leftovers = await preserveIgnoredFiles(record.project, dir, last.ignoredFiles);
    await removeWorktree(record.project, dir, false);
  } else {
    // discard is destructive BY INTENT, so ignored files are fair game once forced — but the
    // dirty guard itself must fail closed: worktreeState throws on an unreadable git state
    // rather than reporting "clean" like the old dirtyCount did (R6-2).
    const guard = async () => {
      if (opts.force) return;
      const state = await worktreeState(dir);
      if (state && (state.trackedDirty || state.untracked > 0)) {
        throw new Error('workspace has uncommitted changes — discard requires force');
      }
      // Commits no other branch has, local or remote: such as a whole run's work.
      const only = ['rev-list', '--count', record.branch, '--not', `--exclude=${record.branch}`, '--branches', '--remotes'];
      const n = Number((await git(record.project, only)).trim());
      if (n !== 0) {
        throw new Error(`${n} commit${n === 1 ? ' is' : 's are'} only on this branch and would be lost — discard requires force`);
      }
    };
    await guard();
    await freeFolder();
    await guard(); // its agent may have written until now
    await removeWorktree(record.project, dir, true);
    await git(record.project, ['branch', '-D', record.branch]);
  }

  await update((records) => ({ records: records.filter((r) => r.dir !== dir), result: undefined }));
  return { leftovers, ...(hooksNote && { hooksNote }) };
}

// Two reviews can pass at once, and they share one worktree.
let mergeQueue: Promise<unknown> = Promise.resolve();

/**
 * Merge one commit into `branch` inside that branch's own worktree. Returns the conflicting
 * files; then the merge was undone and nothing changed. Refuses unless the worktree is on
 * `branch` with no uncommitted edits, so undoing can never destroy someone's work.
 */
export function mergeInto(dir: string, branch: string, commit: string, message: string): Promise<string[]> {
  const run = mergeQueue.then(() => mergeOne(dir, branch, commit, message));
  mergeQueue = run.catch(() => {});
  return run;
}

/** How many of the shared branch's own merges since `from` have no signature, where the project signs its commits. */
export async function unsignedMerges(dir: string, from: string): Promise<number> {
  const wants = (await git(dir, ['config', '--type=bool', 'commit.gpgsign']).catch(() => '')).trim() === 'true';
  if (!wants) return 0;
  // Only looks for a signature: checking one would run a program.
  const out = await git(dir, ['-c', 'log.showSignature=false', 'log', '--first-parent', '--merges', '--format=raw', `${from}..HEAD`]).catch(() => '');
  return out.split(/^(?=commit )/m).filter((c) => c.startsWith('commit ') && !/^gpgsig/m.test(c)).length;
}

const MERGE_TIMEOUT_MS = 2 * 60_000;
const SIGN_TIMEOUT_MS = 20_000;

const conflictsIn = async (dir: string): Promise<string[]> =>
  (await git(dir, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '')).split('\0').filter(Boolean);

async function mergeOne(dir: string, branch: string, commit: string, message: string): Promise<string[]> {
  const on = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (on !== branch) throw new Error(`${dir} should be on ${branch} but is on ${on}`);
  const midMerge = await git(dir, ['rev-parse', '--verify', 'MERGE_HEAD']).then(
    () => true,
    () => false,
  );
  if (midMerge || !(await isTrackedClean(dir))) {
    throw new Error(`The shared branch has uncommitted changes. Commit or undo them in ${dir} first.`);
  }
  try {
    const merge = (sign: boolean, timeout: number) =>
      gitWithoutHooks(dir, [...(sign ? [] : ['-c', 'commit.gpgsign=false']), 'merge', '--no-ff', '-m', message, commit], timeout);
    // Every run waits for this, and signing can ask for a passphrase or a key to touch while nobody
    // is there. So it gets a short time, and then the merge is made without it.
    const signs = (await git(dir, ['config', '--type=bool', 'commit.gpgsign']).catch(() => '')).trim() === 'true';
    const signed = signs && (await merge(true, SIGN_TIMEOUT_MS).then(() => true, async (e) => {
      if ((await conflictsIn(dir)).length) throw e;
      console.error(`[seshmux] a merge in ${dir} could not be signed, so it is made unsigned:`, (e as Error).message);
      await gitWithoutHooks(dir, ['merge', '--abort']).catch(() => {});
      return false;
    }));
    if (!signed) await merge(false, MERGE_TIMEOUT_MS);
    return [];
  } catch (e) {
    const conflicts = await conflictsIn(dir);
    await gitWithoutHooks(dir, ['merge', '--abort']).catch(() => {}); // fails when the merge never began
    if ((e as { killed?: boolean }).killed) throw new Error(`git merge did not finish within ${MERGE_TIMEOUT_MS / 60_000} minutes in ${dir}`);
    if (!conflicts.length) throw e;
    return conflicts;
  }
}

// The ADOPT half of reconcile: find worktrees that exist on disk with no record.
//
// Scoped deliberately to worktreesRoot() — the directory WE create workspaces in
// (<configDir>/worktrees/<repo-base>/<slug-n>). We never walk the user's repos looking for
// worktrees to claim, so a worktree they made by hand can't be swallowed; and we only adopt a
// branch in our own `agent/` namespace. The parent repo is asked of git itself (the main
// worktree in `git worktree list`), because the record that would have told us is exactly the
// thing that went missing.
async function findOrphanWorktrees(known: Set<string>): Promise<WorkspaceRecord[]> {
  const root = worktreesRoot();
  const found: WorkspaceRecord[] = [];
  let repoDirs: string[];
  try {
    repoDirs = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return []; // no worktrees root yet — nothing to adopt
  }
  for (const repoDir of repoDirs) {
    let slugDirs: string[];
    try {
      slugDirs = (await readdir(path.join(root, repoDir), { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const slug of slugDirs) {
      const dir = path.join(root, repoDir, slug);
      let real: string;
      try {
        real = await realpath(dir);
      } catch {
        continue;
      }
      if (known.has(real)) continue; // already recorded — not an orphan

      try {
        // `git worktree list` run FROM the worktree lists the whole set, main tree first.
        const out = await git(real, ['worktree', 'list', '--porcelain']);
        const dirs = out
          .split('\n')
          .filter((l) => l.startsWith('worktree '))
          .map((l) => l.slice('worktree '.length).trim());
        // A worktree git no longer tracks (its admin data was pruned) isn't adoptable — the
        // dir is just leftover files. Leave it; only git can tell us it's still a worktree.
        // Compare in git's separator form: a raw compare never matched on win32, so nothing
        // was ever adoptable there.
        const gitReal = gitPath(real);
        const reported = dirs[0];
        if (!reported || reported === gitReal || !dirs.includes(gitReal)) continue;
        // Store the NATIVE realpath, not git's forward-slash form: create() records
        // canon(repoPath) and list() matches records on it, so an adopted record must key
        // identically or list() would never return it. canon() is identity-ish on posix
        // (git already reports realpaths there).
        const project = await canon(reported);

        const branch = (await git(real, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        if (!branch.startsWith('agent/')) continue; // not ours — never claim it

        let createdAt = Date.now();
        try {
          createdAt = Math.floor((await stat(real)).birthtimeMs || Date.now());
        } catch {
          /* keep now() */
        }
        found.push({ dir: real, branch, project, createdAt });
      } catch {
        continue; // not a git worktree / git unreachable — leave it alone
      }
    }
  }
  return found;
}

/**
 * Boot reconcile, BOTH directions:
 *  - prune: a record whose worktree is gone from disk (or that git no longer tracks).
 *  - adopt: a worktree on disk under our worktrees root with NO record — re-create the record.
 *
 * The adopt half used to be missing while the docstring claimed both, so a lost record (crash
 * between `git worktree add` and the json write, or the concurrent-write lost update fixed
 * above) left a worktree that the UI could not see and remove() refused to touch ("unknown
 * workspace dir") — invisible, permanent, and consuming a branch name. D5-2.
 */
export async function reconcile(): Promise<void> {
  const all = await readAll();
  const kept: WorkspaceRecord[] = [];
  for (const record of all) {
    if (!existsSync(record.dir)) continue; // dir gone — drop the record
    if (!existsSync(record.project)) continue; // parent repo gone too
    try {
      const out = await git(record.project, ['worktree', 'list', '--porcelain']);
      const dirs = out
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
        .map((l) => l.slice('worktree '.length).trim());
      // git resolves symlinks in its report (e.g. macOS /tmp -> /private/tmp),
      // so compare realpaths, not raw strings, or every workspace on macOS
      // gets silently pruned on the next boot. gitPath() additionally puts the
      // realpath in git's separator form — without it the same silent prune hit
      // EVERY workspace on native Windows, on every boot.
      const real = await realpath(record.dir);
      if (!dirs.includes(gitPath(real))) {
        await rmdir(record.dir).catch(() => {}); // only when empty: a removal Windows stopped halfway
        continue; // git doesn't know this worktree anymore
      }
    } catch {
      // Git can't answer now, which says nothing about the worktree. Without its record the shared
      // branch of a run could never be finished here again: only agent/* branches are adopted.
    }
    kept.push(record);
  }

  const adopted = await findOrphanWorktrees(new Set(kept.map((r) => r.dir)));
  if (kept.length === all.length && adopted.length === 0) return; // nothing drifted

  // Apply under the lock: reconcile runs at boot, but a create() from an early request must
  // not be clobbered by a snapshot taken before it landed. Re-derive from the CURRENT records:
  // keep only those we validated, and add adopted ones that still have no record.
  const keptDirs = new Set(kept.map((r) => r.dir));
  await update((records) => {
    const surviving = records.filter((r) => keptDirs.has(r.dir) || !all.some((a) => a.dir === r.dir));
    const have = new Set(surviving.map((r) => r.dir));
    return { records: [...surviving, ...adopted.filter((a) => !have.has(a.dir))], result: undefined };
  });
}
