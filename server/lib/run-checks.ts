// Runs the check commands the user approved, outside any agent's permission prompts. So every
// guard fails closed: nothing runs unless the approval still matches what is on disk right now,
// and a result only counts for a commit that was there, unchanged, from start to end.
//
// Approval covers the command text and the harness's files. It does not cover the rest of the
// project, which a command such as `npm test` also runs.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { PlanCheck, RunSpec } from './run-spec';
import { clean } from './task-agents';
import { isOwned, sharedPath } from './tasks';
import { git } from './workspaces';

export interface CheckResult {
  checkId: string;
  commit: string;
  ok: boolean; // it exited with 0, whatever the check expects on the starting code
  broken?: boolean; // it never got to an answer: it could not start, or ran too long
  output: string;
  at: number;
  by: 'command' | 'reviewer' | 'user';
}

export const OUTPUT_MAX = 8000;
const TIMEOUT_MS = 15 * 60_000;

/** The commands or the harness's files are not what the user approved. */
export class ApprovalChanged extends Error {
  constructor() {
    super('The check commands or their files changed, so they need your approval again');
    this.name = 'ApprovalChanged';
  }
}

/** The worktree moved to another commit meanwhile, so the results are about neither. */
export class HeadMoved extends Error {
  constructor() {
    super('The branch moved to another commit while its checks ran');
    this.name = 'HeadMoved';
  }
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function headOf(dir: string): Promise<string> {
  const [prefix, commit] = (await git(dir, ['rev-parse', '--show-prefix', 'HEAD'])).split('\n');
  // A folder that lost its own .git would answer for the repository around it.
  if (prefix || !/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`${dir} is not the root of a git worktree`);
  return commit;
}

/** Every file at HEAD, as `<mode> blob <id>\t<path>`. */
const treeOf = async (dir: string) => (await git(dir, ['ls-tree', '-r', '-z', 'HEAD'])).split('\0').filter(Boolean);
const pathOf = (entry: string) => entry.slice(entry.indexOf('\t') + 1);

/** A hash of the file as it is on disk. Throws when that is not all a command would read. */
async function diskHash(dir: string, file: string): Promise<string> {
  const parts = file.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const at = path.join(dir, ...parts.slice(0, i));
    const info = await lstat(at).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    });
    if (!info) return 'missing';
    if (info.isSymbolicLink()) {
      throw new Error(`${parts.slice(0, i).join('/')} is a link, so approval cannot cover what it points to`);
    }
  }
  // git may check the same text out with CRLF; that is not a change to what was approved.
  const raw = await readFile(path.join(dir, file), 'latin1');
  return sha(Buffer.from(raw.replace(/\r\n/g, '\n'), 'latin1'));
}

/**
 * What an approval is tied to: the setup command, the check commands, and the harness's files,
 * both as committed and as they are on disk, because the working copy is what would run.
 * Throws when git or the disk cannot answer.
 */
export async function commandsHash(
  dir: string,
  spec: RunSpec,
  commands: PlanCheck[],
  harnessOwns: string[],
): Promise<string> {
  await headOf(dir);
  // Filtered here and not by git, so that Scripts also covers scripts where they are one folder.
  const owns = harnessOwns.map((p) => p.toLowerCase());
  const covered = (file: string) => isOwned(file.toLowerCase(), owns);
  const names = async (...args: string[]) => (await git(dir, ['ls-files', '-z', ...args])).split('\0');
  const [tree, index, untracked, ignored] = await Promise.all([
    treeOf(dir),
    names(),
    names('-o', '--exclude-standard'),
    names('-o', '-i', '--exclude-standard', '--directory'), // a fully ignored folder is one entry
  ]);
  // Refused, not hashed: they differ between worktrees, so approving again would not help.
  const hidden = ignored
    .map((p) => p.replace(/\/$/, ''))
    .find((p) => p && sharedPath([p.toLowerCase()], owns));
  if (hidden) throw new Error(`git ignores ${hidden}, so approval cannot cover it. Keep it out of the check files.`);

  const head = tree.filter((entry) => covered(pathOf(entry)));
  const files = [...new Set([...head.map(pathOf), ...index, ...untracked])].filter(covered).sort();
  // Behind a linked folder or inside another repository, git lists nothing of it here.
  const unseen = harnessOwns.find(
    (own) => existsSync(path.join(dir, own)) && !files.some((f) => isOwned(f.toLowerCase(), [own.toLowerCase()])),
  );
  if (unseen) throw new Error(`git lists no files in ${unseen}, so approval cannot cover it`);

  const disk: [string, string][] = [];
  for (const file of files) disk.push([file, await diskHash(dir, file)]);
  return sha(
    JSON.stringify({
      setup: spec.setup ?? null,
      commands: commands.map((c) => [c.id, c.name, c.proves, c.command ?? null, c.expect ?? null]),
      head,
      disk,
    }),
  );
}

