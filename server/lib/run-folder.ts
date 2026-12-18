// Which agent of an active run a folder belongs to. Whatever opens a session in its worktree
// must get the agent and model the user approved, and the run's limits.

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ProviderId } from './providers/types';
import { listRuns } from './runs';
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
