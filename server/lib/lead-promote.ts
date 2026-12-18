// "Plan with agents": turns a running chat into its project's lead. Tools can only be given to
// a session at launch, so the chat's terminal is ended and the same session is resumed.
//
// The rule behind the order here: the conversation is never lost, and never open in two
// terminals at once. So every refusal comes before anything is touched, a resume waits until
// the old terminal is known to be gone, and when that can't be known nothing is resumed.

import { dial } from '../daemon-client';
import type { startSession, StartSessionResult } from '../session-start';
import { canLead, listLeads, newLeadToken, removeLead, saveLead } from './leads';
import { readEntries, removeByPtyId, type LedgerEntry } from './live-ledger';
import type { NIStatus } from './needs-input';
import { getProviders, type ProviderId } from './providers/types';
import { readScratchMap } from './scratch-store';

export interface Terminal {
  ptyId: string;
  cwd: string;
  args?: string[];
  alive: boolean;
}

/** Both throw when the daemon can't answer: "nothing is running" must never be a guess. */
export interface Terminals {
  list(): Promise<Terminal[]>;
  kill(ptyId: string): Promise<void>;
}

async function withDaemon<T>(fn: (conn: Awaited<ReturnType<typeof dial>>) => Promise<T>): Promise<T> {
  const conn = await dial();
  try {
    return await fn(conn);
  } finally {
    conn.close();
  }
}

export const daemonTerminals: Terminals = {
  list: () => withDaemon(async (c) => (await c.list()).ptys),
  kill: (ptyId) => withDaemon(async (c) => void (await c.kill(ptyId))),
};

export interface PromoteDeps {
  terminals: Terminals;
  statusOf: (ptyId: string) => NIStatus | undefined;
  /** The project and session a terminal runs now, which is not always the one it started with. */
  resolveSession: (cwd: string, spawn: { entry: LedgerEntry; shared: boolean }) => Promise<{ projectId?: string; sessionId?: string }>;
  startSession: typeof startSession;
  hasLiveLead: (projectId: string) => Promise<boolean>;
  activeRun?: (projectId: string) => Promise<{ id: string; status?: string } | null>;
  /** Throws a message for the user when the model can't be used. */
  parseModel: (model: unknown, provider: ProviderId) => Promise<string | undefined>;
  pollMs?: number;
  endMs?: number; // how long the old terminal may take to end
  settleMs?: number; // how long a resumed one must stay up to count
}

/** `error` = the chat is open again, but without the lead tools. */
export type PromoteResult = StartSessionResult & { error?: string };

export class PromoteError extends Error {
  constructor(
    readonly code: 400 | 409 | 500,
    message: string,
    readonly sessionId?: string, // set once the terminal may have closed
  ) {
    super(message);
  }
}

const refuse = (message: string, code: 400 | 409 = 409) => new PromoteError(code, message);

async function check(projectId: string, ptyId: string, wanted: unknown, deps: PromoteDeps) {
  const run = await deps.activeRun?.(projectId);
  // A finished run only waits for the user to finish its branch, so the next plan can start.
  if (run && run.status !== 'ready') throw refuse('A run is active in this project. Wait until it ends, or reopen its lead.');
  if (await deps.hasLiveLead(projectId)) throw refuse('This project already has a lead agent');

  const [all, scratch, entries] = await Promise.all([deps.terminals.list(), readScratchMap(), readEntries()]);
  const live = all.filter((p) => p.alive);
  const pty = live.find((p) => p.ptyId === ptyId);
  if (!pty || scratch[ptyId]) throw refuse('That is not a running agent');
  const entryOf = (p: Terminal) => entries.find((e) => e.ptyId === p.ptyId && e.cwd === p.cwd);
  const entry = entryOf(pty);
  if (!entry) throw refuse('seshmux did not start this chat, so it cannot reopen it');

  const provider = (await getProviders()).find((p) => p.id === entry.provider);
  if (!provider || !canLead(provider)) throw refuse('This kind of agent cannot be a lead yet');

  const others = live.filter((p) => p !== pty && !scratch[p.ptyId]);
  const shared = others.some((p) => p.cwd === pty.cwd && entryOf(p)?.provider === entry.provider);
  const at = await deps.resolveSession(pty.cwd, { entry, shared });
  if (at.projectId !== projectId) throw refuse('That chat belongs to another project');
  const { sessionId } = at;
  if (!sessionId) throw refuse('This chat has nothing saved to continue from yet. Send it a message first.');
  if (others.some((p) => entryOf(p)?.sessionId === sessionId || p.args?.some((a) => a.includes(sessionId)))) {
    throw refuse('This conversation is also open in another terminal. Close that one first.');
  }

  let model: string | undefined;
  try {
    model = (await deps.parseModel(wanted ?? '', entry.provider)) ?? entry.model;
  } catch (e) {
    throw refuse((e as Error).message, 400);
  }
  return { entry, cwd: pty.cwd, sessionId, model };
}