/** Ends a process and everything it started, including children in a process group of their own. */
function killTree(pid: number): void {
  const quiet = { timeout: 5000, windowsHide: true } as const;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { ...quiet, stdio: 'ignore' });
    return;
  }
  const ps = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { ...quiet, encoding: 'utf8' });
  const rows = (ps.stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const parent of tree) for (const [child, of] of rows) if (of === parent) tree.push(child);
  for (const target of [-pid, ...tree]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

// Commands run in their own process group, so they would outlive a server that stops.
const active = new Map<number, string>(); // process id -> its folder
process.on('exit', () => [...active.keys()].forEach(killTree));

/** Ends the command that runs in this folder now. */
export function endChecks(dir: string): void {
  for (const [pid, at] of active) if (at === dir) killTree(pid);
}

/** What seshmux sets for itself is not the user's: `npm ci` skips dev packages in production. */
function userEnv(): NodeJS.ProcessEnv {
  const own = /^(SESHMUX_.*|NODE_ENV|PORT)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !own.test(name)));
  // Python's cache files beside a check script would be files that approval cannot cover.
  return { ...env, PYTHONDONTWRITEBYTECODE: '1' } as unknown as NodeJS.ProcessEnv;
}

type Outcome = Pick<CheckResult, 'ok' | 'broken' | 'output'>;

function runCommand(dir: string, command: string, timeoutMs: number): Promise<Outcome> {
  return new Promise((resolve) => {
    const posix = process.platform !== 'win32';
    let output = '';
    let timedOut = false;
    let done = false;
    const child = spawn(command, {
      cwd: dir,
      env: userEnv(),
      shell: true,
      detached: posix, // a process group of its own, so that all of it can be ended
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { pid } = child;
    if (pid) active.set(pid, dir);
    const finish = (ok: boolean, note = '', broken = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pid) active.delete(pid);
      child.stdout.destroy();
      child.stderr.destroy();
      const text = clean(stripVTControlCharacters(output));
      const all = [text, note].filter(Boolean).join('\n').slice(-OUTPUT_MAX);
      resolve({ ok, output: all, ...(broken && { broken }) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid) killTree(pid);
      setTimeout(() => finish(false, limit, true), 2000); // in case its end is never reported
    }, timeoutMs);
    const limit = `Stopped: it ran longer than ${Math.round(timeoutMs / 1000)} seconds`;

    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      // Some spare, because removing the color codes makes it shorter.
      stream.on('data', (chunk: string) => (output = (output + chunk).slice(-4 * OUTPUT_MAX)));
    }
    child.on('error', (e) => finish(false, `Could not start: ${e.message}`, true));
    child.on('exit', (code, signal) => {
      if (posix && pid) {
        try {
          process.kill(-pid, 'SIGKILL'); // what it left running in the background
        } catch {
          /* nothing left */
        }
      }
      const end = () => {
        if (timedOut) finish(false, limit, true);
        else finish(code === 0, code === 0 ? '' : `Ended with ${signal ?? `exit code ${code}`}`, NOT_FOUND.has(code ?? 0));
      };
      child.on('close', end); // all output read
      setTimeout(end, 500); // or something that escaped still holds it open
    });
  });
}

// What a shell answers when there is no such command, or it may not run it.
const NOT_FOUND = new Set(process.platform === 'win32' ? [9009] : [126, 127]);

