// The structured part of a plan: which agents do the work, with which models, and how it is
// checked. The user approves it together with the contract, so everything here is plain data in
// a fixed key order, and anything unclear is refused rather than guessed.
//
// Whether a model exists is not decided here: only the providers know.

import path from 'node:path';
import type { ProviderId } from './providers/types';
import { clean } from './task-agents';
import { AFTER_MAX, CHECK_MAX, CHECKS_MAX, GOAL_MAX, OWNS_MAX, sharedPath, waitsFor, type Task } from './tasks';

const ROLES = ['harness', 'foundation', 'builder'] as const;
const REVIEWERS = ['security', 'correctness', 'performance'] as const;

export type RunRole = (typeof ROLES)[number];
export type ReviewerKind = (typeof REVIEWERS)[number];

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
  checks: string[]; // what must be true of its own work, as text
  owns: string[];
  after: string[]; // keys
}

/** What the run may decide without the user. Both count against one budget of `autoRounds`. */
export interface RunPolicy {
  autoFix: boolean; // take the lead's recommended repair of an open finding
  autoRounds: number; // 0 to 5; 0 = it always asks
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
  policy?: RunPolicy; // left out when it allows nothing, so older plans read the same
}

export const COMMAND_MAX = 1000;
export const PLAN_CHECKS_MAX = 50;
const AGENTS_MAX = 20;

type Raw = Record<string, unknown>;

function object(v: unknown, what: string): Raw {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} is missing or not an object`);
  return v as Raw;
}

function text(v: unknown, what: string, max: number): string {
  const out = typeof v === 'string' ? clean(v) : '';
  if (!out) throw new Error(`${what} is missing`);
  if (out.length > max) throw new Error(`${what} is over ${max} characters`);
  return out;
}

function list(v: unknown, what: string, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${what} must be a list`);
  if (v.length > max) throw new Error(`${what} can have at most ${max} items`);
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], what: string): T {
  if (!allowed.includes(v as T)) throw new Error(`${what} must be one of: ${allowed.join(', ')}`);
  return v as T;
}

function key(v: unknown, what: string): string {
  // Keys index plain objects, where "constructor" or "__proto__" is there before anything is saved.
  if (typeof v !== 'string' || !/^[\w-]{1,40}$/.test(v) || v in {}) {
    throw new Error(`${what} must be 1 to 40 letters, digits, - or _`);
  }
  return v;
}

/**
 * One line of shell text, exactly as the user will see it. Characters that do not show on
 * screen are refused: with them, what was approved could differ from what runs.
 */
export function parseCommand(v: unknown, what: string): string {
  const out = typeof v === 'string' ? v.trim() : '';
  if (!out) throw new Error(`${what} is missing`);
  if (out.length > COMMAND_MAX) throw new Error(`${what} is over ${COMMAND_MAX} characters`);
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u.test(out)) throw new Error(`${what} must be one line without hidden characters`);
  return out;
}

/** Same rules as a task's owned paths (parseTask in server/routes/tasks.ts). */
function ownedPath(v: unknown, who: string): string {
  const raw = typeof v === 'string' ? clean(v).replace(/\\/g, '/') : '';
  const out = path.posix.normalize(raw).replace(/\/+$/, '');
  if (
    out === '.' ||
    raw.length > 300 ||
    /^\/|^[a-z]:|[*?\n]|(^|\/)\.\.(\/|$)/i.test(raw) ||
    /^\.(git|seshmux)(\/|$)/i.test(out)
  ) {
    throw new Error(`${who}: use files or folders inside the project, without wildcards: ${raw.slice(0, 80)}`);
  }
  return out;
}

function parseModel(v: unknown, role: string): RunModel {
  const raw = object(v, `The ${role} model`);
  // It ends up in a launch command, so it may never look like a flag.
  if (typeof raw.model !== 'string' || !/^[a-z0-9][\w.:/[\]-]{0,99}$/i.test(raw.model)) {
    throw new Error(`The ${role} model has no valid name`);
  }
  return { provider: key(raw.provider, `The ${role} provider`) as ProviderId, model: raw.model };
}

function parseCheck(v: unknown): PlanCheck {
  const raw = object(v, 'A check');
  const id = key(raw.id, 'A check id');
  return {
    id,
    name: text(raw.name, `The name of check ${id}`, CHECK_MAX),
    proves: text(raw.proves, `What check ${id} proves`, CHECK_MAX),
    ...(raw.command !== undefined && { command: parseCommand(raw.command, `The command of check ${id}`) }),
    ...(raw.expect !== undefined && { expect: oneOf(raw.expect, ['pass', 'fail'] as const, `expect of check ${id}`) }),
  };
}

function parseAgent(v: unknown): PlanAgent {
  const raw = object(v, 'An agent');
  const id = key(raw.key, 'An agent key');
  const name = text(raw.name, `The name of agent ${id}`, 100);
  return {
    key: id,
    role: oneOf(raw.role, ROLES, `The role of ${name}`),
    name,
    goal: text(raw.goal, `The goal of ${name}`, GOAL_MAX),
    checks: list(raw.checks, `The checks of ${name}`, CHECKS_MAX).map((c) => text(c, `A check of ${name}`, CHECK_MAX)),
    owns: [...new Set(list(raw.owns, `The paths of ${name}`, OWNS_MAX).map((p) => ownedPath(p, name)))],
    after: [...new Set(list(raw.after, `The waits of ${name}`, AFTER_MAX).map((k) => key(k, `A wait of ${name}`)))],
  };
}

