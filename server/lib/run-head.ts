// The shared branch may only move because the engine merged work that passed its review. Agents
// can reach the branch too, so every head the engine made is remembered, and anything else that
// turns up there stops the run until the user says what to do with it. So do changes in its folder
// that are in no commit: checks and reviewers read those files, and the next merge would mix with them.

import { createHash, randomUUID } from 'node:crypto';
import type { Run, RunQuestion } from './runs';
import { contentsOf, hiddenFiles, uncommitted } from './run-checks';
import { clean } from './task-agents';
import type { Task } from './tasks';
import { git } from './workspaces';

const KEEP = 'Keep them';
const STOP = 'Stop the run';

export const isAncestor = (dir: string, commit: string, of: string): Promise<boolean> =>
  git(dir, ['merge-base', '--is-ancestor', commit, of]).then(
    () => true,
    (e: { code?: unknown }) => {
      if (e.code === 1) return false;
      throw e;
    },
  );

/** Where the branch is, and what its folder has checked out. They are the same unless someone interfered. */
async function look(run: Run): Promise<{ branch: string; folder: string }> {
  const read = async (ref: string) => (await git(run.dir, ['rev-parse', '--verify', ref])).trim();
  const [branch, folder] = await Promise.all([read(`refs/heads/${run.branch}`), read('HEAD')]);
  return { branch, folder };
}

async function isUnmoved(run: Run): Promise<boolean> {
  const { branch, folder } = await look(run);
  return branch === run.head && folder === run.head;
}

/** Changes in the folder of the shared branch that nobody committed. No agent of the run works there. */
async function strayFiles(run: Run): Promise<string[]> {
  const [changed, hidden] = await Promise.all([uncommitted(run.dir, 'all'), hiddenFiles(run.dir)]);
  // What the checks left is fine only while it is still exactly that.
  const left = new Map(Object.entries(run.leftovers ?? {}));
  const now = await contentsOf(run.dir, changed.filter((f) => left.has(f)));
  return [...changed.filter((f) => !now[f] || now[f] !== left.get(f)), ...hidden.map((f) => `${f} (git is told to ignore changes in it)`)];
}

/** The folder is exactly the commit the run is at. If not, the next step asks the user. */
export const isClean = async (run: Run): Promise<boolean> => (await isUnmoved(run)) && !(await strayFiles(run)).length;

/** The content git gives a merge. Anything else in it came from somewhere else, such as a hook. */
const mergedTree = async (dir: string, into: string, commit: string) =>
  (await git(dir, ['merge-tree', '--write-tree', into, commit])).split('\n')[0];

/** Without this, every merge would look like someone else's. */
export async function checkGit(dir: string): Promise<void> {
  await mergedTree(dir, 'HEAD', 'HEAD').catch(() => {
    throw new Error('Plans with agents need git 2.38 or newer');
  });
}

/** After the engine's own merge of `commit`. Any other result is left for `checkHead` to find. */
export async function followMerge(run: Run, commit: string): Promise<void> {
  const to = (await git(run.dir, ['rev-parse', 'HEAD'])).trim();
  if (await isOurs(run, to, [commit])) moveTo(run, to);
}

function moveTo(run: Run, head: string): void {
  if (run.heads.includes(run.head)) run.heads.push(head); // not on top of kept commits, which nobody reviewed
  run.head = head;
}

/** True when everything up to `to` is merges as the engine makes them, of exactly the `passed` commits. */
async function isOurs(run: Run, to: string, passed: string[]): Promise<boolean> {
  try {
    const list = (await git(run.dir, ['rev-list', '--first-parent', '--parents', `${run.head}..${to}`])).trim();
    let at = run.head;
    for (const line of list.split('\n').filter(Boolean).reverse()) {
      const [commit, first, second, ...more] = line.split(' ');
      if (first !== at || !passed.includes(second) || more.length) return false;
      if ((await mergedTree(run.dir, first, second)) !== (await git(run.dir, ['rev-parse', `${commit}^{tree}`])).trim()) return false;
      at = commit;
    }
    return at === to;
  } catch {
    return false; // asking the user is always safe
  }
}

/** What was merged into the shared branch since `at`, newest first. */
export async function mergedSince(run: Run, at: number): Promise<string[]> {
  const out = await git(run.dir, ['log', '--first-parent', '-n', '30', '--format=%ct %h %s', run.head]);
  return out.split('\n').filter((l) => Number(l.split(' ')[0]) * 1000 > at - 1000).map((l) => clean(l.slice(l.indexOf(' ') + 1)).slice(0, 200));
}

