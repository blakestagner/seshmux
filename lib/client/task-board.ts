// Where each piece of work sits on a project's board. Pure: no store or react imports.

import type { ClosedLead, Lead, Task } from './api';
import type { Need } from './needs-you';
import type { Run } from './runs';
import type { AgentCardData } from './status-rollup';

// 'lead' and 'done' have no column of their own: the board shows the project's lead agent above
// the columns and finished tasks underneath.
export type BoardColumn = 'lead' | 'todo' | 'idle' | 'working' | 'waiting' | 'review' | 'done';

/** One card: a task, an agent, or a task with the agent working on it. */
export interface BoardItem {
  id: string; // stays the same when a task gains or loses its agent, so the card can slide
  projectId?: string;
  task?: Task;
  agent?: AgentCardData;
  closedLead?: ClosedLead; // then there is no task or agent
  column: BoardColumn;
}

/** An agent's tab title, the same when it starts and after a reload. */
export function agentLabel(
  project: string,
  agent: { ptyId: string; branch?: string | null },
  tasks: Task[],
  leads: Lead[],
): string {
  if (leads.some((l) => l.ptyId === agent.ptyId)) return `${project} · lead`;
  const own = agent.branch?.startsWith('agent/') ? agent.branch : null; // not the project's own branch
  const branch = tasks.find((t) => t.ptyId === agent.ptyId)?.branch ?? own;
  return branch ? `${project} · ${branch}` : project;
}

function columnOf(task: Task | undefined, agent: AgentCardData | undefined): BoardColumn {
  if (!agent) {
    if (task?.state !== 'started') return 'todo';
    return task.ptyId ? 'working' : 'review'; // ptyId but no card: running, the live list is not here yet
  }
  if (task && !task.promptSent) return 'waiting'; // it needs you to send the goal
  if (agent.bucket === 'working' || agent.bucket === 'waiting') return agent.bucket;
  // Quiet is not finished: a task stays in review until the user says it is done.
  return task || agent.bucket === 'done' ? 'review' : 'idle';
}

/** Every task, every live agent and every closed lead that can be reopened, each exactly once. */
export function boardItems(agents: AgentCardData[], tasks: Task[], leads: Lead[] = [], closed: ClosedLead[] = []): BoardItem[] {
  const byPty = new Map(agents.map((a) => [a.ptyId, a]));
  const taken = new Set<string>();
  const items = tasks.map((task): BoardItem => {
    const { id, projectId } = task;
    const agent = task.ptyId ? byPty.get(task.ptyId) : undefined;
    if (task.state === 'done') {
      // Its agent, if any, is free again. One that seshmux finished by merging has nothing left
      // to show while it is quiet, so it doesn't come back as a card of its own.
      if (agent && task.merged && (agent.bucket === 'idle' || agent.bucket === 'done')) taken.add(agent.ptyId);
      return { id, projectId, task, column: 'done' };
    }
    if (agent) taken.add(agent.ptyId);
    return { id, projectId, task, agent, column: columnOf(task, agent) };
  });
  for (const agent of agents) {
    if (taken.has(agent.ptyId)) continue;
    const lead = leads.find((l) => l.ptyId === agent.ptyId);
    items.push({
      id: agent.tabId ?? 'term-' + agent.ptyId, // the id its tab would get, so opening it moves nothing
      projectId: lead?.projectId ?? agent.projectId,
      agent,
      column: lead ? 'lead' : columnOf(undefined, agent),
    });
  }
  for (const closedLead of closed) {
    const { projectId, reopen } = closedLead;
    if (!reopen && !leads.some((l) => l.projectId === projectId)) items.push({ id: `lead-${projectId}`, projectId, closedLead, column: 'lead' });
  }
  return items;
}

/** The project to preselect out of `choices`: the one the board is filtered to, else the one whose
 *  agent or task was active last. '' = none, so the user has to choose: never just the first. */
export function suggestProject(filter: string, items: BoardItem[], choices: { id: string }[]): string {
  const can = (id: string | undefined) => choices.some((c) => c.id === id);
  if (filter) return can(filter) ? filter : '';
  let best = { id: '', at: 0 };
  for (const { projectId, agent, task } of items) {
    const at = Math.max(agent?.lastActivityTs ?? 0, agent?.startedAt ?? 0, task?.createdAt ?? 0, task?.review?.at ?? 0);
    if (projectId && can(projectId) && at > best.at) best = { id: projectId, at };
  }
  return best.id;
}

