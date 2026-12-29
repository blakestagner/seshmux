// Starts the agent for a saved task, and the queue behind it: a task that waits for others is
// approved when the user presses Start, then starts by itself once they are all done.

import { startSession } from '../session-start';
import { ensureSeshmuxIgnored } from './git-stats';
import { logStoreError, StoreReadError } from './json-store';
import { forgetOthersIn } from './live-ledger';
import { getPlan } from './plans';
import { runBrief } from './run-prompts';
import { agentPtys, type ListLivePtys } from './task-agents';
import * as store from './tasks';
import * as workspaces from './workspaces';

export interface StarterDeps {
  resolveRepo: (projectId: string) => Promise<string | null>;
  listLivePtys: ListLivePtys;
  onChanged: () => void;
  whyNot?: () => string | null; // why this server may not start queued tasks (sole-server.ts)
  activeRun?: (projectId: string) => Promise<{ id: string; taskIds?: Record<string, string> } | null>;
  // Injectable for tests.
  workspaces?: Pick<typeof workspaces, 'create' | 'list'>;
  startSession?: typeof startSession;
}

export class StartError extends Error {
  constructor(
    readonly code: 404 | 409,
    message: string,
    readonly needsUser = false, // waiting will not solve it
  ) {
    super(message);
  }
}

export function createStarter(deps: StarterDeps) {
  const ws = deps.workspaces ?? workspaces;
  const doStart = deps.startSession ?? startSession;
  const starting = new Set<string>(); // a double click must not make two agents

  async function launch(id: string, byRun: boolean) {
    const tasks = await store.listTasks();
    const task = tasks.find((t) => t.id === id);
    if (!task) throw new StartError(404, 'task not found');
    if (task.dir && (await agentPtys(deps.listLivePtys)).has(task.dir)) {
      throw new StartError(409, 'An agent is already working on this task');
    }
    if (task.runId && !task.model) {
      throw new StartError(409, 'An agent in a run needs a model. Choose one for this task first.', true);
    }
    const run = await deps.activeRun?.(task.projectId);
    if (!byRun && task.state === 'todo' && run && Object.values(run.taskIds ?? {}).includes(id)) {
      throw new StartError(409, 'The run starts this agent itself when it is its turn');
    }
    if (!byRun && task.state === 'done' && run && task.runId === run.id) {
      throw new StartError(409, 'This agent is finished, and the run starts it again itself if it has to');
    }
    const plan = await getPlan(task.projectId);
    if (task.state === 'todo') {
      if (task.fromLead && plan && !plan.approved) {
        throw new StartError(409, 'Read and approve the plan for this project first');
      }
      if (store.unmet(task, tasks).length) {
        await store.updateTask(id, { queued: true, reviewNote: undefined });
        return { queued: true as const };
      }
    }
    const repo = await deps.resolveRepo(task.projectId);
    if (!repo) throw new StartError(404, 'project not found');

    const kept = task.dir ? (await ws.list(repo)).find((r) => r.dir === task.dir) : undefined;
    // Saved, so its prompts stay the same after the run ends.
    const standalone = task.standalone || (!task.runId && !!run) || undefined;
    const base = kept ? task.base : plan?.dir && !standalone ? plan.branch : undefined;
    const { dir, branch } = kept ?? (await ws.create(repo, { base, noHooks: !!task.runId }));
    // Saved before the spawn, so a failed launch can be retried in the same worktree.
    await store.updateTask(id, { dir, branch, base, standalone });
    if (task.runId) await ensureSeshmuxIgnored(dir); // its report must not end up in a commit
    const brief = task.runId ? await runBrief(task) : '';
    const result = await doStart({
      projectPath: dir,
      provider: task.provider,
      model: task.model,
      noSubagents: !!task.runId,
      mode: 'new',
      firstPrompt: store.taskPrompt({ ...task, branch, base }, plan?.approved && !standalone ? plan.contract : '', brief),
      // A new worktree can open on a "do you trust this folder?" question, which a
      // blindly typed prompt would answer.
      typeFirstPrompt: false,
    });
    await forgetOthersIn(dir, result.ptyId); // none of them runs: that was checked above
    await store.updateTask(id, {
      state: 'started',
      promptSent: result.promptSent === true,
      queued: undefined,
      ...(task.state === 'todo' ? { reviewNote: undefined } : {}),
    });
    return { ...result, branch };
  }

  /** `byRun` = the run engine decided that it is this agent's turn. */
  async function start(id: string, byRun = false) {
    if (starting.has(id)) throw new StartError(409, 'This task is already starting');
    starting.add(id);
    try {
      return await launch(id, byRun);
    } finally {
      starting.delete(id);
      deps.onChanged();
    }
  }

  /** Starts every queued task that no longer waits for anything. Never throws. */
  async function advance(): Promise<void> {
    if (deps.whyNot?.()) return;
    try {
      const tasks = await store.listTasks();
      for (const task of tasks) {
        if (!task.queued || task.state !== 'todo' || store.unmet(task, tasks).length) continue;
        await start(task.id).catch(async (e) => {
          if (e instanceof StoreReadError) throw e; // it stays queued
          if (e instanceof StartError && !e.needsUser) return; // starting already, or the plan needs approval again
          await store.updateTask(task.id, { queued: undefined, reviewNote: `Could not start: ${(e as Error).message}` });
          deps.onChanged();
        });
      }
    } catch (e) {
      logStoreError('[seshmux] could not start queued tasks:', e);
    }
  }

  return { start, advance, isStarting: (id: string): boolean => starting.has(id) };
}
