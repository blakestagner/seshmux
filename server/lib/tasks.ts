// Saved tasks: work you want done in a project, and which worktree an agent is doing it in.
// Typed API over json-store (atomic, serialized writes), same idiom as scratch-store.ts.
//
// The stored state is only what nothing else can tell us. Working / waiting / review come
// from the live agent, so they can't go stale here. An agent going quiet never makes a
// task done: only the user does that.

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from '../daemon-client';
import { createJsonStore, type JsonStore } from './json-store';
import type { ProviderId } from './providers/types';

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
  state: 'todo' | 'started' | 'done';
  createdAt: number;
  // The task's own worktree, set on first start and reused by later ones. It is also how the
  // task finds its agent: a ptyId changes on every restore, the folder never does.
  dir?: string;
  branch?: string;
  // false = the agent is open but has not been given the goal yet.
  promptSent?: boolean;
}

export const GOAL_MAX = 4000;
export const CHECK_MAX = 300;
export const CHECKS_MAX = 20;

type TaskFile = { v: 1; tasks: Task[] };
const empty = (): TaskFile => ({ v: 1, tasks: [] });

let store: JsonStore<TaskFile> | null = null;
function getStore(): JsonStore<TaskFile> {
  if (!store) store = createJsonStore<TaskFile>(path.join(configDir(), 'tasks.json'), empty);
  return store;
}

const tasksOf = (file: TaskFile): Task[] => (Array.isArray(file?.tasks) ? file.tasks : []);

export async function listTasks(): Promise<Task[]> {
  return tasksOf(await getStore().read());
}

export async function addTask(input: Pick<Task, 'projectId' | 'goal' | 'checks' | 'provider'>): Promise<Task> {
  const task: Task = { ...input, id: randomUUID(), state: 'todo', createdAt: Date.now() };
  await getStore().update((cur) => ({ v: 1, tasks: [...tasksOf(cur), task] }));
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

/** What the agent is told. */
export function taskPrompt(task: Pick<Task, 'goal' | 'checks' | 'branch'>): string {
  const checks = task.checks.length
    ? `\n\nIt is finished only when all of these are true:\n${task.checks.map((c) => `- ${c.text}`).join('\n')}`
    : '';
  const report = task.checks.length
    ? 'how you verified each item above, and name any you could not verify.'
    : 'what you verified and what you did not.';
  return (
    `${task.goal}${checks}\n\n` +
    `You are in your own git worktree on branch ${task.branch}. Commit your work to this branch. ` +
    `Do not merge it or push it. When you finish, say ${report}`
  );
}

export function _resetTasksForTest(): void {
  store = null;
}
