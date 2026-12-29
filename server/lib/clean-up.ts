// Closes the agents whose work is merged and removes their worktrees. Only when nothing can be lost:
// an agent that is busy, has a side shell open or has uncommitted files is left as it is. The branch
// stays, and ignored files move to .seshmux/leftovers (workspaces.ts, mode 'keep').

import { existsSync } from 'node:fs';
import { dial } from '../daemon-client';
import { removeByPtyId } from './live-ledger';
import type { NIStatus } from './needs-input';
import { readScratchMap } from './scratch-store';
import type { ListLivePtys } from './task-agents';
import type { Task } from './tasks';
import * as workspaces from './workspaces';

export interface CleanUpDeps {
  listLivePtys: ListLivePtys;
  statusOf?: (ptyId: string) => NIStatus | undefined;
  close?: (ptyId: string) => Promise<void>;
  worktrees?: Pick<typeof workspaces, 'dirtyCount' | 'remove'>;
}

async function closeTerminal(ptyId: string): Promise<void> {
  const conn = await dial();
  try {
    await conn.kill(ptyId);
    // Its folder is removed next, so nothing may still work in it.
    for (const end = Date.now() + 10_000; (await conn.list()).ptys.some((p) => p.ptyId === ptyId && p.alive); ) {
      if (Date.now() > end) throw new Error('its terminal did not close');
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    conn.close();
  }
  await removeByPtyId(ptyId);
}

/** Ends every terminal in this folder. Windows can't remove a folder while one is open there. */
export async function closeTerminalsIn(dir: string): Promise<void> {
  const conn = await dial();
  const { ptys } = await conn.list().finally(() => conn.close());
  for (const p of ptys) if (p.alive && p.cwd === dir) await closeTerminal(p.ptyId);
}

/** Whether a task's agent is finished and still has its folder. */
export const canCleanUp = (t: Task): boolean => t.state === 'done' && !!t.merged && !!t.dir && existsSync(t.dir);

export async function cleanUp(tasks: Task[], deps: CleanUpDeps): Promise<{ removed: number; kept: { goal: string; why: string }[] }> {
  const wt = deps.worktrees ?? workspaces;
  const kept: { goal: string; why: string }[] = [];
  let removed = 0;
  for (const task of tasks.filter(canCleanUp)) {
    const dir = task.dir!;
    try {
      const at = (await deps.listLivePtys()).filter((p) => p.cwd === dir);
      const scratch = await readScratchMap();
      if (at.some((p) => scratch[p.ptyId])) throw new Error('it has a side shell open');
      if (at.some((p) => deps.statusOf?.(p.ptyId) !== 'idle')) throw new Error('its agent is not idle');
      if (await wt.dirtyCount(dir)) throw new Error('it has uncommitted files');
      for (const p of at) await (deps.close ?? closeTerminal)(p.ptyId);
      await wt.remove(dir, { mode: 'keep' });
      removed++;
    } catch (e) {
      kept.push({ goal: task.name ?? task.goal.split('\n')[0].slice(0, 80), why: (e as Error).message });
    }
  }
  return { removed, kept };
}
