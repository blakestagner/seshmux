// A staged run of several agents. Mirrors server/lib/runs.ts.

import type { PlanCheck, RunSpec } from './run-plan';

export type Stage = 'harness' | 'foundation' | 'build' | 'integrate' | 'review' | 'ready';
export type RunStatus =
  | 'running' | 'approve-commands' | 'lead' | 'user' | 'paused' | 'blocked' | 'exhausted' | 'ready' | 'stopped';

export interface CheckResult {
  checkId: string;
  commit: string;
  ok: boolean;
  output: string;
  at: number;
  by: 'command' | 'reviewer' | 'user';
}
export interface Defect {
  id: string;
  check: string;
  location: string;
  expected: string;
  actual: string;
  owner: string;
  kind: 'data' | 'security' | 'other';
  failedCheck?: boolean;
  repeat?: boolean;
  accepted?: { by: 'lead' | 'user'; reason: string };
}
export interface Question {
  id: string;
  text: string;
  options: string[];
  recommendation: string;
}
export interface Run {
  id: string;
  projectId: string;
  spec: RunSpec;
  stage: Stage;
  status: RunStatus;
  note?: string;
  round: number;
  taskIds: Record<string, string>; // agent key -> task id
  commands: PlanCheck[];
  results: CheckResult[];
  defects: Defect[];
  questions: Question[];
  startedAt: number;
}
