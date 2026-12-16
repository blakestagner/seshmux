// A project's plan: the contract every agent works to, and optionally a shared branch where
// their finished work is combined before any of it reaches the user's own branch.
//
// The contract is a file, <repo>/.seshmux/contract.md, so it outlives every conversation. The
// user approves its exact text: whoever changes the file afterwards, it needs approval again.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { configDir } from '../daemon-client';
import { ensureSeshmuxIgnored } from './git-stats';
import { createJsonStore, type JsonStore } from './json-store';
import { clean } from './task-agents';
import * as tasks from './tasks';
import * as workspaces from './workspaces';

interface PlanRecord {
  projectId: string;
  repo: string;
  approved?: string; // hash of the contract text the user approved
  branch?: string; // the shared branch; only a suggestion until `dir` is set
  dir?: string; // the shared branch's own worktree, so a merge never touches the user's checkout
}

export interface Plan {
  projectId: string;
  contract: string;
  approved: boolean;
  file: string;
  branch?: string;
  dir?: string;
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
const contractFile = (repo: string) => path.join(repo, '.seshmux', 'contract.md');

async function save(projectId: string, record: PlanRecord | null): Promise<void> {
  await getStore().update((cur) => ({
    v: 1,
    plans: [...plansOf(cur).filter((p) => p.projectId !== projectId), ...(record ? [record] : [])],
  }));
}

async function find(projectId: string): Promise<PlanRecord | undefined> {
  const found = plansOf(await getStore().read()).find((p) => p.projectId === projectId);
  // Its worktree is gone: the user finished the shared branch, so later work starts afresh.
  return found?.dir && !existsSync(found.dir) ? { ...found, branch: undefined, dir: undefined } : found;
}

export async function getPlan(projectId: string): Promise<Plan | null> {
  const rec = await find(projectId);
  if (!rec) return null;
  const file = contractFile(rec.repo);
  // Windows editors save CRLF; that is not a change to what was approved.
  const contract = (await readFile(file, 'utf8').catch(() => '')).replace(/\r\n/g, '\n');
  return { projectId, contract, file, approved: rec.approved === hash(contract), branch: rec.branch, dir: rec.dir };
}

export async function listPlans(): Promise<Plan[]> {
  const all = await Promise.all(plansOf(await getStore().read()).map((p) => getPlan(p.projectId)));
  return all.filter((p): p is Plan => p !== null);
}

/** The contract agents are told about: only what the user approved. */
export async function approvedContract(projectId: string): Promise<string> {
  const plan = await getPlan(projectId);
  return plan?.approved ? plan.contract : '';
}

type Input = { contract?: unknown; branch?: unknown };

/** Validated text and branch. Throws a message meant for the user. */
async function parse(repo: string, input: Input, current?: PlanRecord): Promise<{ contract: string; branch?: string }> {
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

async function writeContract(repo: string, contract: string): Promise<void> {
  await ensureSeshmuxIgnored(repo);
  await writeFile(contractFile(repo), contract);
}

/** The lead agent's suggestion. Nothing it starts can run until the user approves it. */
export async function proposePlan(projectId: string, repo: string, input: Input): Promise<void> {
  const current = await find(projectId);
  const { contract, branch } = await parse(repo, input, current);
  if (!contract) throw new Error('The contract is empty');
  // A new branch is part of what the user approves, so the same text with one needs a fresh yes.
  const approved = branch === current?.branch ? current?.approved : undefined;
  await writeContract(repo, contract);
  await save(projectId, { projectId, repo, dir: current?.dir, branch, approved });
}

/** The user's own version: saved, approved, and its shared branch created. */
export async function approvePlan(projectId: string, repo: string, input: Input): Promise<void> {
  const current = await find(projectId);
  const { contract, branch } = await parse(repo, input, current);
  if (!contract && !branch) {
    await rm(contractFile(repo), { force: true });
    await save(projectId, null);
    return;
  }
  let dir = current?.dir;
  if (branch && !dir) ({ dir } = await workspaces.create(repo, { branch }));
  await writeContract(repo, contract);
  await save(projectId, { projectId, repo, dir, branch, approved: hash(contract) });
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
