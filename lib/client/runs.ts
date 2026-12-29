// A staged run of several agents, and what the board shows of it. Pure: no react imports.
// The types mirror server/lib/runs.ts.

import type { Lead, Plan, Task } from './api';
import type { PlanCheck, RunRole, RunSpec } from './run-plan';

export type Stage = 'harness' | 'foundation' | 'build' | 'integrate' | 'review' | 'ready';
export type RunStatus =
  | 'running' | 'approve-commands' | 'lead' | 'user' | 'paused' | 'blocked' | 'exhausted' | 'ready' | 'stopped';

export interface CheckResult {
  checkId: string;
  commit: string;
  ok: boolean;
  broken?: boolean; // its command could not start, or ran too long
  output: string;
  at: number;
  by: 'command' | 'reviewer' | 'user';
}
export interface Defect {
  id: string;
  check: string; // the id of a check, or the kind of reviewer that found it
  location: string;
  expected: string;
  actual: string;
  owner: string; // the key of an agent
  kind: 'data' | 'security' | 'other';
  failedCheck?: boolean;
  repeat?: boolean;
  accepted?: { by: 'lead' | 'user'; reason: string };
}
export interface RunQuestion {
  id: string;
  text: string;
  options: string[];
  recommendation: string;
  agent?: string;
  check?: { id: string; commit: string }; // the answer is this check's result
  moved?: string; // someone else changed the shared branch; this is its commit now
}
export interface Decision {
  from: Stage;
  question: string;
  answer: string;
  why?: string;
  by: 'lead' | 'user' | 'policy';
  at: number;
  commit?: string; // it says something about this commit only, such as that a check passed
  followed?: true; // the server saw to it that someone acts on this answer
}
export interface AgentState {
  phase: 'todo' | 'working' | 'review' | 'merging' | 'blocked' | 'merged';
  report?: { status: 'done' | 'blocked'; commit: string; summary: string; notTested: string[]; questions: string[] };
  attempts: number; // reviews that found something
  stuck?: string; // why it needs the user
}
export interface Run {
  id: string;
  projectId: string;
  spec: RunSpec;
  branch: string;
  stage: Stage;
  status: RunStatus;
  note?: string;
  round: number; // repair rounds used for checks
  reviewRounds: number;
  taskIds: Record<string, string>; // agent key -> task id. An agent added later has its task id as key.
  agents: Record<string, AgentState>;
  leadSilent?: boolean; // the lead was asked twice and did not decide
  commandsOffered?: string; // fingerprint of the commands waiting for approval
  commands: PlanCheck[];
  results: CheckResult[];
  accepted: { checkId: string; commit: string; reason: string }[];
  defects: Defect[];
  questions: RunQuestion[];
  decisions?: Decision[];
  notChecked?: string[]; // the project's own scripts that no check runs. Missing = not known.
  unsigned?: number; // merges without a signature, where the project signs its commits. Only at Ready
  startedAt: number;
}

const STAGES: Stage[] = ['harness', 'foundation', 'build', 'integrate', 'review', 'ready'];
const LABEL: Record<Stage, string> = {
  harness: 'Harness', foundation: 'Foundation', build: 'Build', integrate: 'Integrate', review: 'Review', ready: 'Ready',
};

/** Runs still going on: not stopped, and their shared branch is not finished yet. */
export function currentRuns(runs: Run[], plans: Plan[]): Run[] {
  return runs.filter(
    (r) => r.status !== 'stopped' && plans.some((p) => p.projectId === r.projectId && p.dir && p.branch === r.branch),
  );
}

/** The run starts, reviews and merges this task by itself. */
export function isManaged(runs: Run[], task: Pick<Task, 'id'>): boolean {
  return runs.some((r) => Object.values(r.taskIds).includes(task.id));
}

/** Part of a run, also when it is only the lead's suggestion for one. Its task can't be changed then. */
export const inRun = (runs: Run[], task: Pick<Task, 'runId'>): boolean => runs.some((r) => r.id === task.runId);

/** Why the worktree `dir` can't be finished now: a run that is not ready still works in it. */
export function heldByRun(dir: string, board: { runs: Run[]; plans: Plan[]; tasks: Task[] }): string | undefined {
  const run = currentRuns(board.runs, board.plans).find(
    (r) =>
      r.status !== 'ready' &&
      (board.plans.some((p) => p.projectId === r.projectId && p.dir === dir) ||
        board.tasks.some((t) => t.dir === dir && isManaged([r], t))),
  );
  return run && 'A run is still using this worktree. Finish it once the run is ready, or stop the run on the Agents board first.';
}

