// The files a run agent may change, saved where the hook of a provider with withFileScope reads them
// while the agent works (providers/scope-hook.ts). Rewritten with the run, so a grant counts at once.

import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { configDir } from '../daemon-client';
import { createJsonStore } from './json-store';
import { listRuns, type Run } from './runs';
import type { Task } from './tasks';

const scopeFile = (taskId: string) => path.join(configDir(), 'scopes', `${taskId}.json`);

/** What only its owner may change: the files of the harness and the foundation. */
export const frozenFor = (run: Run, key: string): string[] =>
  run.spec.agents.filter((a) => a.role !== 'builder' && a.key !== key).flatMap((a) => a.owns);

async function write(run: Run, key: string, task: Task): Promise<string> {
  const file = scopeFile(task.id);
  await mkdir(path.dirname(file), { recursive: true });
  const scope = { dir: task.dir!, owns: task.owns ?? [], frozen: frozenFor(run, key), granted: run.agents[key]?.granted ?? [] };
  await createJsonStore<typeof scope>(file, () => scope).write(scope);
  return file;
}

const keyOf = (run: Run, taskId: string) => Object.keys(run.taskIds ?? {}).find((k) => run.taskIds[k] === taskId);

/** The scope file of this agent's task, written now. Null when its run is gone. */
export async function writeScopeFor(task: Task): Promise<string | null> {
  const run = (await listRuns()).find((r) => r.id === task.runId);
  // One the lead added gets into the run once it has started, under its task id.
  const key = run && (keyOf(run, task.id) ?? task.id);
  return run && key ? write(run, key, task) : null;
}

/** After the run changed. A stopped run holds nobody back any more. */
export async function writeScopes(run: Run, tasks: Task[]): Promise<void> {
  for (const task of tasks) {
    const key = keyOf(run, task.id);
    if (!key || !task.dir) continue;
    if (run.status === 'stopped') await rm(scopeFile(task.id), { force: true });
    else await write(run, key, task);
  }
}
