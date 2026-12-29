// A project's plan: the contract every agent works to, and optionally a shared branch where
// their finished work is combined before any of it reaches the user's own branch.
//
// The contract is a file, <repo>/.seshmux/contract.md, so it outlives every conversation. The
// user approves its exact text: whoever changes the file afterwards, it needs approval again.
// A plan can also say which agents do the work (`spec`, see run-spec.ts). Then the approval
// covers the contract, the branch and the spec together.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { configDir } from '../daemon-client';
import { checkSeshmuxFolder, readSeshmuxFile, replaceSeshmuxFile } from './git-stats';
import { createJsonStore, type JsonStore } from './json-store';
import { checkModel } from './providers/types';
import { parseSpec, specProblem, type RunSpec } from './run-spec';
import { notChecked } from './script-coverage';
import { clean } from './task-agents';
import * as tasks from './tasks';
import * as workspaces from './workspaces';

interface PlanRecord {
  projectId: string;
  repo: string;
  approved?: string; // hash of what the user approved, see approvalOf
  branch?: string; // the shared branch; only a suggestion until `dir` is set
  dir?: string; // the shared branch's own worktree, so a merge never touches the user's checkout
  spec?: RunSpec;
}

export interface Plan {
  projectId: string;
  contract: string;
  approved: boolean;
  file: string;
  branch?: string;
  dir?: string;
  spec?: RunSpec;
  notChecked?: string[]; // see script-coverage.ts; only in listPlans
}

/** What plans need to know of a run: which agents it has, and the plan it is working from. */
export interface PlanRun {
  id: string;
  spec: RunSpec;
  taskIds: Record<string, string>; // agent key -> task id
  status?: string;
}

export interface PlanDeps {
  activeRun?: (projectId: string) => Promise<PlanRun | null>;
  checkModel?: typeof checkModel;
  isStarting?: (taskId: string) => boolean; // it is being opened now, with the goal and files of the plan as it was
}

export const CONTRACT_MAX = 6000;

type PlanFile = { v: 1; plans: PlanRecord[] };
const empty = (): PlanFile => ({ v: 1, plans: [] });

let store: JsonStore<PlanFile> | null = null;
function getStore(): JsonStore<PlanFile> {
  if (!store) store = createJsonStore<PlanFile>(path.join(configDir(), 'plans.json'), empty);
  return store;
}

const plansOf = (file: PlanFile): PlanRecord[] => (Array.isArray(file?.plans) ? file.plans : []);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
// Without a spec this is the contract alone, so plans approved before specs existed stay approved.
const approvalOf = (p: { contract: string; branch?: string; spec?: RunSpec }) =>
  hash(p.spec ? JSON.stringify([p.contract, p.branch, p.spec]) : p.contract);
const CONTRACT = 'contract.md';
const contractFile = (repo: string) => path.join(repo, '.seshmux', CONTRACT);

async function save(projectId: string, record: PlanRecord | null): Promise<void> {
  await getStore().update((cur) => ({
    v: 1,
    plans: [...plansOf(cur).filter((p) => p.projectId !== projectId), ...(record ? [record] : [])],
  }));
}

const stored = async (projectId: string): Promise<PlanRecord | undefined> =>
  plansOf(await getStore().read()).find((p) => p.projectId === projectId);

// Its worktree is gone: the user finished the shared branch, so later work starts afresh.
const current = (rec: PlanRecord): PlanRecord =>
  rec.dir && !existsSync(rec.dir) ? { ...rec, branch: undefined, dir: undefined, spec: undefined } : rec;

async function find(projectId: string): Promise<PlanRecord | undefined> {
  const rec = await stored(projectId);
  return rec && current(rec);
}

export async function getPlan(projectId: string): Promise<Plan | null> {
  const rec = await stored(projectId);
  if (!rec) return null;
  // Windows editors save CRLF; that is not a change to what was approved.
  const contract = (await readSeshmuxFile(rec.repo, CONTRACT)).replace(/\r\n/g, '\n');
  const approved = rec.approved === approvalOf({ contract, branch: rec.branch, spec: rec.spec });
  const { branch, dir, spec } = current(rec);
  return { projectId, contract, file: contractFile(rec.repo), approved, branch, dir, spec };
}

export async function listPlans(): Promise<Plan[]> {
  const all = await Promise.all(
    plansOf(await getStore().read()).map(async ({ projectId, repo }) => {
      const plan = await getPlan(projectId);
      return plan?.spec ? { ...plan, notChecked: await notChecked(plan.dir ?? repo, plan.spec.checks) } : plan;
    }),
  );
  return all.filter((p): p is Plan => p !== null);
}

/** The contract agents are told about: only what the user approved. */
export async function approvedContract(projectId: string): Promise<string> {
  const plan = await getPlan(projectId);
  return plan?.approved ? plan.contract : '';
}

type Input = { contract?: unknown; branch?: unknown; spec?: unknown };

const sameModel = (a: RunSpec, b: RunSpec, role: keyof RunSpec['models']) =>
  a.models[role]?.provider === b.models[role]?.provider && a.models[role]?.model === b.models[role]?.model;

