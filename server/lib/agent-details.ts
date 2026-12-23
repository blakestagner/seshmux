// What the Agents board shows about one agent beyond its task: counts from its transcript, its
// review history, its place in a run and its last report. Read only; nothing here writes.

import { agentWork, changedCount, type AgentWork } from './agent-work';
import { readEntries } from './live-ledger';
import { getProviders, type ProviderId, type SessionStats } from './providers/types';
import { readHead } from './review';
import { readReport } from './run-report';
import type { Run } from './runs';
import type { Task } from './tasks';
import { defaultResolveSessionForCwd } from '../routes/term';

// Declared again here: the server never imports from lib/client. Same shapes as lib/client/api.ts.
export type AgentReview = { attempt: number; at?: number; verdict: 'pass' | 'defects'; problems: string[] };
export type AgentDetails = {
  stats: SessionStats | null;
  reviews: AgentReview[];
  sentBack: number;
  run?: { role: string; phase: string; attempts: number; stuck?: string; waitsFor?: string };
  report?: {
    status: string;
    commit?: string;
    summary?: string;
    questions?: string[];
    notTested?: string[];
    commands?: { checkId: string; command: string; expect: 'pass' | 'fail' }[];
  };
  work?: AgentWork; // what its branch changed; unset for a task that never had one
};
export type AgentNumbers = Record<string, { toolCalls: number; sentBack: number; files?: number }>;

export interface DetailDeps {
  /** The session of a task's agent: where its transcript is. null = none is known. */
  resolveSession: (task: Task) => Promise<{ projectId: string; sessionId: string } | null>;
  statsOf: (provider: ProviderId, projectId: string, sessionId: string) => Promise<SessionStats | null>;
  readHead: typeof readHead;
}

const PROBLEM_MAX = 300;
const PROBLEMS_MAX = 30;
const cut = (list: string[]) => list.slice(0, PROBLEMS_MAX).map((p) => p.slice(0, PROBLEM_MAX));

/**
 * The reviews of a task, oldest first. `review.earlier` rounds carry no verdict: a round is only
 * kept when it found something (or the agent answered it), and a later review followed it, so
 * each one is a review that sent the agent back ('defects'). The current review ends the list.
 * sentBack = the reviews with verdict 'defects', so an open current review with defects counts:
 * its defects went back to the agent too.
 */
export function reviewsOf(task: Task): { reviews: AgentReview[]; sentBack: number } {
  const r = task.review;
  if (!r) return { reviews: [], sentBack: 0 };
  const earlier = r.earlier ?? [];
  // review.attempt counts since the user last stepped in, so it can be lower than the rounds kept.
  const last = Math.max(r.attempt, earlier.length + 1);
  const reviews: AgentReview[] = earlier.map((round, i) => ({
    attempt: last - (earlier.length - i),
    verdict: 'defects',
    problems: cut(round.problems),
  }));
  reviews.push({ attempt: last, at: r.at, verdict: r.verdict, problems: cut([...r.defects, ...(r.minor ?? [])]) });
  return { reviews, sentBack: reviews.filter((x) => x.verdict === 'defects').length };
}

/** Its place in `run`, by agent name rather than key. */
export function runPart(task: Task, run: Run | undefined): AgentDetails['run'] {
  if (!run) return undefined;
  const key = Object.keys(run.taskIds ?? {}).find((k) => run.taskIds[k] === task.id);
  const state = key ? run.agents?.[key] : undefined;
  if (!key || !state) return undefined;
  const nameOf = (k: string) => run.spec.agents.find((a) => a.key === k)?.name ?? k;
  return {
    role: task.role ?? run.spec.agents.find((a) => a.key === key)?.role ?? 'builder',
    phase: state.phase,
    attempts: state.attempts,
    stuck: state.stuck,
    waitsFor: state.waitsFor ? nameOf(state.waitsFor.agent) : undefined,
  };
}

export const defaultDetailDeps: DetailDeps = {
  readHead,
  async resolveSession(task) {
    if (!task.dir) return null;
    // The ledger knows the exact session of the agent that ran in this folder; the newest wins.
    const mine = (await readEntries().catch(() => []))
      .filter((e) => e.cwd === task.dir && e.sessionId && e.provider === task.provider)
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    const found = await defaultResolveSessionForCwd(task.dir);
    const sessionId = mine?.sessionId ?? found.sessionId;
    return found.projectId && sessionId ? { projectId: found.projectId, sessionId } : null;
  },
  async statsOf(provider, projectId, sessionId) {
    const p = (await getProviders()).find((x) => x.id === provider);
    return (await p?.sessionStats?.(projectId, sessionId)) ?? null;
  },
};

async function statsFor(task: Task, deps: DetailDeps): Promise<SessionStats | null> {
  const where = await deps.resolveSession(task);
  return where ? deps.statsOf(task.provider, where.projectId, where.sessionId).catch(() => null) : null;
}

/** `repo` = the project folder, for what its branch changed. */
export async function agentDetails(task: Task, run: Run | undefined, deps: DetailDeps, repo?: string | null): Promise<AgentDetails> {
  const out: AgentDetails = { stats: await statsFor(task, deps).catch(() => null), ...reviewsOf(task) };
  const part = runPart(task, run);
  if (part) out.run = part;
  if (task.dir) {
    // readReport only accepts a report about the commit the worktree is on now.
    const head = await deps.readHead(task.dir).catch(() => null);
    const { report } = head ? await readReport(task.dir, head.commit).catch(() => ({ report: undefined })) : { report: undefined };
    if (report) {
      out.report = {
        status: report.status,
        commit: report.commit,
        summary: report.summary || undefined,
        questions: report.questions.length ? report.questions : undefined,
        notTested: report.notTested.length ? report.notTested : undefined,
        commands: report.commands?.length ? report.commands : undefined,
      };
    }
  }
  if (repo && task.branch) {
    const work = await agentWork(repo, task).catch(() => undefined);
    if (work) out.work = work;
  }
  return out;
}

/** For every task with a transcript. One broken task is left out, never an error. */
export async function agentNumbers(tasks: Task[], deps: DetailDeps, limit = 4): Promise<AgentNumbers> {
  const out: AgentNumbers = {};
  const todo = tasks.filter((t) => t.dir);
  let next = 0;
  const worker = async () => {
    for (let t = todo[next++]; t; t = todo[next++]) {
      try {
        const stats = await statsFor(t, deps);
        if (!stats) continue;
        // Asked in its own folder: a worktree that is gone simply has no count.
        const files = await changedCount(t.dir!, t).catch(() => undefined);
        out[t.id] = { toolCalls: stats.toolCalls, sentBack: reviewsOf(t).sentBack, ...(files === undefined ? {} : { files }) };
      } catch {
        /* this task has no numbers */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, todo.length) }, worker));
  return out;
}
