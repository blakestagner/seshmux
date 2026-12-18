// What needs the user, across projects. Pure: no store or react imports.

import type { Plan } from './api';
import type { BoardItem } from './task-board';

export type NeedKind = 'plan' | 'commands' | 'question' | 'waiting' | 'blocked' | 'exhausted' | 'lead' | 'unverified' | 'ready';

/** `ptyId` set = its terminal is the place to act. A 'waiting' need with only a `taskId` is a
 *  goal that still has to be sent. */
export interface Need {
  id: string;
  projectId: string;
  kind: NeedKind;
  text: string;
  ptyId?: string;
  taskId?: string;
  runId?: string;
}

function needOf({ id, projectId = '', task, agent, column }: BoardItem): Need | null {
  const name = task ? `"${task.goal.split('\n')[0].slice(0, 80)}"` : column === 'lead' ? 'The lead agent' : `"${agent?.title}"`;
  // First: until it is answered, the agent can take neither a goal nor a fix.
  if (agent?.bucket === 'waiting') {
    return { id, projectId, kind: 'waiting', text: `${name} is waiting in its terminal`, ptyId: agent.ptyId, taskId: task?.id };
  }
  if (!task || task.state === 'done') return null;
  if (task.ptyId && !task.promptSent) {
    return { id, projectId, kind: 'waiting', text: `${name} has not been sent to its agent`, taskId: task.id };
  }
  if (task.reviewNote && !task.reviewing) {
    return { id, projectId, kind: 'blocked', text: `${name}: ${task.reviewNote}`, taskId: task.id };
  }
  return null;
}

/** At most one need per card, so each agent or task asks for one thing at a time. */
export function needsYou(items: BoardItem[], plans: Plan[]): Need[] {
  const unapproved = plans
    .filter((p) => !p.approved)
    .map(({ projectId }): Need => ({ id: `plan-${projectId}`, projectId, kind: 'plan', text: 'Read and approve the plan' }));
  return [...unapproved, ...items.map(needOf).filter((n) => n !== null)];
}

/** `projectId` '' = all projects. */
export function splitNeeds(needs: Need[], projectId: string): { here: Need[]; elsewhere: number } {
  const here = projectId ? needs.filter((n) => n.projectId === projectId) : needs;
  return { here, elsewhere: needs.length - here.length };
}
