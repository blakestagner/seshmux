// Runs: a plan being carried out in stages. Saved after every step, so that a restart goes on
// from the last one. Only run-engine.ts writes here; everyone else reads.

import path from 'node:path';
import { configDir } from '../daemon-client';
import { createJsonStore, type JsonStore } from './json-store';
import type { CheckResult } from './run-checks';
import type { AgentReport } from './run-report';
import type { PlanCheck, ReviewerKind, RunSpec } from './run-spec';

export const STAGES = ['harness', 'foundation', 'build', 'integrate', 'review', 'ready'] as const;
export type Stage = (typeof STAGES)[number];

export type RunStatus =
  | 'running'
  | 'approve-commands' // the user approves the check commands
  | 'lead' // the lead decides
  | 'user' // the user answers `questions`
  | 'paused'
  | 'blocked' // something went wrong: `note` says what, resume tries again
  | 'exhausted' // out of repair rounds: one more round, accept the failure, or stop
  | 'ready'
  | 'stopped';

export interface Defect {
  id: string;
  check: string; // the id of a check, or the kind of reviewer that found it
  location: string;
  expected: string;
  actual: string;
  owner: string; // the key of an agent in the run
  kind: 'data' | 'security' | 'other';
  noPolicy?: true; // it came back after a finding of the security reviewer: the policy does not settle it
  userOnly?: true; // it came back after a security finding, under whatever label: the policy leaves it to the user
  failedCheck?: boolean;
  repeat?: boolean; // it came back after a repair
  wanted?: string; // the answer of the user that it follows from. Then only the user can leave it.
  byPolicy?: true; // `wanted` was taken by the plan's policy, not said by the user
  accepted?: { by: 'lead' | 'user'; reason: string };
}

export interface Decision {
  from: string;
  question: string;
  answer: string;
  why: string;
  by: 'lead' | 'user' | 'policy';
  at: number;
  commit?: string; // it says something about this commit only
  settled?: true; // the commands the user sent back were corrected and approved
  followed?: true; // the engine saw to it that someone acts on this answer. Older runs could lose one.
}

export const SEND_BACK = 'Approve the check commands?';
export const isSendBack = (d: Decision): boolean => d.by === 'user' && d.question === SEND_BACK && d.answer === 'No';

export interface RunQuestion {
  id: string;
  text: string;
  options: string[];
  recommendation: string;
  agent?: string; // the answer goes to this agent
  check?: { id: string; commit: string }; // the answer is this check's result
  moved?: string; // someone else moved the shared branch to here, or changed files in its folder (run-head.ts)
  finding?: string; // the open finding it is about: one option accepts it, the others have it repaired
  lost?: true; // about earlier answers that nobody acted on
  choices?: FileChoice[]; // those of `options` that are about files of other agents (run-files.ts)
}

/** With an owner: the owner does the work. Without: the user lets `agent` change exactly these files. */
export interface FileChoice {
  option: string;
  agent: string;
  files: string[];
  owner?: string;
}

/** What the lead decides between two stages, or about agents that are blocked. */
export interface StageDecision {
  sendTo?: string; // the finished agent that gets `instructions`, because it owns the files
  proceed: boolean;
  answers: { question: string; answer: string; why: string }[];
  accept: { defectId: string; reason: string }[];
  forUser: { question: string; options: string[]; recommendation: string; finding?: string }[]; // `finding`: the id of the open one it is about
  instructions: string;
  fix?: { agent: string; location: string; problem: string; expected: string; answer?: number }[]; // becomes open findings of these agents. `answer`: the number in `answered`
  noWork?: string; // why what the user answered needs no change
  lessons?: string;
}

/** Where one agent's work is. Its task has the rest. */
export interface AgentState {
  phase: 'todo' | 'working' | 'review' | 'merging' | 'blocked' | 'merged';
  report?: AgentReport; // the last one that counted
  handled?: string; // its fingerprint, so that it is not taken for the answer to a later message
  message?: string; // to be typed once it is idle
  base?: string; // the shared branch when it got this work
  attempts: number; // reviews that found something, since the user last stepped in
  reminded?: boolean;
  retried?: boolean; // it was blocked and got the lead's answer
  stuck?: string; // why it needs the user
  relaunch?: boolean;
  reopened?: boolean; // for its message, by the run itself. Once, or one that closes at once goes on for ever
  granted?: string[]; // files of others the user lets it change
  waitsFor?: { agent: string; told: string }; // the owner of the files it needed, and what that was told
}