/** An agent that has started keeps its role, files and model: its work was done under those. */
async function checkStarted(run: PlanRun, next: RunSpec | undefined, isStarting: PlanDeps['isStarting']): Promise<void> {
  const all = await tasks.listTasks();
  for (const was of run.spec.agents) {
    const task = all.find((t) => t.id === run.taskIds[was.key]);
    if (!task) continue;
    if (task.state === 'todo') {
      if (isStarting?.(task.id)) throw new Error(`${was.name} (${was.key}) is being started right now. Try again in a moment.`);
      continue;
    }
    const who = `${was.name} (${was.key}) has already started`;
    const now = next?.agents.find((a) => a.key === was.key);
    if (!now) throw new Error(`${who}, so it must stay in the plan`);
    if (now.role !== was.role) throw new Error(`${who}, so its role must stay ${was.role}`);
    if ([...now.owns].sort().join('\n') !== [...was.owns].sort().join('\n')) {
      throw new Error(`${who}, so its files must stay: ${was.owns.join(', ')}`);
    }
    if (!sameModel(next!, run.spec, was.role)) {
      const { provider, model } = run.spec.models[was.role]!;
      throw new Error(`${who}, so the ${was.role} model must stay ${provider} ${model}`);
    }
  }
}

async function readSpec(input: unknown, branch: string | undefined, deps: PlanDeps): Promise<RunSpec> {
  const spec = parseSpec(input);
  const problem = specProblem(spec, branch);
  if (problem) throw new Error(problem);
  for (const [role, { provider, model }] of Object.entries(spec.models)) {
    await (deps.checkModel ?? checkModel)(provider, model).catch((e: Error) => {
      throw new Error(`The ${role} model can't be used: ${e.message}`);
    });
  }
  return spec;
}

type Parsed = { contract: string; branch?: string; spec?: RunSpec };

/** The validated plan. Throws a message meant for the user or the lead. */
async function parse(projectId: string, repo: string, input: Input, current: PlanRecord | undefined, deps: PlanDeps): Promise<Parsed> {
  const { contract, branch } = await parseText(repo, input, current);
  const clears = !contract && !branch;
  // Never dropped or approved in silence by a caller that does not know about agents.
  if (input.spec === undefined && current?.spec && !clears) {
    throw new Error('This plan has agents. Send the spec with it, or null as the spec to remove them.');
  }
  const spec = input.spec == null ? undefined : await readSpec(input.spec, branch, deps);
  const run = await deps.activeRun?.(projectId);
  if (run) await checkStarted(run, spec, deps.isStarting);
  // Without agents the run would have nothing to follow, and hold its tasks without a word.
  if (run && !spec) throw new Error('A run is still using the agents of this plan. Stop the run first.');
  return { contract, branch, spec };
}

async function parseText(repo: string, input: Input, current?: PlanRecord): Promise<{ contract: string; branch?: string }> {
  const contract = typeof input.contract === 'string' ? clean(input.contract) : '';
  if (contract.length > CONTRACT_MAX) throw new Error(`The contract is over ${CONTRACT_MAX} characters`);
  const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
  if (current?.dir) {
    if (branch && branch !== current.branch) {
      throw new Error(`Finish the shared branch ${current.branch} before starting another`);
    }
    return { contract, branch: current.branch };
  }
  if (branch) {
    const valid =
      /^[A-Za-z0-9][\w./-]{0,99}$/.test(branch) &&
      (await workspaces.git(repo, ['check-ref-format', '--branch', branch]).then(
        () => true,
        () => false,
      ));
    if (!valid) throw new Error('That is not a valid branch name');
  }
  return { contract, branch: branch || undefined };
}

/** The lead agent's suggestion. Nothing it starts can run until the user approves it. */
export async function proposePlan(projectId: string, repo: string, input: Input, deps: PlanDeps = {}): Promise<void> {
  const current = await find(projectId);
  const { contract, branch, spec } = await parse(projectId, repo, input, current, deps);
  if (!contract) throw new Error('The contract is empty');
  // A new branch is part of what the user approves, so the same text with one needs a fresh yes.
  const approved = branch === current?.branch ? current?.approved : undefined;
  await replaceSeshmuxFile(repo, CONTRACT, contract);
  await save(projectId, { projectId, repo, dir: current?.dir, branch, approved, spec });
}

/**
 * The user's own version: saved, approved, and its shared branch created. False when exactly
 * this was approved already.
 */
export async function approvePlan(projectId: string, repo: string, input: Input, deps: PlanDeps = {}): Promise<boolean> {
  const current = await find(projectId);
  const { contract, branch, spec } = await parse(projectId, repo, input, current, deps);
  await checkSeshmuxFolder(repo); // before a branch is made or anything is removed
  if (!contract && !branch) {
    await rm(contractFile(repo), { force: true });
    await save(projectId, null);
    return true;
  }
  const approved = approvalOf({ contract, branch, spec });
  let dir = current?.dir;
  if (branch && !dir) ({ dir } = await workspaces.create(repo, { branch, noHooks: true }));
  await replaceSeshmuxFile(repo, CONTRACT, contract);
  await save(projectId, { projectId, repo, dir, branch, approved, spec });
  return !!dir !== !!current?.dir || approved !== current?.approved;
}

/**
 * Merges a task's reviewed commit into the shared branch and finishes the task. Returns the
 * files that conflict; then nothing was merged. Never touches the user's own branch.
 */
export async function mergeTask(id: string, commit: string): Promise<string[]> {
  const task = (await tasks.listTasks()).find((t) => t.id === id);
  if (!task || task.state !== 'started' || !task.base) throw new Error('This task has nothing to merge');
  const plan = await find(task.projectId);
  if (!plan?.dir || plan.branch !== task.base) {
    throw new Error(`The shared branch ${task.base} is finished. Merge this work from its own workspace.`);
  }
  const title = task.goal.split('\n')[0].slice(0, 100);
  const conflicts = await workspaces.mergeInto(plan.dir, task.base, commit, `Merge ${task.branch}: ${title}`);
  if (!conflicts.length) await tasks.updateTask(id, { state: 'done', merged: true, reviewNote: undefined });
  return conflicts;
}

export function _resetPlansForTest(): void {
  store = null;
}