function parsePolicy(v: unknown): RunPolicy | undefined {
  if (v === undefined) return undefined;
  const { autoFix = false, autoRounds = 0 } = object(v, 'The policy');
  if (typeof autoFix !== 'boolean') throw new Error('autoFix must be true or false');
  if (typeof autoRounds !== 'number' || !Number.isFinite(autoRounds)) throw new Error('Automatic rounds must be a number');
  return autoFix || autoRounds !== 0 ? { autoFix, autoRounds } : undefined;
}

/** The spec with known fields only. Throws a message meant for the user. */
export function parseSpec(input: unknown): RunSpec {
  const raw = object(input, 'The plan');
  const models = object(raw.models, 'The list of models');
  const number = (v: unknown, what: string) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
    return v;
  };
  const policy = parsePolicy(raw.policy);
  return {
    why: text(raw.why, 'The reason for this many agents', 1000),
    models: {
      ...(models.harness !== undefined && { harness: parseModel(models.harness, 'harness') }),
      ...(models.foundation !== undefined && { foundation: parseModel(models.foundation, 'foundation') }),
      builder: parseModel(models.builder, 'builder'),
      reviewer: parseModel(models.reviewer, 'reviewer'),
    },
    ...(raw.setup !== undefined && { setup: parseCommand(raw.setup, 'The setup command') }),
    checks: list(raw.checks, 'The checks', PLAN_CHECKS_MAX).map(parseCheck),
    agents: list(raw.agents, 'The agents', AGENTS_MAX).map(parseAgent),
    reviewers: [
      ...new Set(list(raw.reviewers, 'The reviewers', 10).map((r) => oneOf(r, REVIEWERS, 'A reviewer'))),
    ],
    atOnce: number(raw.atOnce, 'Agents working at once'),
    repairRounds: number(raw.repairRounds ?? 2, 'Repair rounds'),
    ...(policy && { policy }),
  };
}

const repeated = (items: string[]): string | undefined => items.find((x, i) => items.indexOf(x) !== i);
const within = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

/** Why this plan can't be run, for the user, or null. `branch` is the plan's shared branch. */
export function specProblem(spec: RunSpec, branch: string | undefined): string | null {
  const { agents, checks } = spec;
  if (!branch) return 'A plan with agents needs a shared branch';
  if (!checks.length) return 'A plan with agents needs at least one check';
  if (!within(spec.atOnce, 1, 10)) return 'Agents working at once must be from 1 to 10';
  if (!within(spec.repairRounds, 0, 5)) return 'Repair rounds must be from 0 to 5';
  if (spec.policy && !within(spec.policy.autoRounds, 0, 5)) return 'Automatic rounds must be from 0 to 5';
  const sameCheck = repeated(checks.map((c) => c.id));
  if (sameCheck) return `Two checks have the id ${sameCheck}`;
  const sameKey = repeated(agents.map((a) => a.key));
  if (sameKey) return `Two agents have the key ${sameKey}`;
  if (!agents.some((a) => a.role === 'builder')) return 'The plan has no builder';

  for (const role of ['harness', 'foundation'] as const) {
    const [first, second] = agents.filter((a) => a.role === role);
    if (second) return `Only one ${role} agent is allowed, but ${first.name} and ${second.name} both are`;
  }

  const graph = agents.map((a) => ({ id: a.key, after: a.after })) as Task[]; // all waitsFor reads
  const roleOf = (k: string) => agents.find((a) => a.key === k)?.role;
  for (const a of agents) {
    if (!spec.models[a.role]) return `${a.name} has no model: choose one for ${a.role}`;
    // Approval covers the harness's files and freezes the foundation's, so theirs must be known too.
    if (!a.owns.length) return `${a.name} needs at least one file or folder of its own`;
    const missing = a.after.find((k) => !roleOf(k));
    if (missing) return `${a.name} waits for ${missing}, which is not in the plan`;
    if (waitsFor(a.after, a.key, graph)) return `${a.name} would wait for itself`;
    // Stages run in this order, so waiting for a later one would never end.
    const later = a.after.find((k) => ROLES.indexOf(roleOf(k)!) > ROLES.indexOf(a.role));
    if (later) return `${a.name} is the ${a.role}, so it cannot wait for ${later}`;
  }

  // Lower case: on macOS and Windows, Src and src are the same folder.
  const lower = (a: PlanAgent) => a.owns.map((p) => p.toLowerCase());
  for (const [i, a] of agents.entries()) {
    for (const b of agents.slice(i + 1)) {
      const shared = sharedPath(lower(a), lower(b));
      if (!shared) continue;
      const early = [a, b].find((x) => x.role !== 'builder');
      if (early) {
        const other = early === a ? b : a;
        return `${other.name} may not own ${shared}, because it belongs to ${early.name} (${early.role})`;
      }
      if (!waitsFor(a.after, b.key, graph) && !waitsFor(b.after, a.key, graph)) {
        return `${a.name} and ${b.name} can run at the same time but both own ${shared}`;
      }
    }
  }
  return null;
}
