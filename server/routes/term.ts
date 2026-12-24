// Terminal bridge: browser xterm.js <-> seshmuxd PTYs.
//
//   WS   /ws/term/:ptyId                    binary/text passthrough to one PTY
//   POST /api/sessions/start                spawn an agent session, returns {ptyId, tabMeta}
//   GET  /api/sessions/live                 daemon list() mapped for rail live dots
//   GET  /api/term/:ptyId/status-explain    needs-input classify evidence (Spec 6)
//
// All are guarded by the onRequest auth hook in server/index.ts (they live under
// /api/ and /ws/). argv comes ONLY from provider.commands (hard rule 3) — no
// agent binary names here.

import path from 'node:path';
import { stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { DaemonConnection, dial, withTimeout } from '../daemon-client';
import { checkModel, getProviders, type ProviderId } from '../lib/providers/types';
import { derivedWorkspaceParent, worktreeParent } from '../lib/store/scan';
import { codeFor } from '../lib/route-errors';
import { WrongAgentError } from '../lib/run-folder';
import { startSession } from '../session-start';
import { readEntries, removeByPtyId, runningEntry, type LedgerEntry } from '../lib/live-ledger';
import { readScratchMap } from '../lib/scratch-store';
import type { StatusExplain } from '../events-hub';

// Spec 6: injected like bridge's startSession — keeps this route hermetically
// testable (fake getStatusExplain) without standing up the real events-hub.
export interface TermRouteDeps {
  getStatusExplain?: (ptyId: string) => StatusExplain | null;
  // Injected for hermetic WS tests (fake daemon); defaults to the real dial.
  dialFn?: typeof dial;
  // BUG A part 2 (reload enrichment): cwd -> owning project id + newest session id, so
  // a rehydrated live tab binds to the right project card and arms the subagent chip
  // immediately instead of waiting on a session-new/touch event. Injectable for
  // hermetic tests (mirrors bridge.ts's defaultResolveLatest injection pattern);
  // defaults to the real provider scan.
  resolveSessionForCwd?: (cwd: string, spawn?: SpawnHint) => Promise<{ projectId?: string; sessionId?: string; branch?: string | null }>;
}

// What the ledger knows about one PTY. `shared` = another live agent of the same
// provider runs in the same folder, so the folder can't identify the session.
export interface SpawnHint {
  entry: LedgerEntry;
  shared: boolean;
}

// cwd -> projectId (match against scanned providers' project.path, same join key
// session-new/touch events carry) -> newest session id (bridge.ts's
// defaultResolveLatest logic, reused rather than re-invented). A worktree PTY's cwd
// is FOLDED into its parent project (scan.ts), so canonicalize before the path match,
// and prefer the session that actually ran in THIS cwd over the project's newest
// (the parent repo may have a newer, unrelated session). Never throws — callers
// treat "no match" as "omit ids", not a route failure.
//
// With a SpawnHint the answer is never another agent's session: we'd rather omit the
// id (it arrives later as session-bound) than borrow one.
export async function defaultResolveSessionForCwd(
  cwd: string,
  providersFn: typeof getProviders = getProviders, // injectable for hermetic tests only
  spawn?: SpawnHint,
): Promise<{ projectId?: string; sessionId?: string; branch?: string | null }> {
  try {
    // Asks git when the sync lookup's cache is cold, as it is on the first load after a restart.
    const canonical = derivedWorkspaceParent(cwd) ?? (await worktreeParent(cwd)) ?? cwd;
    const providers = await providersFn();
    let projectId: string | undefined;
    for (const p of providers) {
      const projects = await p.scanProjects().catch(() => []);
      const proj = projects.find((pr) => pr.path === canonical);
      if (!proj) continue;
      projectId ??= proj.id;
      if (spawn && p.id !== spawn.entry.provider) continue;
      const sessions = await p.listSessions(proj.id).catch(() => []);
      // Carry the picked session's branch too — the sessions are already loaded
      // here, so the rail/terminal branch label costs no extra work.
      let best: { id: string; mtime: number; branch?: string | null } | null = null;
      let bestOwn: { id: string; mtime: number; startedAt: number | null; branch?: string | null } | null = null;
      for (const s of sessions) {
        if (!best || s.mtime > best.mtime) best = { id: s.id, mtime: s.mtime, branch: s.branch };
        if (s.cwd === cwd && (!bestOwn || s.mtime > bestOwn.mtime)) bestOwn = { id: s.id, mtime: s.mtime, startedAt: s.startedAt, branch: s.branch };
      }
      let pick = bestOwn ?? best;
      if (spawn) {
        const { sessionId, startedAt } = spawn.entry;
        const bound = sessions.find((s) => s.id === sessionId);
        // The id can move on: /clear starts a new session once the old one has gone quiet.
        // One that was already running beside it belongs to someone else, such as a plain
        // terminal in the same folder.
        const movedOn = bound && !spawn.shared && (bestOwn?.startedAt ?? 0) >= bound.mtime;
        if (movedOn) pick = bestOwn;
        else if (bound) pick = { id: bound.id, mtime: bound.mtime, branch: bound.branch };
        else pick = !sessionId && !spawn.shared && bestOwn && bestOwn.mtime >= startedAt ? bestOwn : null;
      }
      if (pick) return { projectId: proj.id, sessionId: pick.id, branch: pick.branch ?? null };
      return { projectId: proj.id };
    }
    if (projectId) return { projectId };
  } catch {
    /* omit ids — never fail the live route over enrichment */
  }
  return {};
}

type Mode = 'new' | 'continue' | 'plan';

interface StartBody {
  projectPath: string;
  provider: ProviderId;
  mode: Mode;
  resumeId?: string;
  firstPrompt?: string;
  model?: string; // '' or absent = the CLI's default
}

// SECURITY (argv injection): projectPath + resumeId are client-supplied and end up as
// positional argv values passed to the agent CLI via provider.commands. A value whose
// FIRST char is `-` would be parsed as a FLAG — e.g. resumeId `--dangerously-skip-permissions`.
// node-pty spawns without a shell and argv is an array, so leading-dash is the ONLY vector
// (a mid-string `-x` stays a harmless positional). Reject it at this boundary; the `--`
// end-of-options shield is defense-in-depth and belongs in provider.commands (providers/),
// not here (hard rule 3). Pure + unit-tested (mirrors ensure.classify).
export async function validateStart(body: {
  projectPath?: unknown;
  provider?: unknown;
  resumeId?: unknown;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { projectPath, provider, resumeId } = body;
  if (typeof provider !== 'string' || !provider) return { ok: false, error: 'provider is required' };
  if (typeof projectPath !== 'string' || !projectPath) {
    return { ok: false, error: 'projectPath is required' };
  }
  // Absolute + existing dir: kills the path flag-vector (absolute paths can't start with `-`)
  // and rejects a bogus cwd early. Also the cwd codex passes as `-C <cwd>` is covered.
  if (!path.isAbsolute(projectPath)) {
    return { ok: false, error: 'projectPath must be an absolute path' };
  }
  let st;
  try {
    st = await stat(projectPath);
  } catch {
    return { ok: false, error: `repo folder no longer exists: ${projectPath}` };
  }
  if (!st.isDirectory()) return { ok: false, error: 'projectPath must be a directory' };
  if (resumeId !== undefined) {
    if (typeof resumeId !== 'string') return { ok: false, error: 'resumeId must be a string' };
    if (/^-/.test(resumeId)) return { ok: false, error: 'resumeId may not start with "-"' };
  }
  return { ok: true };
}

export default async function termRoutes(f: FastifyInstance, deps: TermRouteDeps = {}) {
  // POST /api/sessions/start
  f.post('/api/sessions/start', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<StartBody>;
    const valid = await validateStart(body);
    if (!valid.ok) return reply.code(400).send({ error: valid.error });
    // validateStart guarantees these are non-empty strings.
    const projectPath = body.projectPath as string;
    const providerId = body.provider as ProviderId;
    const mode = (body.mode ?? 'new') as Mode;
    const resumeId = typeof body.resumeId === 'string' ? body.resumeId : undefined;
    const firstPrompt = typeof body.firstPrompt === 'string' && body.firstPrompt.trim() ? body.firstPrompt : undefined;

    // It becomes an argument of the agent's command, so only a name the agent's own list has.
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    try {
      if (model) await checkModel(providerId, model);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }

    // Shared spawn path (argv-from-provider, tmux tier, monitor tracking).
    try {
      return await startSession({ projectPath, provider: providerId, mode, resumeId, firstPrompt, model });
    } catch (e) {
      const msg = (e as Error).message;
      if (e instanceof WrongAgentError) return reply.code(409).send({ error: msg });
      // provider/plan-mode errors are client faults; daemon errors are 500.
      const client = msg.startsWith('unknown provider') || msg.includes('no plan mode');
      return reply.code(client ? 400 : codeFor(e, 500)).send({ error: msg });
    }
  });

  // GET /api/sessions/live -> live PTYs mapped by cwd (feeds rail live dots).
  f.get('/api/sessions/live', async (_req, reply) => {
    const resolveSessionForCwd =
      deps.resolveSessionForCwd ?? ((cwd: string, spawn?: SpawnHint) => defaultResolveSessionForCwd(cwd, undefined, spawn));
    let conn: DaemonConnection | null = null;
    try {
      conn = await (deps.dialFn ?? dial)();
      const { ptys } = await conn.list();
      const alive = ptys.filter((p) => p.alive);
      // Scratch shells are annotated, NOT session-enriched: a rehydrated shell must
      // never bind to a real session (that would arm the chips, fire getTeamMembers,
      // and tile it into GridView). One map read per request; keys are scratch pty ids.
      const scratch = await readScratchMap();
      const entries = await readEntries();
      // cwd too: ptyIds restart from pty-1 with a new daemon, so a stale row can share one.
      const entryFor = (p: { ptyId: string; cwd: string }) => runningEntry(entries, p.ptyId, p.cwd);
      const liveEntries = alive.filter((p) => !scratch[p.ptyId]).map(entryFor);
      // PTYs the ledger doesn't know share one resolve per cwd. Known ones each need their
      // own answer; the provider scans behind it are memoized.
      const byCwd = new Map<string, Promise<{ projectId?: string; sessionId?: string; branch?: string | null }>>();
      const live = await Promise.all(
        alive.map(async (p) => {
          const rec = scratch[p.ptyId];
          if (rec) {
            // Additive fields; a client predating scratch-terminals ignores `kind`
            // (treats every entry as an agent) — no projectId/sessionId is emitted.
            return {
              ptyId: p.ptyId,
              cwd: p.cwd,
              tmuxName: p.tmuxName,
              kind: 'scratch' as const,
              ownerPtyId: rec.ownerPtyId,
              ownerTmuxName: rec.ownerTmuxName,
            };
          }
          const entry = entryFor(p);
          let r = entry
            ? resolveSessionForCwd(p.cwd, {
                entry,
                shared: liveEntries.filter((e) => e?.cwd === entry.cwd && e.provider === entry.provider).length > 1,
              })
            : byCwd.get(p.cwd);
          if (!r) {
            r = resolveSessionForCwd(p.cwd);
            byCwd.set(p.cwd, r);
          }
          const { projectId, sessionId, branch } = await r;
          return { ptyId: p.ptyId, cwd: p.cwd, tmuxName: p.tmuxName, provider: entry?.provider, projectId, sessionId, branch, kind: 'agent' as const };
        }),
      );
      // `authoritative` = this list is the daemon's real answer. The rail only
      // ever wanted "which dots are green", so the catch below has always
      // flattened a dial failure into an empty 200 — but a CLIENT THAT PRUNES
      // STATE against this list cannot tell "nothing is running" from "I could
      // not ask", and destroys perfectly good state on a daemon that is merely
      // still starting. Additive: a client predating this treats it as before.
      return { live, authoritative: true };
    } catch {
      // Daemon not up yet → no live sessions, not an error for the rail. Still
      // a 200 (the rail must render), but flagged NOT authoritative.
      return reply.send({ live: [], authoritative: false });
    } finally {
      if (conn) conn.close();
    }
  });

  // DELETE /api/term/:ptyId — end an agent session for real (tab ✕).
  // Closing a tab used to be a pure UI dismissal, so the PTY (and the agent
  // process under it) outlived every close and piled up until they blocked a
  // daemon upgrade ("N running session(s) aren't tmux-backed"). The daemon's
  // kill sets noRevive, and the resulting `exit` broadcast is what prunes the
  // ledger / status / owned scratch shells — no bookkeeping needed here.
  // Unknown ptyId is a no-op (already dead), NOT an error: the UI must be able
  // to close a tab whose PTY is gone.
  f.delete<{ Params: { ptyId: string } }>('/api/term/:ptyId', async (req, reply) => {
    let conn: DaemonConnection | null = null;
    try {
      conn = await (deps.dialFn ?? dial)();
      await conn.kill(req.params.ptyId);
      await removeByPtyId(req.params.ptyId);
      return { ok: true };
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('unknown ptyId')) {
        await removeByPtyId(req.params.ptyId);
        return { ok: true, alreadyGone: true };
      }
      return reply.code(codeFor(e, 500)).send({ error: msg });
    } finally {
      conn?.close();
    }
  });

  // GET /api/term/:ptyId/status-explain — Spec 6: "why is the dot this color."
  // Latest classify evidence for the PTY (no history — see StatusExplain doc).
  // No injected getStatusExplain (e.g. hub not wired) → 501, distinct from the
  // 404 an unknown/never-classified ptyId gets.
  f.get<{ Params: { ptyId: string } }>('/api/term/:ptyId/status-explain', async (req, reply) => {
    if (!deps.getStatusExplain) return reply.code(501).send({ error: 'status-explain unavailable' });
    const { ptyId } = req.params;
    const explain = deps.getStatusExplain(ptyId);
    if (!explain) return reply.code(404).send({ error: `no classify evidence for ptyId ${ptyId}` });
    return reply.send(explain);
  });

  // GET /api/term/:ptyId/history — "fetch history": deep width-correct
  // scrollback via the daemon's additive history RPC (tmux capture-pane;
  // ring-buffer fallback). A daemon predating the method is EXPECTED (the daemon
  // outlives server updates by design) and the UI degrades cleanly to the ring
  // buffer — so that's a PROBE answer, not a failure: 200 + supported:false
  // (same shape as /api/teams/members?leadSession=). A 501/500 painted the
  // browser console red on a perfectly healthy app. Real daemon failures still 500.
  f.get<{ Params: { ptyId: string }; Querystring: { lines?: string } }>(
    '/api/term/:ptyId/history',
    async (req, reply) => {
      const lines = Number(req.query.lines) || 2000;
      let conn: DaemonConnection | null = null;
      try {
        conn = await (deps.dialFn ?? dial)();
        const { data } = await withTimeout(conn.history(req.params.ptyId, lines), 5000, 'history timed out');
        return reply.send({ supported: true, data });
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (msg.includes('unknown method')) return reply.send({ supported: false, data: '' });
        return reply.code(500).send({ error: msg });
      } finally {
        conn?.close();
      }
    },
  );

  // WS /ws/term/:ptyId — one daemon connection per browser socket.
  // ?replay=0 → attach WITHOUT the raw ring-buffer replay: the client fetches
  // a width-correct capture-pane snapshot via /history instead (raw bytes
  // recorded at other widths are what garbled reattaches).
  f.get<{ Params: { ptyId: string }; Querystring: { replay?: string } }>(
    '/ws/term/:ptyId',
    { websocket: true },
    async (socket: WebSocket, req) => {
      const { ptyId } = req.params as { ptyId: string };
      const wantReplay = (req.query as { replay?: string }).replay !== '0';

      // EXIT-FRAME SEMANTICS: {t:'exit'} means THE PTY DIED — the client
      // permanently stops reconnecting on it (ws-term sawExit). Transport
      // failures (daemon unreachable, attach timeout under a grid-mount burst
      // of N concurrent attaches, daemon connection drop) must close BARE so
      // the client's reconnect/backoff path retries against a live PTY.
      let daemon: DaemonConnection;
      try {
        // dial() bounds connect + hello with a 1500ms timeout and cleans up on
        // failure, so a daemon that accepts the socket but never replies can't
        // hang this WS connection open forever.
        daemon = await (deps.dialFn ?? dial)();
      } catch {
        socket.close(); // transport — no exit frame
        return;
      }

      // The daemon BROADCASTS events to every connection — filter to our ptyId,
      // else another PTY's output bleeds into this terminal.
      // Data frames COALESCE within a tick: a fast-printing session (build/log
      // spew) otherwise becomes a flood of tiny JSON-escaped WS frames, each with
      // its own frame + escaping overhead. One concatenated frame per tick is
      // byte-identical on the client (xterm writes chunks in order regardless).
      let pending = '';
      let flushScheduled = false;
      const flush = () => {
        flushScheduled = false;
        if (!pending) return;
        const data = pending;
        pending = '';
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ t: 'out', data }));
      };
      daemon.onEvent((e) => {
        if (e.ptyId !== ptyId) return;
        if (socket.readyState !== socket.OPEN) return;
        if (e.event === 'data') {
          pending += e.data;
          if (!flushScheduled) {
            flushScheduled = true;
            setImmediate(flush);
          }
        } else if (e.event === 'exit') {
          flush(); // buffered output must precede the exit frame
          socket.send(JSON.stringify({ t: 'exit', code: e.code }));
        }
      });
      daemon.onClose(() => {
        // Daemon connection dropped (daemon restart) — the PTY may well still
        // be alive (tmux tier). Transport: close bare, let the client retry.
        if (socket.readyState === socket.OPEN) socket.close();
      });

      // Tell the browser the PTY's CURRENT geometry before the scrollback
      // replay: if the pane's fitted size differs, it resets + re-sizes for a
      // clean tmux redraw instead of painting replayed lines at the wrong width.
      try {
        const { ptys } = await withTimeout(daemon.list(), 1500, 'daemon list timed out');
        const me = ptys.find((p) => p.ptyId === ptyId) as { cols?: number; rows?: number } | undefined;
        if (me?.cols && me?.rows && socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify({ t: 'size', cols: me.cols, rows: me.rows }));
        }
      } catch {
        /* geometry is best-effort — attach still works without it */
      }

      // Attach subscribes this connection + replays scrollback to it alone.
      // Bounded so a non-responsive daemon can't hang the handler.
      try {
        await withTimeout(daemon.attach(ptyId, wantReplay), 1500, 'daemon attach timed out');
      } catch (err) {
        // Timeout = transport (a busy daemon replaying N scrollbacks) — close
        // bare, client retries. Anything else is the daemon REJECTING the
        // attach (unknown/dead ptyId) — that PTY is genuinely gone: send exit.
        if (!String(err).includes('timed out')) {
          try {
            socket.send(JSON.stringify({ t: 'exit', code: -1 }));
          } catch {
            /* ignore */
          }
        }
        socket.close();
        daemon.close();
        return;
      }

      socket.on('message', (raw: Buffer) => {
        let msg: { t?: string; data?: string; cols?: number; rows?: number };
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.t === 'in' && typeof msg.data === 'string') {
          daemon.write(ptyId, msg.data).catch(() => {});
        } else if (msg.t === 'resize' && msg.cols && msg.rows) {
          daemon.resize(ptyId, msg.cols, msg.rows).catch(() => {});
        }
      });

      socket.on('close', () => daemon.close());
    },
  );
}
