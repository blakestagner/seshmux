// Saved tasks: work you want done in a project, and which worktree an agent is doing it in.
// Typed API over json-store (atomic, serialized writes), same idiom as scratch-store.ts.
//
// The stored state is only what nothing else can tell us. Working / waiting / review come
// from the live agent, so they can't go stale here. An agent going quiet never makes a
// task done: the user does that, or a passed review that merged it into the shared branch.

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from '../daemon-client';
import { createJsonStore, type JsonStore } from './json-store';
import type { ProviderId } from './providers/types';
import type { RunRole } from './run-spec';

export interface TaskCheck {
  text: string;
  done: boolean;
}

export interface Task {
  id: string;
  projectId: string;
  goal: string;
  checks: TaskCheck[];
  provider: ProviderId;
  model?: string; // unset = the CLI's default
  name?: string;
  state: 'todo' | 'started' | 'done';
  createdAt: number;
  // The task's own worktree, set on first start and reused by later ones. It is also how the
  // task finds its agent: a ptyId changes on every restore, the folder never does.
  dir?: string;
  branch?: string;
  // false = the agent is open but has not been given the goal yet.
  promptSent?: boolean;
  // The files and folders its agent may change, relative to the repo. Empty = no limit, but in a run = nothing.
  owns?: string[];
  after?: string[]; // ids of the tasks that must be done before this one starts
  queued?: boolean; // the user pressed Start; it starts by itself once those are done
  base?: string; // the shared branch its work started from and merges into (plans.ts)
  merged?: boolean; // its work is in the shared branch
  runId?: string; // the run it is part of, and its role there
  role?: RunRole;
  standalone?: boolean; // started while a run was active, but not part of it: no contract, no shared branch
  fromLead?: boolean; // suggested by the project's lead agent, which may message its agent
  review?: TaskReview;
  reviewNote?: string; // why the last review stopped without a result or a fix
}

/** A reviewer's findings about one exact commit. Later commits make it out of date. */
export interface TaskReview {
  commit: string;
  provider: ProviderId;
  at: number;
  attempt: number;
  verdict: 'pass' | 'defects';
  checks: { text: string; result: 'met' | 'not met' | 'unverified'; evidence: string }[];
  defects: string[]; // blocking: one is enough to fail the review
  minor?: string[]; // known problems that do not fail it
  outside?: string[]; // files it changed but may not change. Each is also one of the defects.
  accepted?: { text: string; reason: string; at: number }[]; // findings the user accepted as they are
  earlier?: ReviewRound[]; // the reviews before this one, oldest first
}

export interface ReviewRound {
  commit: string;
  problems: string[]; // only those that were new in that round
  answer?: string; // what the agent said about them
}

export const GOAL_MAX = 4000;
export const CHECK_MAX = 300;
export const CHECKS_MAX = 20;
export const OWNS_MAX = 50;
export const AFTER_MAX = 20;

type TaskFile = { v: 1; tasks: Task[] };
const empty = (): TaskFile => ({ v: 1, tasks: [] });

let store: JsonStore<TaskFile> | null = null;
function getStore(): JsonStore<TaskFile> {
  if (!store) store = createJsonStore<TaskFile>(path.join(configDir(), 'tasks.json'), empty, { corrupt: 'refuse' }); // a run without its tasks would make them again
  return store;
}

const tasksOf = (file: TaskFile): Task[] => (Array.isArray(file?.tasks) ? file.tasks : []);

export async function listTasks(): Promise<Task[]> {
  return tasksOf(await getStore().read());
}

export async function addTask(input: Pick<Task, 'projectId' | 'goal' | 'checks' | 'provider' | 'model' | 'name' | 'runId' | 'role' | 'fromLead' | 'owns' | 'after'> & { id?: string }): Promise<Task> {
  const task: Task = { ...input, id: input.id ?? randomUUID(), state: 'todo', createdAt: Date.now() };
  await getStore().update((cur) => ({ v: 1, tasks: [...tasksOf(cur).filter((t) => t.id !== task.id), task] }));
  return task;
}

/** The task as saved, or null when it no longer exists. */
export async function updateTask(id: string, patch: Partial<Omit<Task, 'id'>>): Promise<Task | null> {
  const next = await getStore().update((cur) => ({
    v: 1,
    tasks: tasksOf(cur).map((t) => (t.id === id ? { ...t, ...patch } : t)),
  }));
  return next.tasks.find((t) => t.id === id) ?? null;
}