export async function promoteLead(
  projectId: string,
  ptyId: string,
  wanted: unknown,
  deps: PromoteDeps,
): Promise<PromoteResult> {
  const { terminals } = deps;
  const pollMs = deps.pollMs ?? 200;
  const { entry, cwd, sessionId, model } = await check(projectId, ptyId, wanted, deps);

  /** False when the terminal is still up at the deadline, or nobody could tell. */
  async function ended(id: string, withinMs: number): Promise<boolean> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const list = await terminals.list().catch(() => null);
      if (list && !list.some((p) => p.ptyId === id && p.alive)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  /** A launch can succeed and the agent still quit at once, so it must also stay up. */
  async function resume(opts: { leadToken?: string; model?: string; noSubagents?: boolean }) {
    const result = await deps.startSession({ projectPath: cwd, provider: entry.provider, resumeId: sessionId, ...opts });
    if (await ended(result.ptyId, deps.settleMs ?? 2500)) throw new Error('the agent closed right after it was opened');
    return result;
  }
  /** Known to be closed everywhere. A launch that failed half way may still have opened it. */
  async function isClosed(): Promise<boolean> {
    const list = await terminals.list().catch(() => null);
    return !!list && !list.some((p) => p.alive && p.args?.some((a) => a.includes(sessionId)));
  }

  const previous = (await listLeads()).find((l) => l.projectId === projectId);
  const token = newLeadToken();
  const undo = () => (previous ? saveLead(previous) : removeLead(token));
  // Saved first: if seshmux stops half way, opening the chat from the list still gives it the tools.
  await saveLead({ token, projectId, sessionId, model, provider: entry.provider, cwd });

  // Asked again at the last moment, because the checks above took time.
  if (deps.statusOf(ptyId) !== 'idle') {
    await undo();
    throw refuse('This chat is busy. Wait until it is idle, then try again.');
  }
  try {
    await terminals.kill(ptyId).catch((e: Error) => {
      if (!/unknown ptyId/.test(e.message)) throw e;
    });
    if (!(await ended(ptyId, deps.endMs ?? 10_000))) throw new Error('its terminal did not close');
    // Ended on purpose. Left in, its exit could be saved as a crash and the chat opened twice at the next start.
    await removeByPtyId(ptyId, entry.startedAt);
  } catch (e) {
    await undo();
    throw new PromoteError(
      500,
      `The chat was not turned into the lead: ${(e as Error).message}. If its tab is closed, open session ${sessionId} from the session list to continue it.`,
      sessionId,
    );
  }

  try {
    return await resume({ leadToken: token, model, noSubagents: true });
  } catch (first) {
    console.error('[seshmux] could not resume a chat as the lead:', first);
    await undo();
    const why = (first as Error).message;
    try {
      if (!(await isClosed())) throw new Error('it may already be open');
      const result = await resume({ model: entry.model, noSubagents: entry.noSubagents });
      return { ...result, error: `The chat could not become the lead, so it was reopened as it was: ${why}` };
    } catch (second) {
      console.error('[seshmux] could not reopen the chat:', second);
      throw new PromoteError(
        500,
        `The chat could not be reopened: ${why}. Nothing is lost. Open session ${sessionId} from the session list to continue it.`,
        sessionId,
      );
    }
  }
}
