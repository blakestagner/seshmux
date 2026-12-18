// Which folders an active run uses. Whatever opens a session in an agent's worktree must get the
// agent and model the user approved, and the run's limits. And none of them may be removed.

import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { configDir } from '../daemon-client';
import type { ProviderId } from './providers/types';
import { listRuns, type Run } from './runs';
import { listTasks, type Task } from './tasks';

/** The folder needs another agent than the one asked for. The message is for the user. */
export class WrongAgentError extends Error {}

// Links and /private on macOS give one folder several names.
const real = (dir: string) => realpath(dir).catch(() => path.resolve(dir));

function contains(parent: string, dir: string): boolean {
  const rel = path.relative(parent, dir);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The task of an active run whose worktree `dir` is, or is inside of. */
export async function runTaskAt(dir: string): Promise<Task | undefined> {
  const active = (await listRuns()).filter((r) => r.status !== 'stopped').map((r) => r.id);
  if (!active.length) return undefined;
  const at = await real(dir);
  for (const task of await listTasks()) {
    if (task.dir && task.runId && active.includes(task.runId) && contains(await real(task.dir), at)) return task;
  }
  return undefined;
}

/** The same, and throws when `provider` is not the agent the plan has there. */
export async function checkRunFolder(dir: string, provider: ProviderId): Promise<Task | undefined> {
  const task = await runTaskAt(dir);
  if (task && task.provider !== provider) {
    throw new WrongAgentError(
      `This folder belongs to ${task.name ?? 'an agent'} in a run, and the approved plan uses ${task.provider} there, not ${provider}.`,
    );
  }
  return task;
}

// The stores read a broken file as empty, which here would mean "no run uses it, so remove it".
async function readList<T>(name: 'runs' | 'tasks'): Promise<T[] | null> {
  const file = path.join(configDir(), `${name}.json`);
  try {
    const list = (JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown> | null)?.[name];
    if (Array.isArray(list) && list.every((x) => x && typeof x === 'object')) return list as T[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  throw new Error(`Nothing was changed: seshmux can't tell whether a run uses this worktree, because ${file} can't be read.`);
}

/**
 * Throws a message for the user while a run uses the worktree `dir`: an agent's, or the shared
 * branch's. Not once the run is ready, because finishing the shared branch is how the user takes
 * the result. Fails closed: when the saved state can't be read, it throws too.
 */
export async function refuseWhileRunUses(dir: string): Promise<void> {
  const runs = ((await readList<Run>('runs')) ?? []).filter((r) => r.status !== 'stopped' && r.status !== 'ready');
  if (!runs.length) return;
  const tasks = await readList<Task>('tasks');
  if (!tasks) throw new Error("Nothing was changed: a run is active, but seshmux can't find its saved tasks.");
  const used = [...runs.map((r) => r.dir), ...tasks.filter((t) => runs.some((r) => r.id === t.runId)).map((t) => t.dir)];
  const at = await real(dir);
  for (const other of used) {
    if (other && contains(at, await real(other))) {
      throw new Error('A run is still using this worktree. Finish it once the run is ready, or stop the run on the Agents board first.');
    }
  }
}