/** A colour slot per card. It comes from the id, so an agent keeps its colour across reloads,
 *  and moves to the next free slot when an earlier card has it. */
export function botColors(ids: string[], count: number): Map<string, number> {
  const colors = new Map<string, number>();
  const used = new Set<number>();
  for (const id of ids) {
    if (used.size === count) used.clear(); // more agents than colours
    let slot = [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % count;
    while (used.has(slot)) slot = (slot + 1) % count;
    used.add(slot);
    colors.set(id, slot);
  }
  return colors;
}

// The columns of the Board layout. `column` above says what an item is; this says where it shows.
export type KanbanColumn = 'queued' | 'working' | 'checks' | 'review' | 'needs' | 'merged';

/** Where an item shows, and how many things about it wait for the user. A task the lead only
 *  suggests stays queued. */
export function kanbanOf(
  item: BoardItem,
  needs: Need[],
  runs: Run[],
): { column: KanbanColumn; questions: number; merged?: true } {
  const { task, agent, column, projectId, closedLead } = item;
  const lead = column === 'lead';
  const run = runs.find((r) =>
    task ? Object.values(r.taskIds).includes(task.id) : lead && r.projectId === projectId,
  );
  const key = task && run ? Object.keys(run.taskIds).find((k) => run.taskIds[k] === task.id) : undefined;
  const state = key ? run!.agents[key] : undefined;
  const own = needs.filter(
    (n) =>
      n.kind !== 'start' &&
      ((task && n.taskId === task.id) ||
        (agent && n.ptyId === agent.ptyId) ||
        (lead && n.kind === 'lead' && n.projectId === projectId)),
  ).length;
  const asked =
    run?.status === 'user' ? run.questions.filter((q) => (task ? key && q.agent === key : lead && !q.agent)).length : 0;
  const questions = own + asked;
  const at = (c: KanbanColumn) => ({ column: c, questions });
  if (questions || column === 'waiting' || agent?.bucket === 'waiting') return at('needs');
  // The column also holds what was only marked done, so say which of the two it is.
  if (task?.merged || state?.phase === 'merged') return { ...at('merged'), merged: true };
  if (column === 'done') return at('merged');
  if (state?.stuck) return at('needs');
  if (closedLead) return at('queued');
  if (lead) return at(agent?.bucket === 'working' ? 'working' : 'queued'); // an idle one is not at work
  if (task?.queued) return at('queued');
  if (task?.reviewing === 'reviewing' || state?.phase === 'review') return at('review');
  // Its checks are running, or the lead has it.
  if (state?.phase === 'merging' || state?.phase === 'blocked') return at('checks');
  if (column === 'working' || task?.reviewing === 'fixing') return at('working');
  return at(column === 'review' ? 'review' : 'queued');
}

/** Finished work, the newest first. */
export function newestFirst(items: BoardItem[]): BoardItem[] {
  const at = ({ task }: BoardItem) => task?.review?.at ?? task?.createdAt ?? 0;
  return [...items].sort((a, b) => at(b) - at(a));
}

/** "3 tasks, 1 agent: 1 merged, 1 done, 2 working, 2 need you". `needs` is how many rows the
 *  project has in the Needs you list, which is more than its cards: a plan, each open question. */
export function boardSummary(cards: { item: BoardItem; column: KanbanColumn; merged?: true }[], needs: number): string {
  const count = (n: number, word: string) => (n ? `${n} ${word}${n === 1 ? '' : 's'}` : '');
  const tasks = cards.filter((c) => c.item.task).length;
  const of = [count(tasks, 'task'), count(cards.length - tasks, 'agent')].filter(Boolean).join(', ') || '0 tasks';
  const merged = cards.filter((c) => c.merged).length;
  const done = cards.filter((c) => c.column === 'merged' && !c.merged).length;
  const working = cards.filter((c) => c.column === 'working').length;
  return `${of}: ${merged} merged, ${done ? `${done} done, ` : ''}${working} working, ${needs} need${needs === 1 ? 's' : ''} you`;
}
