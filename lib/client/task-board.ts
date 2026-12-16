// Where each piece of work sits on a project's board. Pure: no store or react imports.

import type { Task } from './api';
import type { AgentCardData } from './status-rollup';

// 'done' has no column of its own; the board lists those tasks underneath.
export type BoardColumn = 'todo' | 'idle' | 'working' | 'waiting' | 'review' | 'done';

/** One card: a task, an agent, or a task with the agent working on it. */
export interface BoardItem {
  id: string; // stays the same when a task gains or loses its agent, so the card can slide
  projectId?: string;
  task?: Task;
  agent?: AgentCardData;
  column: BoardColumn;
}

function columnOf(task: Task | undefined, agent: AgentCardData | undefined): BoardColumn {
  if (!agent) {
    if (task?.state !== 'started') return 'todo';
    return task.ptyId ? 'working' : 'review'; // ptyId but no card: running, its tab not open here yet
  }
  if (task && !task.promptSent) return 'waiting'; // it needs you to send the goal
  if (agent.bucket === 'working' || agent.bucket === 'waiting') return agent.bucket;
  // Quiet is not finished: a task stays in review until the user says it is done.
  return task || agent.bucket === 'done' ? 'review' : 'idle';
}

/** Every task and every live agent, each exactly once. */
export function boardItems(agents: AgentCardData[], tasks: Task[]): BoardItem[] {
  const byPty = new Map(agents.map((a) => [a.ptyId, a]));
  const taken = new Set<string>();
  const items = tasks.map((task): BoardItem => {
    const { id, projectId } = task;
    if (task.state === 'done') return { id, projectId, task, column: 'done' }; // its agent, if any, is free again
    const agent = task.ptyId ? byPty.get(task.ptyId) : undefined;
    if (agent) taken.add(agent.tabId);
    return { id, projectId, task, agent, column: columnOf(task, agent) };
  });
  for (const agent of agents) {
    if (taken.has(agent.tabId)) continue;
    items.push({ id: agent.tabId, projectId: agent.projectId, agent, column: columnOf(undefined, agent) });
  }
  return items;
}
