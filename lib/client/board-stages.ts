// The Stages layout of the Agents board: which column an agent sits in and what its dot says.
// Pure: no react imports.

import { runAgents, type AgentState, type Run, type Stage } from './runs';
import type { BoardItem } from './task-board';

export type BoardLayout = 'board' | 'stages';
export const LAYOUT_KEY = 'seshmux-agents-layout';
export const toLayout = (saved: string | null): BoardLayout => (saved === 'stages' ? 'stages' : 'board');

export type ChipStatus = 'needs' | 'checking' | 'working' | 'quiet';

export interface StageChip {
  item: BoardItem;
  stage?: Stage | 'plan'; // unset = not part of a run
  agentKey?: string; // its key in the run
  state?: AgentState;
}

/** Puts each item in a column of its project's run, or in none. The lead plans. A builder is
 *  integrating once it is merged; a harness or foundation agent stays where it was. */
export function stageChips(items: BoardItem[], run: Run | undefined): StageChip[] {
  const members = new Map(
    run ? runAgents(run, items.flatMap((i) => i.task ?? [])).flatMap((a) => (a.task ? [[a.task.id, a] as const] : [])) : [],
  );
  return items.map((item) => {
    if (run && item.column === 'lead') return { item, stage: 'plan' };
    const member = item.task && members.get(item.task.id);
    if (!member) return { item };
    const { role, key, state } = member;
    const stage = role !== 'builder' ? role : state?.phase === 'merged' ? 'integrate' : 'build';
    return { item, stage, agentKey: key, state };
  });
}

/** `needs` = something about it waits for the user. */
export function chipStatus({ item, state }: StageChip, needs: boolean): ChipStatus {
  const { task, agent, column } = item;
  if (needs || agent?.bucket === 'waiting' || state?.stuck || column === 'waiting') return 'needs';
  if (column === 'done' || state?.phase === 'merged' || task?.queued) return 'quiet';
  if (task?.reviewing || state?.phase === 'review' || state?.phase === 'merging') return 'checking';
  if (agent?.bucket === 'working' || column === 'working') return 'working';
  return column === 'review' ? 'checking' : 'quiet';
}