/** What to ask before the terminal `ptyId` is closed. undefined = no run needs it, just close it. */
export function closeWarning(
  ptyId: string,
  board: { runs: Run[]; plans: Plan[]; tasks: Task[]; leads: Lead[] },
): { title: string; text: string } | undefined {
  const runs = currentRuns(board.runs, board.plans).filter((r) => r.status !== 'ready');
  const lead = board.leads.find((l) => l.ptyId === ptyId);
  if (lead && runs.some((r) => r.projectId === lead.projectId)) {
    return {
      title: 'Close the lead agent?',
      text: 'It leads a run that is still going on. Without it, the run stops at its next decision until you reopen the lead on the Agents board. Its conversation is kept.',
    };
  }
  const task = board.tasks.find((t) => t.ptyId === ptyId);
  const run = task && runs.find((r) => isManaged([r], task));
  if (!run) return undefined;
  const key = Object.keys(run.taskIds).find((k) => run.taskIds[k] === task.id)!;
  if (run.agents[key]?.phase === 'merged') return undefined;
  return {
    title: 'Close an agent of a run?',
    text: `"${taskName(task)}" is part of a run, and its work is not merged yet. If you close it, its part stops until you choose Try again on the Agents board. Its commits are kept.`,
  };
}

export interface RunAgent {
  key: string;
  name: string;
  role: RunRole;
  task?: Task;
  state?: AgentState;
}

export const taskName = (task: Pick<Task, 'name' | 'goal'>): string => task.name ?? task.goal.split('\n')[0].slice(0, 80);

/** Why the run needs "Try again", one reason per entry. Its note is from when it first stopped, so
 *  agents that got stuck later are not in it. */
export function blockReasons(run: Run, tasks: Task[]): string[] {
  const stuck = runAgents(run, tasks).filter((a) => a.state?.stuck);
  // The server names an agent that was added later by its key.
  const fromAgents = stuck.some((a) => run.note?.startsWith(`${a.name}: `) || run.note?.startsWith(`${a.key}: `));
  const reasons = stuck.map((a) => `${a.name}: ${a.state!.stuck}`);
  if (run.note && !fromAgents) reasons.unshift(run.note);
  return reasons.length ? reasons : ['The run stopped and needs you'];
}

export interface StuckReview {
  agent: RunAgent & { task: Task };
  review: NonNullable<Task['review']>;
  refused?: string; // why its findings can't be accepted as they are
}

/** The agents of a run that are out of reviews, with what the last one found. The server decides
 *  which those are and what may be accepted. */
export function stuckReviews(run: Run, tasks: Task[]): StuckReview[] {
  return runAgents(run, tasks).flatMap((agent) => {
    const { task } = agent;
    if (!task?.review || !task.acceptReview) return [];
    const { ok, why } = task.acceptReview;
    return [{ agent: { ...agent, task }, review: task.review, refused: ok ? undefined : (why ?? "This can't be accepted as it is.") }];
  });
}

/** What the reviews of the agents' own work left open: accepted by the user, or minor. */
export function reviewLeftovers(run: Run, tasks: Task[]) {
  const of = runAgents(run, tasks);
  return {
    accepted: of.flatMap((a) => (a.task?.review?.accepted ?? []).map(({ text, reason }) => ({ name: a.name, text, reason }))),
    minor: of.flatMap(({ name, task }) =>
      (task?.review?.minor ?? []).map((text) => ({ name, text, commit: task!.review!.commit, at: task!.review!.at })),
    ),
  };
}

/** The plan's agents, then those added later. */
export function runAgents(run: Run, tasks: Task[]): RunAgent[] {
  const keys = [...new Set([...run.spec.agents.map((a) => a.key), ...Object.keys(run.taskIds)])];
  return keys.map((key) => {
    const planned = run.spec.agents.find((a) => a.key === key);
    const task = tasks.find((t) => t.id === run.taskIds[key]);
    return {
      key,
      name: planned?.name ?? (task ? taskName(task) : key),
      role: planned?.role ?? 'builder',
      task,
      state: run.agents[key],
    };
  });
}

export interface StageView {
  stage: Stage;
  label: string;
  state: 'done' | 'now' | 'later';
  detail?: string;
}

const repairs = (n: number) => (n ? `(${n} repair${n === 1 ? '' : 's'})` : undefined);