export interface Run {
  id: string;
  projectId: string;
  spec: RunSpec;
  planKey: string; // the exact plan this follows
  branch: string; // the shared branch, its worktree, and where it started
  dir: string;
  startCommit: string;
  head: string; // where the shared branch must be: anything else is not the engine's doing
  heads: string[]; // every head of which all content was reviewed
  leftovers?: Record<string, string>; // files the checks themselves left in the folder, uncommitted -> their content
  kept?: string; // the newest head the user kept; after it come only merges by the engine
  stage: Stage;
  status: RunStatus;
  held?: RunStatus; // what it was when it was paused
  note?: string;
  round: number; // repair rounds used for checks
  reviewRounds: number; // and for the reviewers' findings
  extraRounds: number; // given by the user, or taken by the policy
  autoUsed?: number; // of the policy's autoRounds, for the whole run
  taskIds: Record<string, string>; // agent key -> task. An agent added later has its task id as key.
  tasksMade: boolean;
  agents: Record<string, AgentState>;
  commandsApproved?: string;
  commandsOffered?: string; // what waits for approval: the commands and the harness's files, as they are now
  commands: PlanCheck[]; // every check, with the command that runs it when there is one
  baseline?: boolean; // the commands did what the harness said on the starting code
  results: CheckResult[];
  accepted: { checkId: string; commit: string; reason: string }[]; // failures the user accepted
  defects: Defect[];
  seen: string[]; // owner|check|location of every defect so far
  reviewedBy: Partial<Record<ReviewerKind, string>>; // the commit each stage reviewer read
  reviewed?: string; // the commit all findings so far are about
  decisions: Decision[];
  questions: RunQuestion[];
  asking: string[]; // the blocked agents the lead is asked about; empty = the whole stage
  decided?: 'proceed' | 'back';
  answered?: { question: string; answer: string; at?: number }[]; // by the user, after a stage: the lead must still say what follows from it
  carried?: { answer: string; commit: string }[]; // answers of the user that were repaired, and rechecked on this commit
  refused?: { head: string; why: string }; // the lead said no with nothing open, or without acting on the user's answer. It is asked once more
  fixFrom?: string; // before the review stage: the commit the open findings are about
  leadTold?: { token: string; times: number; compactedFrom?: number }; // the size it was told to make smaller
  leadSilent?: true; // it was asked twice and went quiet without deciding
  instructions: string; // from the lead, for the current stage
  // For lessons.md (run-lessons.ts). `failed`: check|commit. `lead`: the lessons the lead gave.
  record?: { repeated: string[]; failed: string[]; stuck: string[]; files: string[]; lead: string[] };
  sentBack?: number; // how often the lead sent this stage back
  sendTo?: string; // the agent that gets them, when the lead decided `back`
  startedAt: number;
}

type RunFile = { v: 1; runs: Run[] };
const empty = (): RunFile => ({ v: 1, runs: [] });

let store: JsonStore<RunFile> | null = null;
function getStore(): JsonStore<RunFile> {
  if (!store) store = createJsonStore<RunFile>(path.join(configDir(), 'runs.json'), empty);
  return store;
}

const runsOf = (file: RunFile): Run[] => (Array.isArray(file?.runs) ? file.runs : []);

export async function listRuns(): Promise<Run[]> {
  return runsOf(await getStore().read());
}

/** A project has one run: a new one replaces the one that ended. */
export async function saveRun(run: Run): Promise<void> {
  await getStore().update((cur) => ({
    v: 1,
    runs: [...runsOf(cur).filter((r) => r.id !== run.id && r.projectId !== run.projectId), run],
  }));
}

/** The project's run, until it is stopped or the user finished its branch. */
export async function activeRun(projectId: string): Promise<Run | null> {
  return (await listRuns()).find((r) => r.projectId === projectId && r.status !== 'stopped') ?? null;
}

export function _resetRunsForTest(): void {
  store = null;
}
