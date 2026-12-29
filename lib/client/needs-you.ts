// What needs the user, across projects. Pure: no store or react imports.

import type { ClosedLead, Lead, Plan } from './api';
import { blockReasons, checkName, isManaged, stuckReviews, taskName, type Run } from './runs';
import type { BoardItem } from './task-board';

export type NeedKind = 'plan' | 'commands' | 'question' | 'waiting' | 'blocked' | 'exhausted' | 'lead' | 'unverified' | 'ready' | 'start';

/** `ptyId` set = its terminal is the place to act. A 'waiting' need with only a `taskId` is a
 *  goal that still has to be sent, and a 'start' is a task the lead suggests. */
export interface Need {
  id: string;
  projectId: string;
  kind: NeedKind;
  text: string;
  ptyId?: string;
  taskId?: string;
  runId?: string;
  questionId?: string;
  newLead?: boolean; // the old one can't be reopened
}

function needOf({ id, projectId = '', task, agent, column }: BoardItem): Need | null {
  const name = task ? `"${taskName(task)}"` : column === 'lead' ? 'The lead agent' : `"${agent?.title}"`;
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

/** A task the lead suggests waits for the user, unless its run starts it. */
function suggestionOf({ id, projectId = '', task }: BoardItem, runs: Run[]): Need | null {
  if (!task?.fromLead || task.state !== 'todo' || task.queued || isManaged(runs, task)) return null;
  return { id, projectId, kind: 'start', text: `The lead agent suggests: "${taskName(task)}"`, taskId: task.id };
}

/** 'gone' = there is none that can be opened again. */
export type LeadState = 'running' | 'closed' | 'unknown' | 'gone';

export function leadState(projectId: string, leads: Lead[], closed: ClosedLead[]): LeadState {
  if (leads.some((l) => l.projectId === projectId)) return 'running';
  const old = closed.find((l) => l.projectId === projectId);
  return !old || old.reopen === 'no' ? 'gone' : (old.reopen ?? 'closed');
}

function needsOfRun(run: Run, items: BoardItem[], leads: Lead[], closed: ClosedLead[]): Need[] {
  const { id: runId, projectId, status } = run;
  if (status === 'paused' || status === 'stopped') return [];
  const need = (kind: NeedKind, text: string, more: Partial<Need> = {}): Need => ({
    id: `${runId}-${more.questionId ?? kind}`, projectId, kind, text, runId, ...more,
  });
  const out: Need[] = [];
  if (status === 'approve-commands') {
    const n = run.commands.filter((c) => c.command).length;
    out.push(need('commands', `Approve ${n} check command${n === 1 ? '' : 's'}`));
  } else if (status === 'user') {
    for (const q of run.questions) {
      out.push(
        q.check
          ? need('unverified', `Nobody could confirm: ${checkName(run, q.check.id)}`, { questionId: q.id })
          : need('question', q.moved ? `Someone else changed ${run.branch}, the run's shared branch` : `Question: ${q.text.split('\n')[0]}`, {
              questionId: q.id,
            }),
      );
    }
  } else if (status === 'lead') {
    const lead = leads.find((l) => l.projectId === projectId);
    const state = leadState(projectId, leads, closed);
    if (state === 'unknown') {
      out.push(need('lead', "The run is waiting for its lead agent. seshmux can't tell whether that is still running."));
    } else if (state === 'closed') {
      out.push(need('lead', 'The run is waiting for its lead agent, which is closed'));
    } else if (!lead) {
      out.push(need('lead', "The run is waiting for its lead agent, which can't be reopened", { newLead: true }));
    } else if (run.leadSilent) {
      out.push(need('lead', 'The lead agent was asked twice and has not decided how the run goes on', { ptyId: lead.ptyId }));
    }
  } else if (status === 'blocked') {
    // Says so because the terminals of its agents may be working meanwhile.
    const tasks = items.flatMap((i) => i.task ?? []);
    const why = blockReasons(run, tasks);
    const or = stuckReviews(run, tasks).some((s) => !s.refused) ? ' or accept what the reviews found' : '';
    out.push(need('blocked', `The run is paused until you choose Try again${or}. ${why.join(' · ')}`));
  } else if (status === 'exhausted') {
    out.push(need('exhausted', run.note ?? 'Checks still fail, and the repair rounds are used up'));
  } else if (status === 'ready') {
    out.push(need('ready', 'The run is finished. Read the results.'));
  }
  return out;
}

// Most urgent first: an agent that stands still, then a run that does, then what nothing waits for.
const ORDER: NeedKind[] = ['waiting', 'question', 'unverified', 'commands', 'blocked', 'exhausted', 'lead', 'plan', 'ready', 'start'];

/** At most one need per card, so each agent or task asks for one thing at a time. */
export function needsYou(items: BoardItem[], plans: Plan[], runs: Run[] = [], leads: Lead[] = [], closed: ClosedLead[] = []): Need[] {
  const unapproved = plans
    .filter((p) => !p.approved)
    .map(({ projectId }): Need => ({ id: `plan-${projectId}`, projectId, kind: 'plan', text: 'Read and approve the plan' }));
  const ofRuns = runs.flatMap((run) => needsOfRun(run, items, leads, closed));
  const ofItems = items
    .map(needOf)
    .filter((n) => n !== null)
    // What went wrong with a task is its run's to say. A terminal that waits is not: only the user can answer there.
    .filter((n) => n.kind !== 'blocked' || !n.taskId || !isManaged(runs, { id: n.taskId }));
  const suggested = items.map((i) => suggestionOf(i, runs)).filter((n) => n !== null);
  return [...unapproved, ...ofRuns, ...ofItems, ...suggested].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** What a closed lead's card offers. */
export function closedLeadActions(projectId: string, needs: Need[], runs: Run[]): { reopen: boolean; forget: boolean } {
  return {
    // Needs you offers it already when a run waits for this lead.
    reopen: !needs.some((n) => n.kind === 'lead' && n.projectId === projectId && !n.ptyId),
    // A run may need it until its branch is finished. The server refuses it then too.
    forget: !runs.some((r) => r.projectId === projectId && r.status !== 'stopped'),
  };
}

/** `projectId` '' = all projects. */
export function splitNeeds(needs: Need[], projectId: string): { here: Need[]; elsewhere: number } {
  const here = projectId ? needs.filter((n) => n.projectId === projectId) : needs;
  return { here, elsewhere: needs.length - here.length };
}
