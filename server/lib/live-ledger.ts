// Live-session ledger: the durable record of which agent PTYs seshmux believes
// are alive, used at startup to reconcile survivors vs. losses and auto-restore
// the interrupted ones. Typed API over json-store (atomicity + serialized writes
// come from there). Versioned envelope so a future shape change can migrate.

import path from 'node:path';
import { configDir } from '../daemon-client';
import { createJsonStore, type JsonStore } from './json-store';
import type { ProviderId } from './providers/types';

export interface LedgerEntry {
  ptyId: string; // holder-tier identity key; refreshed on restore/tmux-rematch
  tmuxName: string | null; // tmux-tier identity key (bare daemon value incl. seshmux- prefix as list() reports it)
  provider: ProviderId;
  cwd: string;
  label?: string; // display only (basename(cwd)); never identity
  startedAt: number;
  sessionId?: string; // absent at spawn for new/plan/continue; filled by §1a binding
  // How it was launched, so a restore launches it the same way.
  model?: string;
  noSubagents?: boolean;
  endedAt?: number; // the PTY died without being asked to; restored on the next server start
}

interface Ledger {
  v: 1;
  entries: LedgerEntry[];
}

const empty = (): Ledger => ({ v: 1, entries: [] });

export function ledgerPath(): string {
  return path.join(configDir(), 'live-sessions.json');
}

// One memoized store per process. Keyed by path so a test that repoints
// SESHMUX_CONFIG_DIR (via _resetLedgerForTest) rebuilds against the new dir.
let store: JsonStore<Ledger> | null = null;
function getStore(): JsonStore<Ledger> {
  if (!store) store = createJsonStore<Ledger>(ledgerPath(), empty);
  return store;
}

export async function addEntry(e: LedgerEntry): Promise<void> {
  // Resuming an interrupted session replaces its old entry, or it would be restored again later.
  await getStore().update((cur) => ({
    ...cur,
    entries: [...cur.entries.filter((o) => !(o.endedAt && o.sessionId && o.sessionId === e.sessionId)), e],
  }));
}

/** Pass startedAt to remove one exact entry: a restarted daemon can reuse a ptyId. */
export async function removeByPtyId(ptyId: string, startedAt?: number): Promise<void> {
  await getStore().update((cur) => ({
    ...cur,
    entries: cur.entries.filter((e) => e.ptyId !== ptyId || (startedAt !== undefined && e.startedAt !== startedAt)),
  }));
}

/** An agent was started again in its own folder: forget the sessions that ended there, or the next
 *  server start would reopen them beside it. */
export async function forgetOthersIn(cwd: string, ptyId: string): Promise<void> {
  await getStore().update((cur) => ({ ...cur, entries: cur.entries.filter((e) => e.cwd !== cwd || e.ptyId === ptyId) }));
}

/** A PTY exited. Exit code 0 means the agent was quit, so forget it; anything else is an
 *  interruption, so keep the entry for the next start. Closing a tab removes the entry itself. */
export async function recordExit(ptyId: string, code: number | undefined): Promise<void> {
  if (code === 0) return removeByPtyId(ptyId);
  await updateEntry(ptyId, { endedAt: Date.now() });
}

export async function readEntries(): Promise<LedgerEntry[]> {
  return (await getStore().read()).entries;
}

/** The entry of a PTY that runs now. ptyIds restart with a new daemon, so a crashed entry, kept
 *  for the next start, can have the same one. Pass the folder too when it is known. */
export const runningEntry = (entries: LedgerEntry[], ptyId: string, cwd?: string): LedgerEntry | undefined =>
  entries.find((e) => !e.endedAt && e.ptyId === ptyId && (cwd === undefined || e.cwd === cwd));

/** Rewrite one entry in place, matched by its CURRENT ptyId (restore rewrite +
 *  tmux ptyId refresh). No-op if absent. */
export async function updateEntry(ptyId: string, patch: Partial<LedgerEntry>): Promise<void> {
  await getStore().update((cur) => ({
    ...cur,
    entries: cur.entries.map((e) => (e.ptyId === ptyId ? { ...e, ...patch } : e)),
  }));
}

/** The terminal that ran one session runs another now, as after /clear. */
export async function moveSession(from: string, to: string): Promise<void> {
  await getStore().update((cur) => ({
    ...cur,
    entries: cur.entries.map((e) => (!e.endedAt && e.sessionId === from ? { ...e, sessionId: to } : e)),
  }));
}

/** §1a PURE bind rule, exported for unit tests: newest (max startedAt) entry
 *  with matching provider + canonical cwd and NO sessionId, or null. */
export function pickBindTarget(
  entries: LedgerEntry[],
  provider: ProviderId,
  canonicalCwd: string,
  canon: (cwd: string) => string,
): LedgerEntry | null {
  let best: LedgerEntry | null = null;
  for (const e of entries) {
    if (e.sessionId || e.endedAt) continue;
    if (e.provider !== provider) continue;
    if (canon(e.cwd) !== canonicalCwd) continue;
    if (!best || e.startedAt > best.startedAt) best = e;
  }
  return best;
}

/** §1a effectful bind: writes sessionId into the picked entry. Skips (no-op)
 *  when nothing matches or the id is already bound to some entry (idempotent
 *  across session-touch storms). Returns the ptyId that runs this session, or null. */
export async function bindSessionId(
  provider: ProviderId,
  canonicalCwd: string,
  sessionId: string,
  canon: (cwd: string) => string,
): Promise<string | null> {
  let ptyId: string | null = null;
  await getStore().update((cur) => {
    // Already bound to this id (a session-touch after session-new): no-op.
    const owner = cur.entries.find((e) => e.sessionId === sessionId);
    ptyId = owner?.ptyId ?? null;
    if (owner) return cur;
    const target = pickBindTarget(cur.entries, provider, canonicalCwd, canon);
    if (!target) return cur;
    ptyId = target.ptyId;
    return {
      ...cur,
      entries: cur.entries.map((e) => (e === target ? { ...e, sessionId } : e)),
    };
  });
  return ptyId;
}

// Test hook: drop the memoized store so a test can repoint SESHMUX_CONFIG_DIR
// (same idiom as _resetProviders()).
export function _resetLedgerForTest(): void {
  store = null;
}