const shorten = (all: string[]) => (all.length > 20 ? [...all.slice(0, 20), `- and ${all.length - 20} more`] : all);

async function commits(run: Run, from: string, to: string): Promise<string[]> {
  const out = await git(run.dir, ['log', '--format=%h %an: %s', `${from}..${to}`]);
  return shorten(out.split('\n').filter(Boolean).map((l) => `- ${clean(l).slice(0, 200)}`));
}

async function askAbout(run: Run, at: { branch: string; folder: string }, stray: string[], moved: string): Promise<RunQuestion> {
  const ask = (text: string, options: string[]): RunQuestion => ({ id: randomUUID(), text, options, recommendation: '', moved });
  if (stray.length) {
    return ask(
      `Files in the folder of ${run.branch} were changed, but not committed. No agent of the run works there, so nobody reviewed this:\n${shorten(
        stray.map((f) => `- ${clean(f).replace(/\s+/g, ' ').slice(0, 200)}`),
      ).join('\n')}\n\nThe run waits, and it does not undo them for you. Look at them in ${run.dir}. Undo them, or commit them there if they should stay: then you are asked about that commit. After that the run goes on by itself.`,
      [STOP],
    );
  }
  if (at.branch !== at.folder) {
    return ask(`The folder of the shared branch is no longer on ${run.branch}. Check that branch out again in ${run.dir}, and the run goes on by itself.`, [STOP]);
  }
  const [added, removed] = await Promise.all([commits(run, run.head, at.branch), commits(run, at.branch, run.head)]);
  return ask(
    [
      `${run.branch} was changed by someone other than the run.`,
      added.length && `These commits were added, and no agent of the run had them approved:\n${added.join('\n')}`,
      removed.length && `These commits of the run were removed:\n${removed.join('\n')}`,
      `Keep the branch as it is now, or stop the run? If you keep it, every check runs again and ${
        run.spec.reviewers.length ? "the plan's reviewers read all of it" : 'nobody reviews these commits, because the plan has no reviewers'
      }. To undo the change instead, put ${run.branch} back on ${run.head.slice(0, 12)}, and the run goes on by itself.`,
    ]
      .filter(Boolean)
      .join('\n\n'),
    [KEEP, STOP],
  );
}

/**
 * Before every step of a run. False = the branch was moved or its folder changed, and the run waits
 * for the user. While the checks run, they may write files there: `checking`.
 */
export async function checkHead(run: Run, tasks: Task[], checking = false): Promise<boolean> {
  run.head ??= run.startCommit;
  run.heads ??= [run.startCommit];
  const at = await look(run);
  if (at.branch === at.folder && at.branch !== run.head) {
    const passed = tasks.flatMap((t) => (t.runId === run.id && t.review?.verdict === 'pass' ? [t.review.commit] : []));
    if (await isOurs(run, at.branch, passed)) moveTo(run, at.branch);
  }
  const asked = run.questions.find((q) => q.moved);
  const unmoved = at.branch === run.head && at.folder === run.head;
  // A ready run does nothing with the folder, and the user may be trying out the result there. While
  // the commands wait for approval nothing runs either, and changed check files are offered again.
  const stray = unmoved && !checking && run.status !== 'ready' && run.status !== 'approve-commands' ? await strayFiles(run) : [];
  if (unmoved && !stray.length) {
    if (asked) {
      run.questions = run.questions.filter((q) => q !== asked);
      if (!run.questions.length) run.status = 'running';
    }
    return true;
  }
  const moved = stray.length ? `uncommitted ${createHash('sha256').update(stray.join('\0')).digest('hex')}` : `${at.branch} ${at.folder}`;
  if (asked?.moved !== moved) {
    run.questions = [await askAbout(run, at, stray, moved), ...run.questions.filter((q) => q !== asked)];
  }
  run.status = 'user';
  return false;
}

/** The user's answer to that question. The run does not count these commits as its own. */
export async function settleHead(run: Run, question: RunQuestion, choice: string): Promise<void> {
  if (choice === STOP) {
    run.status = 'stopped';
    return;
  }
  const { branch, folder } = await look(run);
  if (`${branch} ${folder}` !== question.moved) throw new Error('The branch changed again. Look at the new question.');
  run.head = run.kept = branch;
  run.questions = run.questions.filter((q) => !q.check); // about a commit that is not the newest any more
  Object.assign(run, { results: [], accepted: [], reviewed: undefined, reviewedBy: {} });
}
