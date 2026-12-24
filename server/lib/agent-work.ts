// What an agent's branch changed: its files, commits and one file's diff, against where the
// branch started. Read only. Every git call runs in the project folder, so it works after the
// worktree is gone, and branch names come from the stored task.

import { resolveMergeBase } from './git-stats';
import { clean } from './task-agents';
import type { Task } from './tasks';
import { defaultBranch, git } from './workspaces';

export const FILES_MAX = 200;
export const COMMITS_MAX = 20;
export const DIFF_MAX = 200 * 1024;

export type WorkFile = { path: string; added: number; removed: number; status: 'added' | 'modified' | 'deleted' };
export type AgentWork = {
  gone?: boolean; // its branch no longer exists
  files: WorkFile[]; // committed changes only, at most FILES_MAX
  fileCount: number;
  commitCount: number;
  commits: { hash: string; subject: string }[]; // newest first, at most COMMITS_MAX
};
type Range = { from: string; tip: string };

const one = async (repo: string, args: string[]) => (await git(repo, args).catch(() => '')).trim();
const commitOf = (repo: string, ref: string) => one(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
export const tipOf = (repo: string, task: Pick<Task, 'branch'>) =>
  task.branch ? commitOf(repo, `refs/heads/${task.branch}`) : Promise.resolve('');

/** Where the branch was made, from its reflog. '' when git no longer remembers. */
async function createdAt(repo: string, branch: string): Promise<string> {
  const log = (await one(repo, ['log', '-g', '--format=%H %gs', `refs/heads/${branch}`, '--'])).split('\n');
  const [hash, ...subject] = log[log.length - 1].split(' ');
  return subject.join(' ').startsWith('branch: Created') ? hash : '';
}

async function rangeFor(repo: string, task: Pick<Task, 'branch' | 'base'>): Promise<Range | null> {
  const tip = await tipOf(repo, task);
  if (!tip) return null;
  const created = await createdAt(repo, task.branch!);
  if (created === tip) return { from: tip, tip };
  const base = task.base && (await commitOf(repo, `refs/heads/${task.base}`)) ? `refs/heads/${task.base}` : null;
  const baseRef = base ?? (await defaultBranch(repo));
  let from = base ? await one(repo, ['merge-base', base, tip]) : await resolveMergeBase(repo, baseRef, tip);
  if (from === tip) {
    // Merged already, so the two share everything. The merge that brought it in says where it left.
    const merges = await one(repo, ['log', '--merges', '--ancestry-path', '--reverse', '--topo-order', '--format=%P', `${tip}..${baseRef}`, '--']);
    const merge = merges.split('\n').map((l) => l.split(' ')).find((parents) => parents.indexOf(tip) > 0);
    from = merge ? await one(repo, ['merge-base', merge[0], tip]) : '';
  }
  // A fast-forward leaves no merge to read.
  if (!from || from === 'HEAD') from = created || tip;
  return { from, tip };
}

const KIND: Record<string, WorkFile['status']> = { A: 'added', D: 'deleted' };

/** --no-renames: a moved file is one deleted and one added, so each path has a diff of its own. */
async function filesOf(repo: string, { from, tip }: Range): Promise<WorkFile[]> {
  const diff = (how: string) => git(repo, ['diff', how, '--no-renames', '-z', from, tip, '--']);
  const [names, stats] = await Promise.all([diff('--name-status'), diff('--numstat')]);
  const lines = new Map<string, [number, number]>();
  for (const row of stats.split('\0').filter(Boolean)) {
    const [a, r, ...name] = row.split('\t');
    lines.set(name.join('\t'), [Number(a) || 0, Number(r) || 0]); // "-" for a binary file
  }
  const parts = names.split('\0');
  const files: WorkFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [added, removed] = lines.get(parts[i + 1]) ?? [0, 0];
    files.push({ path: parts[i + 1], added, removed, status: KIND[parts[i]] ?? 'modified' });
  }
  return files;
}

const NOTHING = { files: [], fileCount: 0, commitCount: 0, commits: [] };

export async function agentWork(repo: string, task: Pick<Task, 'branch' | 'base'>): Promise<AgentWork> {
  const range = await rangeFor(repo, task);
  if (!range) return { gone: true, ...NOTHING };
  const span = `${range.from}..${range.tip}`;
  const [files, count, log] = await Promise.all([
    filesOf(repo, range),
    git(repo, ['rev-list', '--count', span]),
    git(repo, ['log', '-n', String(COMMITS_MAX), '--format=%h%x09%s', span, '--']),
  ]);
  return {
    files: files.slice(0, FILES_MAX),
    fileCount: files.length,
    commitCount: Number(count) || 0,
    commits: log.split('\n').filter(Boolean).map((l) => {
      const [hash, ...subject] = l.split('\t');
      return { hash, subject: clean(subject.join(' ')).slice(0, 200) };
    }),
  };
}

/** The diff of one file of the list. null = not one of them, so nothing is read. */
export async function agentFileDiff(repo: string, task: Pick<Task, 'branch' | 'base'>, file: string): Promise<{ diff: string; truncated: boolean } | null> {
  const range = await rangeFor(repo, task);
  if (!range || !(await filesOf(repo, range)).slice(0, FILES_MAX).some((f) => f.path === file)) return null;
  // --literal-pathspecs: a file may be called "*" or ":(top)".
  const out = await git(repo, ['--literal-pathspecs', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', range.from, range.tip, '--', file]);
  const buf = Buffer.from(out);
  if (buf.length <= DIFF_MAX) return { diff: out, truncated: false };
  return { diff: buf.subarray(0, DIFF_MAX).toString('utf8').replace(/\n[^\n]*$/, ''), truncated: true };
}

const counts = new Map<string, number>();

/** How many files the branch changed, worked out once per commit it is on. undefined = no branch. */
export async function changedCount(repo: string, task: Pick<Task, 'branch' | 'base'>): Promise<number | undefined> {
  const tip = await tipOf(repo, task);
  if (!tip) return undefined;
  const key = `${repo}\0${task.base ?? ''}\0${tip}`;
  let n = counts.get(key);
  if (n === undefined) {
    const range = await rangeFor(repo, task);
    if (!range) return undefined;
    n = (await filesOf(repo, range)).length;
    if (counts.size > 2000) counts.clear(); // ponytail: crude bound
    counts.set(key, n);
  }
  return n;
}