const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'go.sum', 'mix.lock', 'packages.lock.json', 'pubspec.lock',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'requirements.txt', 'gradle.lockfile', 'Podfile.lock',
]);

/** The files in `dir` that differ from its commit. `.seshmux` is seshmux's own. */
export async function uncommitted(dir: string, untracked: 'normal' | 'no' | 'all' = 'normal'): Promise<string[]> {
  const status = await git(dir, [
    '--no-optional-locks', 'status', '--porcelain', '-z', '--no-renames', `--untracked-files=${untracked}`,
    '--ignore-submodules=none', '--', '.', ':(exclude).seshmux',
  ]);
  return status.split('\0').filter(Boolean).map((l) => l.slice(3));
}

/** Files that git is told to ignore changes in. Lower case is assume-unchanged and S is skip-worktree: git status leaves both out. */
export const hiddenFiles = async (dir: string): Promise<string[]> =>
  (await git(dir, ['ls-files', '-v', '-z'])).split('\0').filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2));

/** What each of these files holds now. Not for folders, which are another repository. */
export async function contentsOf(dir: string, files: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = Object.create(null);
  for (const file of files) {
    const at = path.join(dir, file);
    const info = await lstat(at).catch(() => null);
    if (info?.isSymbolicLink()) out[file] = `link ${await readlink(at)}`;
    else if (info?.isFile()) out[file] = sha(await readFile(at));
  }
  return out;
}

/** Throws when what is on disk is not the commit, because a result would not be about it. */
async function mustMatchCommit(dir: string, untracked: 'normal' | 'no'): Promise<void> {
  const [hidden, files] = await Promise.all([hiddenFiles(dir), uncommitted(dir, untracked)]);
  if (hidden.length) throw new Error(`git is told to ignore changes in: ${hidden.slice(0, 5).join(', ')}`);
  if (files.length) throw new Error(`The results would not count, because these are not committed: ${files.slice(0, 5).join(', ')}`);
}

/**
 * Runs the setup command when it is due, then each command in order. `hash` must be commandsHash
 * over these same commands; it is asked again right before each one runs. Throws ApprovalChanged
 * or HeadMoved, and then there are no results at all.
 */
export async function runChecks(
  dir: string,
  opts: { setup?: string; commands: PlanCheck[]; approved: string; hash: () => Promise<string>; timeoutMs?: number },
): Promise<{ results: CheckResult[]; setupError?: string }> {
  const { setup, approved, timeoutMs = TIMEOUT_MS } = opts;
  const commands = opts.commands.map(({ id, name, command }) => {
    if (!command) throw new Error(`The check "${name}" has no command to run`);
    return { id, command };
  });
  const commit = await headOf(dir);
  const run = async (command: string) => {
    if (!approved || (await opts.hash()) !== approved) throw new ApprovalChanged();
    if ((await headOf(dir)) !== commit) throw new HeadMoved();
    await mustMatchCommit(dir, 'no'); // the command before this one may have changed a file
    const result = await runCommand(dir, command, timeoutMs);
    if ((await headOf(dir)) !== commit) throw new HeadMoved();
    return result;
  };

  if (!approved || (await opts.hash()) !== approved) throw new ApprovalChanged();
  await mustMatchCommit(dir, 'normal');

  if (setup) {
    const locks = (await treeOf(dir)).filter((entry) => LOCKFILES.has(path.posix.basename(pathOf(entry))));
    const key = sha(JSON.stringify([setup, locks]));
    // In the worktree's own git folder: it goes away with the worktree, and no commit includes it.
    const marker = path.join((await git(dir, ['rev-parse', '--absolute-git-dir'])).trim(), 'seshmux-setup');
    if ((await readFile(marker, 'utf8').catch(() => '')) !== key) {
      await rm(marker, { force: true }); // a setup that stops halfway must not look finished
      const { ok, output } = await run(setup);
      if (!ok) return { results: [], setupError: output };
      await writeFile(marker, key);
    }
  }

  const results: CheckResult[] = [];
  for (const { id, command } of commands) {
    results.push({ checkId: id, commit, ...(await run(command)), at: Date.now(), by: 'command' });
  }
  await mustMatchCommit(dir, 'no');
  return { results };
}