/** The stages this plan uses, in order. */
export function stagesOf(run: Run): StageView[] {
  const agents = runAgents(run, []);
  const now = STAGES.indexOf(run.stage);
  const builders = agents.filter((a) => a.role === 'builder');
  const ofRole = (role: RunRole) => agents.find((a) => a.role === role);
  return STAGES.filter((stage) => {
    if (stage === 'harness' || stage === 'foundation') return !!ofRole(stage);
    return stage === 'review' ? run.spec.reviewers.length > 0 : stage !== 'ready';
  }).map((stage) => {
    const at = STAGES.indexOf(stage);
    const state = at < now ? 'done' : at === now ? 'now' : 'later';
    let detail: string | undefined;
    if (stage === 'harness' || stage === 'foundation') detail = repairs(ofRole(stage)?.state?.attempts ?? 0);
    else if (stage === 'integrate') detail = repairs(run.round);
    else if (stage === 'review') detail = repairs(run.reviewRounds);
    else if (state === 'now') {
      const count = (is: (a: AgentState) => boolean) => builders.filter((a) => a.state && is(a.state)).length;
      const rest = [
        [count((a) => !a.stuck && a.phase === 'review'), 'in review'],
        [count((a) => !a.stuck && a.phase === 'merging'), 'being merged'],
        [count((a) => !!a.stuck || a.phase === 'blocked'), 'blocked'],
      ] as const;
      detail = [`${count((a) => a.phase === 'merged')}/${builders.length}`, ...rest.filter(([n]) => n).map(([n, what]) => `${n} ${what}`)].join(', ');
    }
    return { stage, label: LABEL[stage], state, detail };
  });
}

/** The columns of the Stages layout: where the lead plans, the stages this plan uses, and the end. */
export function stageColumns(run: Run): { stage: Stage | 'plan'; label: string }[] {
  return [
    { stage: 'plan', label: 'Plan' },
    ...stagesOf(run).map(({ stage, label }) => ({ stage, label })),
    { stage: 'ready', label: LABEL.ready },
  ];
}

export interface CheckRow {
  check: PlanCheck;
  state: 'passed' | 'failed' | 'accepted' | 'not run';
  result?: CheckResult;
  reason?: string; // why the user accepted its failure
}

/** Each check with its newest result on the combined work. */
export function checkRows(run: Run): CheckRow[] {
  const checks = run.commands.length ? run.commands : run.spec.checks;
  // Before that stage, a result is only the trial on the starting code, where failing can be right.
  const combined = STAGES.indexOf(run.stage) >= STAGES.indexOf('integrate');
  return checks.map((check) => {
    const result = combined
      ? run.results.filter((r) => r.checkId === check.id).reduce<CheckResult | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined)
      : undefined;
    if (!result) return { check, state: 'not run' };
    if (result.ok) return { check, state: 'passed', result };
    const accepted = run.accepted.find((a) => a.checkId === check.id && a.commit === result.commit);
    return accepted ? { check, state: 'accepted', result, reason: accepted.reason } : { check, state: 'failed', result };
  });
}

export interface OpenFailure {
  target: { checkId: string } | { defectId: string };
  row?: CheckRow; // set for a failed check
  defects: Defect[];
}

/** What the user can accept once the repair rounds are used up. The engine counts the same way. */
export function openFailures(run: Run): OpenFailure[] {
  const open = run.defects.filter((d) => !d.accepted);
  // There a "failure" is a command that did not do what it should on the starting code.
  const harness = run.stage === 'harness';
  return [
    ...checkRows(run)
      .filter((row) => row.state === 'failed')
      .map((row) => ({
        target: { checkId: row.check.id },
        row,
        defects: open.filter((d) => d.failedCheck && d.check === row.check.id),
      })),
    ...open.filter((d) => harness || !d.failedCheck).map((d) => ({ target: { defectId: d.id }, defects: [d] })),
  ];
}

export function checkName(run: Run, id: string): string {
  return [...run.commands, ...run.spec.checks].find((c) => c.id === id)?.name ?? id;
}

export function notTested(run: Run, tasks: Task[]): { name: string; text: string }[] {
  return runAgents(run, tasks).flatMap((a) => (a.state?.report?.notTested ?? []).map((text) => ({ name: a.name, text })));
}

/** The user's answers to questions, newest first. `unsure` = given after the checks, in a run from
 *  before the server followed them up, so nobody may have acted on them. What the results show anyway
 *  is left out: accepted findings, confirmed checks, and commands sent back. */
export function userAnswers(run: Run): { unsure: Decision[]; others: Decision[] } {
  const all = (run.decisions ?? [])
    .filter((d) => d.by === 'user' && !d.commit && d.question !== 'Approve the check commands?' && !/^Accepted(:| in the review of )/.test(d.question))
    .sort((a, b) => b.at - a.at);
  const unsure = (d: Decision) => !d.followed && STAGES.indexOf(d.from) >= STAGES.indexOf('integrate');
  return { unsure: all.filter(unsure), others: all.filter((d) => !unsure(d)) };
}

/** The engine goes by the option itself here, so words alone are no answer. */
export const mustChoose = (q: RunQuestion): boolean => !!(q.check || q.moved);

/** The engine reads the first line as the chosen option. */
export function answerText(option: string, note: string): string {
  return [option, note.trim()].filter(Boolean).join('\n');
}