export async function removeTask(id: string): Promise<void> {
  await getStore().update((cur) => ({ v: 1, tasks: tasksOf(cur).filter((t) => t.id !== id) }));
}

/** True when `file` is one of these paths or inside one of them. */
export const isOwned = (file: string, owns: string[]): boolean =>
  owns.some((own) => file === own || file.startsWith(own + '/'));

/** The first path both lists would let an agent change. */
export const sharedPath = (a: string[], b: string[]): string | undefined =>
  a.find((p) => isOwned(p, b)) ?? b.find((p) => isOwned(p, a));

/** The ids this task still waits for. A deleted one counts: its work never arrived. */
export const unmet = (task: Pick<Task, 'after'>, tasks: Task[]): string[] =>
  (task.after ?? []).filter((id) => tasks.find((t) => t.id === id)?.state !== 'done');

/** True when one of `after` is `id`, or waits for it. */
export function waitsFor(after: string[], id: string, tasks: Task[]): boolean {
  const seen = new Set<string>();
  const todo = [...after];
  for (let next = todo.pop(); next; next = todo.pop()) {
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    todo.push(...(tasks.find((t) => t.id === next)?.after ?? []));
  }
  return false;
}

/** Throws a message for the user when a task can't wait for these. `id` is the task, if it exists yet. */
export function checkAfter(after: string[], projectId: string, tasks: Task[], id?: string): void {
  const missing = after.find((a) => !tasks.some((t) => t.id === a && t.projectId === projectId));
  if (missing) throw new Error(`There is no task ${missing} in this project to wait for`);
  if (id && waitsFor(after, id, tasks)) throw new Error('These tasks would wait for each other');
}

/** How an agent in a run says that it is finished or stuck (read by run-report.ts). */
export const REPORT_HOW =
  'When you are finished, or stuck, commit your work and write .seshmux/report.json in this worktree. git ignores it, so do not commit it:\n' +
  '{"status":"done","commit":"<the full hash from git rev-parse HEAD>","summary":"<what you did and how you verified it>","notTested":["<what you could not verify>"],"questions":[]}\n' +
  'If the intent is unclear, or the work needs something outside what you were given, do not guess: use "status":"blocked" and put what you need to know in questions. Write the file again each time you finish a turn of work, then stop.';

/** What the agent is told. */
export function taskPrompt(
  task: Pick<Task, 'goal' | 'checks' | 'branch' | 'owns' | 'base' | 'runId'>,
  contract = '',
  more = '',
): string {
  const plan = contract
    ? `\n\nYour task is one part of this plan, which the user approved:\n<plan>\n${contract}\n</plan>`
    : '';
  const from = task.base ? `, which started from ${task.base} and already has other agents' finished work` : '';
  const checks = task.checks.length
    ? `\n\nIt is finished only when all of these are true:\n${task.checks.map((c) => `- ${c.text}`).join('\n')}`
    : '';
  const report = task.checks.length
    ? 'how you verified each item above, and name any you could not verify.'
    : 'what you verified and what you did not.';
  const owns = task.owns?.length
    ? `\n\nYou may read anything, but change only these, because other agents own the rest:\n${task.owns.map((p) => `- ${p}`).join('\n')}`
    : task.runId
      ? '\n\nYou may read anything, but no file is yours to change, so change nothing. Put what you found in the summary of your report.'
      : '';
  // Never the goal first: an agent's program runs a prompt that starts with "!" or "/" as a command.
  if (task.runId) {
    return (
      `Your task:\n\n${task.goal}${checks}${owns}${plan}${more && `\n\n${more}`}\n\n` +
      `You are in your own git worktree on branch ${task.branch}${from}. Commit your work to this branch. Do not merge it or push it.\n\n` +
      REPORT_HOW
    );
  }
  return (
    `Your task:\n\n${task.goal}${checks}${owns}${plan}\n\n` +
    `You are in your own git worktree on branch ${task.branch}${from}. Commit your work to this branch. ` +
    `Do not merge it or push it. If the intent is unclear, or the work needs something outside what you were given, stop and ask instead of guessing. When you finish, say ${report}`
  );
}

export function _resetTasksForTest(): void {
  store = null;
}
