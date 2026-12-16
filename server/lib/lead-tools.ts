// What the lead agent's tools do, on the server side of the lead socket.
//
// start_agent does NOT start anything: it puts a task in the project's To do column, and the
// user pressing Start there is the approval. Nothing expires and nothing needs a pop-up.

import type { NIStatus } from './needs-input';
import type { LeadRequest } from './bridge/lead-socket';
import { listLeads } from './leads';
import { getPlan, proposePlan } from './plans';
import { agentPtys, clean, tell, type ListLivePtys, type WritePty } from './task-agents';
import * as store from './tasks';
import type { Task } from './tasks';

// shortcut: one fixed limit for every project, make it a setting when someone needs more.
export const MAX_WORKERS = 10;
const MAX_WAIT_SEC = 300;
const MESSAGE_MAX = 4000;

export interface LeadToolDeps {
  listLivePtys: ListLivePtys;
  write: WritePty;
  statusOf: (ptyId: string) => NIStatus | undefined;
  lastMessage: (task: Task, ptyId: string) => Promise<string | undefined>;
  parseTask: (body: Record<string, unknown>) => Promise<Partial<Pick<Task, 'goal' | 'checks' | 'provider' | 'owns' | 'after'>>>;
  resolveRepo: (projectId: string) => Promise<string | null>;
  review: (task: Task) => Promise<void>;
  reviewing: (id: string) => 'reviewing' | 'fixing' | undefined;
  onChanged: () => void;
  pollMs?: number;
}

function statusText(task: Task, ptyId: string | undefined, status: NIStatus | undefined): string {
  if (task.state === 'done') return task.merged ? `done: merged into ${task.base}` : 'done';
  if (task.queued) return 'approved: it starts by itself when the agents it waits for are done';
  if (task.state === 'todo') return 'not started: waiting for the user to press Start on the Agents board';
  if (!ptyId) return 'stopped: its agent is closed';
  if (!task.promptSent) return 'waiting: the user must press Send goal on the Agents board';
  if (status === 'waiting') return 'waiting: it needs an answer from the user';
  return status === 'idle' ? 'idle: it stopped, so check what it said' : 'working';
}

