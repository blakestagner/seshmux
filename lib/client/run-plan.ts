// The structured part of a plan, as the plan dialog shows and edits it. Pure: no react imports.
// Mirrors server/lib/run-spec.ts, which validates it.

import type { ProviderId } from './types';

export type RunRole = 'harness' | 'foundation' | 'builder';
export type ModelRole = RunRole | 'reviewer';
export type ReviewerKind = 'security' | 'correctness' | 'performance';

export interface RunModel {
  provider: ProviderId;
  model: string;
}
export interface PlanCheck {
  id: string;
  name: string;
  proves: string;
  command?: string; // without one, a reviewer judges it
  expect?: 'pass' | 'fail'; // on the starting code
}
export interface PlanAgent {
  key: string;
  role: RunRole;
  name: string;
  goal: string;
  checks: string[];
  owns: string[];
  after: string[]; // keys
}
export interface RunSpec {
  why: string;
  models: { harness?: RunModel; foundation?: RunModel; builder: RunModel; reviewer: RunModel };
  setup?: string;
  checks: PlanCheck[];
  agents: PlanAgent[];
  reviewers: ReviewerKind[];
  atOnce: number;
  repairRounds: number;
  policy?: { autoFix: boolean; autoRounds: number }; // what the run may decide without the user
}

export const RUN_ROLES: RunRole[] = ['harness', 'foundation', 'builder'];
export const REVIEWERS: ReviewerKind[] = ['security', 'correctness', 'performance'];

export interface Step {
  title: string;
  agents: PlanAgent[]; // these may run side by side
}

/** The plan's agents in the order they can start. Every agent is in exactly one step. */
export function buildSteps({ agents, atOnce }: RunSpec): Step[] {
  const steps: Step[] = [];
  for (const role of ['harness', 'foundation'] as const) {
    const own = agents.filter((a) => a.role === role);
    if (own.length) steps.push({ title: `${role === 'harness' ? 'Harness' : 'Foundation'}, alone`, agents: own });
  }
  let left = agents.filter((a) => a.role === 'builder');
  for (let first = true; left.length; first = false) {
    const free = left.filter((a) => !a.after.some((k) => left.some((b) => b.key === k)));
    const now = free.length ? free : left; // waits in a circle: the server refuses the plan
    const beside = now.length > 1 ? `Builders, side by side (up to ${atOnce} at once)` : 'One builder';
    steps.push({ title: first ? beside : 'Then', agents: now });
    left = left.filter((a) => !now.includes(a));
  }
  return steps;
}

export function rolesInUse(spec: RunSpec): ModelRole[] {
  return [...RUN_ROLES.filter((role) => spec.agents.some((a) => a.role === role)), 'reviewer'];
}

export function missingModel(spec: RunSpec): ModelRole | null {
  return rolesInUse(spec).find((role) => !spec.models[role]?.model) ?? null;
}

/** Drops the models of optional roles no agent has, so nothing is approved that is not shown. */
function pruneModels(spec: RunSpec): RunSpec {
  const used = rolesInUse(spec);
  const models = { ...spec.models };
  for (const role of ['harness', 'foundation'] as const) if (!used.includes(role)) delete models[role];
  return { ...spec, models };
}

export function removeAgent(spec: RunSpec, key: string): RunSpec {
  return pruneModels({
    ...spec,
    agents: spec.agents.filter((a) => a.key !== key).map((a) => ({ ...a, after: a.after.filter((k) => k !== key) })),
  });
}

const lines = (list: string[]) => list.map((s) => s.trim()).filter(Boolean);

/** What is sent for approval: the edited plan without empty lines and empty commands. */
export function cleanSpec(spec: RunSpec): RunSpec {
  const { setup, ...rest } = pruneModels(spec);
  return {
    ...rest,
    ...(setup?.trim() && { setup: setup.trim() }),
    checks: spec.checks.map(({ command, expect, ...check }) => ({
      ...check,
      ...(command?.trim() && { command: command.trim(), ...(expect && { expect }) }),
    })),
    agents: spec.agents.map((a) => ({ ...a, checks: lines(a.checks), owns: lines(a.owns) })),
  };
}