export function createLeadTools(deps: LeadToolDeps) {
  const seen = new Map<string, string>(); // lead token -> the statuses it was last shown

  async function snapshot(projectId: string) {
    const [all, ptys] = await Promise.all([store.listTasks(), agentPtys(deps.listLivePtys)]);
    return all
      .filter((t) => t.projectId === projectId)
      .map((task) => {
        const ptyId = task.dir ? ptys.get(task.dir) : undefined;
        const phase = deps.reviewing(task.id);
        let status = statusText(task, ptyId, ptyId ? deps.statusOf(ptyId) : undefined);
        if (phase) status = phase === 'reviewing' ? 'being reviewed' : 'fixing what the review found';
        return { task, ptyId, status };
      });
  }

  async function start(projectId: string, params: Record<string, unknown>) {
    const rows = await snapshot(projectId);
    const open = rows.filter(
      ({ task, ptyId }) => task.fromLead && (task.state === 'todo' || (task.state === 'started' && ptyId)),
    );
    if (open.length >= MAX_WORKERS) {
      throw new Error(`You already have ${open.length} unfinished agents. The limit is ${MAX_WORKERS}.`);
    }
    const { goal, checks = [], agent = 'claude', files = [], after = [] } = params;
    const list = Array.isArray(checks) ? checks.map((text) => ({ text })) : checks;
    const fields = await deps.parseTask({ goal: goal ?? '', checks: list, provider: agent, owns: files, after });
    const all = rows.map((r) => r.task);
    store.checkAfter(fields.after ?? [], projectId, all);
    for (const { task } of rows) {
      // Done, or done before this one starts: then its files are free again.
      if (task.state === 'done' || store.waitsFor(fields.after ?? [], task.id, all)) continue;
      const path = store.sharedPath(fields.owns ?? [], task.owns ?? []);
      if (path) {
        throw new Error(`Agent ${task.id} already owns ${path}. Give this work to it, or pass its id in after.`);
      }
    }
    const task = await store.addTask({
      projectId,
      fromLead: true,
      ...(fields as Pick<Task, 'goal' | 'checks' | 'provider' | 'owns' | 'after'>),
    });
    deps.onChanged();
    return {
      id: task.id,
      status: 'Not started yet. The user must press Start on the Agents board. If this id disappears from list_agents, they declined it.',
    };
  }

  async function list(token: string, projectId: string, waitSec: unknown) {
    const deadline = Date.now() + Math.min(Math.max(Number(waitSec) || 0, 0), MAX_WAIT_SEC) * 1000;
    for (;;) {
      const rows = await snapshot(projectId);
      const plan = await getPlan(projectId);
      const key = [
        `${plan?.approved} ${plan?.dir}`,
        ...rows.map((r) => `${r.task.id} ${r.status} ${r.task.review?.at ?? ''} ${r.task.reviewNote ?? ''}`),
      ].join('\n');
      // Compared with what this lead saw last, so a change between two calls is never missed.
      if (key === seen.get(token) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, deps.pollMs ?? 2000));
        continue;
      }
      seen.set(token, key);
      const agents = await Promise.all(
        rows.map(async ({ task, ptyId, status }) => ({
          id: task.id,
          startedBy: task.fromLead ? 'you' : 'the user',
          agent: task.provider,
          status,
          goal: task.goal.slice(0, 300),
          checks: task.checks.map((c) => c.text),
          files: task.owns?.length ? task.owns : undefined,
          after: task.after?.length ? task.after : undefined,
          branch: task.branch,
          lastMessage: ptyId ? await deps.lastMessage(task, ptyId).catch(() => undefined) : undefined,
          review: task.review,
          note: task.reviewNote,
        })),
      );
      return {
        plan: plan
          ? {
              status: plan.approved ? 'approved' : 'waiting for the user to approve it',
              file: plan.file,
              sharedBranch: plan.branch,
            }
          : 'none',
        agents,
      };
    }
  }

  async function message(projectId: string, params: Record<string, unknown>) {
    const text = typeof params.message === 'string' ? clean(params.message) : '';
    if (!text) throw new Error('The message is empty');
    if (text.length > MESSAGE_MAX) throw new Error(`The message is over ${MESSAGE_MAX} characters`);
    const row = (await snapshot(projectId)).find((r) => r.task.id === params.id);
    if (!row) throw new Error('No agent with that id. Use list_agents to see them.');
    if (!row.task.fromLead) throw new Error('The user started that agent, so only they can message it.');
    // Only while it sits at an empty prompt. Typed at a question ("trust this folder?",
    // "run this command?"), the text and its Enter would answer it for the user.
    if (!row.ptyId || !row.task.promptSent || deps.statusOf(row.ptyId) !== 'idle') {
      throw new Error(`It can only take a message while idle. Right now: ${row.status}.`);
    }
    await tell(deps.write, row.ptyId, text);
    return { ok: true };
  }

  async function review(projectId: string, id: unknown) {
    const row = (await snapshot(projectId)).find((r) => r.task.id === id);
    if (!row) throw new Error('No agent with that id. Use list_agents to see them.');
    if (!row.task.fromLead) throw new Error('The user started that agent, so only they can have it reviewed.');
    await deps.review(row.task);
    deps.onChanged();
    return { ok: true, next: 'Use list_agents with waitSec to see the result.' };
  }

  async function propose(projectId: string, params: Record<string, unknown>) {
    const repo = await deps.resolveRepo(projectId);
    if (!repo) throw new Error('project not found');
    await proposePlan(projectId, repo, { contract: params.contract, branch: params.shared_branch });
    deps.onChanged();
    return (await getPlan(projectId))?.approved
      ? 'Saved. The user already approved this plan.'
      : 'Saved. The user must read and approve it on the Agents board before your agents can start.';
  }

  return async function handle(req: LeadRequest): Promise<unknown> {
    const lead = (await listLeads()).find((l) => l.token === req?.token);
    if (!lead) throw new Error('This session is no longer the lead for its project.');
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    if (req.method === 'propose_plan') return propose(lead.projectId, params);
    if (req.method === 'review_agent') return review(lead.projectId, params.id);
    if (req.method === 'start_agent') return start(lead.projectId, params);
    if (req.method === 'list_agents') return list(lead.token, lead.projectId, params.waitSec);
    if (req.method === 'message_agent') return message(lead.projectId, params);
    throw new Error('unknown tool');
  };
}
