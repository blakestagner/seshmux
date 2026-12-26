import { join } from 'node:path';
import Fastify from 'fastify';
import next from 'next';
import { createWebLogin } from './lib/web-login';
import { guardWeb } from './lib/web-guard';
import { loginSocketPath, startLoginListener } from './lib/login-socket';
import { isLoopback, validateBindHost, displayHost } from '../bin/lib/host.js';
import { configDir, dial, withTimeout } from './daemon-client';
import { readEntries, removeByPtyId } from './lib/live-ledger';
import { createHarvester, type Harvester } from './lib/memory/harvest';
import { getProviders } from './lib/providers/types';
import { onRouteError } from './lib/route-errors';

// F-new(a): on a clean server shutdown, drop ledger entries the daemon reports as
// dead/exited right now, so a session that finished while the server was down can't
// be resurrected next boot. Best-effort + time-bounded — it races the 250ms restart
// flush window and must never delay the choreography; ledger writes are serialized,
// so a partial sync is still consistent. Daemon unreachable → leave the ledger alone.
async function syncLedgerAtShutdown(): Promise<void> {
  try {
    const conn = await dial();
    try {
      const { ptys } = await withTimeout(conn.list(), 500, 'list timed out');
      const entries = await readEntries();
      for (const en of entries) {
        if (en.endedAt) continue; // interrupted: the next start restores it
        const hit = en.tmuxName
          ? ptys.find((p) => p.tmuxName === en.tmuxName)
          : ptys.find((p) => p.ptyId === en.ptyId);
        if (hit && !hit.alive) await removeByPtyId(en.ptyId);
      }
    } finally {
      conn.close();
    }
  } catch {
    /* daemon unreachable — leave the ledger alone */
  }
}

export async function startServer({ port = 4700, host, dev = false }: { port?: number; host?: string; dev?: boolean } = {}) {
  // Resolve + validate the bind host here (not only in the entry points) so BOTH
  // the prod bundle (scripts/entry-server.ts) and dev `tsx server/index.ts` honor
  // SESHMUX_HOST without each re-implementing the security rule. Default loopback;
  // validateBindHost throws on 0.0.0.0/:: or a non-IP (see bin/lib/host.js).
  const bindHost = validateBindHost(host ?? process.env.SESHMUX_HOST ?? '127.0.0.1');
  // Safety net: one missed rejection anywhere (a fire-and-forget `.then` body
  // throwing, a watcher callback rejecting) must not take down the whole control
  // plane — PTYs survive in the daemon, but every open UI dies with the server.
  // Log-and-continue is the deliberate choice: this server is stateless and
  // local-only, so a crashed request is strictly worse than a logged one.
  if (process.listenerCount('unhandledRejection') === 0) {
    process.on('unhandledRejection', (reason) => {
      console.error('[seshmux] unhandled rejection:', reason);
    });
  }
  const app = next({ dev });
  await app.prepare();
  const handle = app.getRequestHandler();

  const f = Fastify();
  f.setErrorHandler(onRouteError);
  await f.register(import('@fastify/websocket'));

  // Security boundary (Task 6.5). Must come before every route. The hub does not exist yet.
  const login = await createWebLogin({ port, file: join(configDir(), `web-sessions-${port}.json`) });
  let announce: (at: number) => void = () => {};
  const flags = [
    ...(port === (dev ? 4800 : 4700) ? [] : ['--port', port]),
    ...(isLoopback(bindHost) ? [] : ['--host', bindHost]),
  ].join(' ');
  const loginCommand = (dev ? 'npm run login' : 'seshmux login') + (flags && (dev ? ' -- ' : ' ') + flags);
  guardWeb(f, {
    port,
    host: bindHost,
    login,
    command: loginCommand,
    onSignIn: (at) => {
      console.log(`[seshmux] a new browser signed in at ${new Date(at).toLocaleTimeString()}`);
      announce(at);
    },
  });

  f.get('/api/health', async () => ({
    ok: true,
    version: process.env.npm_package_version,
  }));

  // Events hub (Task 15/16): owns needs-input status, ctx/session watch fan-out,
  // and the monitor daemon connection. One per server process.
  const { createEventsHub } = await import('./events-hub');
  // Assigned once config has been read, below. The hub is created first (the WS route
  // needs it), so the harvest hook is bound through this closure rather than by value.
  let harvester: Harvester | null = null;
  const hub = await createEventsHub({
    onSessionActivity: (provider, projectId, sessionId) =>
      harvester?.onSessionTouched(provider, projectId, sessionId),
  });
  announce = (at) => hub.emit({ event: 'signed-in', at });
  // Let the shared session-start machinery attach the monitor on every spawn.
  const { setSpawnListener, startSession } = await import('./session-start');
  setSpawnListener((ptyId) => hub.trackPty(ptyId));

  // Startup auto-restore: re-spawn interrupted sessions the daemon no longer owns.
  // Fire-and-forget so listen() is never delayed — restore only needs the daemon +
  // providers, not Fastify, so it runs concurrently with route registration below.
  // MUST come AFTER setSpawnListener so restored spawns get monitor tracking
  // (startSession calls onSpawned). A restored PTY racing the client's first
  // rehydrate getLive() is harmless — the session just appears on the next reload.
  const restored = import('./lib/restore')
    .then(async ({ reconcile }) => {
      const n = await reconcile();
      if (n > 0) hub.latchRestored(n);
    })
    .catch((e) => console.error('[seshmux] restore reconcile failed:', e));

  // Status hooks the user installed with an older seshmux still run that version's script.
  void getProviders()
    .then((all) => Promise.all(all.map((p) => p.statusHooks?.refreshHookScript())))
    .catch((e) => console.error('[seshmux] status hook script not updated:', e));

  // Events WS — one connection per browser, multiplexes status/ctx/session/*.
  // Guarded by the auth hook (it's under /ws/). Replay-on-connect handled in hub.
  f.get('/ws/events', { websocket: true }, (socket) => {
    hub.addClient(socket);
  });

  // MCP approval listener (16.7): the mcp-bridge process connects over
  // <configDir>/approval.sock per request; we bind onRequest to the hub so the
  // UI gets an {event:'approval'} toast and its reply resolves the call. The
  // listener owns the 120s deadline (fail-closed → deny). Non-fatal if it can't
  // bind — bridge calls then fail-closed (deny), which is the safe default.
  try {
    const { startApprovalListener } = await import('./lib/bridge/approval-socket');
    const { join } = await import('node:path');
    const os = await import('node:os');
    const configDir = process.env.SESHMUX_CONFIG_DIR || join(os.homedir(), '.config', 'seshmux');
    await startApprovalListener({
      socketPath: join(configDir, 'approval.sock'),
      onRequest: (info) => hub.requestApproval(info),
    });
  } catch (e) {
    console.error('[seshmux] approval listener unavailable:', (e as Error).message);
  }

  // MCP wait_for_status listener (Spec 5): the mcp-bridge process (separate
  // process from the hub — see wait-socket.ts) connects over
  // <configDir>/wait.sock per request. onRequest resolves {project, session} to
  // a live ptyId (same repo-resolution + cwd-match as REST /api/bridge/wait)
  // then calls hub.waitForStatus, which is already fail-safe (never throws,
  // resolves 'timeout' at its own cap). Non-fatal if it can't bind — the MCP
  // wait tool's own client-side backstop degrades to a timeout result.
  try {
    const { startWaitListener } = await import('./lib/bridge/wait-socket');
    const { defaultResolveRepo, defaultListLivePtys } = await import('./routes/bridge');
    const { join } = await import('node:path');
    const os = await import('node:os');
    const configDir = process.env.SESHMUX_CONFIG_DIR || join(os.homedir(), '.config', 'seshmux');
    await startWaitListener({
      socketPath: join(configDir, 'wait.sock'),
      onRequest: async (req) => {
        const repo = await defaultResolveRepo(req.project);
        if (!repo) return { status: 'timeout', error: 'project not found' };
        const live = await defaultListLivePtys();
        const hit = live.find((p) => p.cwd === repo);
        if (!hit) return { status: 'timeout', error: 'no live session found for this project' };
        return hub.waitForStatus(hit.ptyId, req.status, req.timeoutSec);
      },
    });
  } catch (e) {
    console.error('[seshmux] wait listener unavailable:', (e as Error).message);
  }

  // Test hook (Task 18 gate): SIGUSR2 triggers the SAME session-safe restart
  // choreography as a real update — broadcast server-restarting, flush, exit 75 —
  // WITHOUT running npm. Lets the update-safety gate exercise the real bin
  // relaunch loop + ws reconnect without a published package.
  process.on('SIGUSR2', () => {
    hub.broadcastRestarting();
    void syncLedgerAtShutdown();
    setTimeout(() => process.exit(75), 250);
  });

  // REST API (Task 7) — all guarded by the onRequest auth hook above.
  await f.register((await import('./routes/projects')).default);
  // Read config ONCE at boot for the transcript LRU size (never on the hot path).
  const { readConfig } = await import('./routes/config');
  const bootConfig = await readConfig().catch(() => null);
  // Agent memory: harvesting is on unless explicitly disabled. It is cheap (a bounded
  // forward read at the pauses between turns) and a memory store that was never filled is
  // the one failure mode the feature cannot recover from later.
  const memorySettings = (bootConfig?.settings ?? {}) as Record<string, unknown>;
  const memoryEnabled = memorySettings.memoryEnabled !== false;
  // 'when a session ends' is the only mode that spends anything automatically, so it is
  // opt-in and checked explicitly rather than by truthiness on a free-form setting.
  const autoDistill = memorySettings.memoryDistillMode === 'when a session ends';
  harvester = memoryEnabled
    ? createHarvester({
        providers: getProviders,
        log: (msg, err) => err && console.error('[memory] ' + msg, err),
        onSessionComplete: autoDistill
          ? (target) => {
              // Detached: distillation runs headless agent calls and must never hold up
              // the harvest queue, let alone the watch fan-out it hangs off.
              void (async () => {
                try {
                  const { distillSession } = await import('./lib/memory/distill');
                  const provider = (await getProviders()).find((pr) => pr.id === target.provider);
                  if (!provider) return;
                  await distillSession({
                    provider,
                    sessionId: target.session.id,
                    projectId: target.session.projectId,
                    repo: target.repo,
                    branch: target.session.branch,
                  });
                  hub.emit({ event: 'memory', projectId: target.session.projectId });
                } catch (err) {
                  console.error('[memory] auto-distill failed:', err);
                }
              })();
            }
          : undefined,
      })
    : null;
  if (harvester) {
    // Bounded pass over recent sessions so memory is not empty on first run. Detached and
    // swallowed: a slow or failing backfill must not delay the server coming up.
    void harvester.backfill().catch((err) => console.error('[memory] backfill failed:', err));
  }
  const rawCacheSize = bootConfig?.settings?.transcriptCacheSize;
  const transcriptCacheSize = typeof rawCacheSize === 'number' && rawCacheSize > 0 ? rawCacheSize : 10;
  await f.register((await import('./routes/transcript')).default, { cacheSize: transcriptCacheSize });
  await f.register((await import('./routes/prs')).default);
  await f.register((await import('./routes/search')).default);
  await f.register((await import('./routes/archived-sessions')).default);
  await f.register((await import('./routes/env')).default);
  await f.register((await import('./routes/usage')).default);
  await f.register((await import('./routes/config')).default);
  await f.register((await import('./routes/customizations')).default);
  await f.register((await import('./routes/marketplace')).default);
  // Status-hook install (Spec 2 — Settings "Deep agent integration" toggle).
  await f.register((await import('./routes/hooks')).default);

  // Terminal bridge (Task 13): WS /ws/term/:ptyId + POST /api/sessions/start
  // + GET /api/sessions/live. Also guarded by the auth hook.
  // getStatusExplain (Spec 6): GET /api/term/:ptyId/status-explain reads the
  // hub's latest classify evidence — injected like bridge's startSession.
  await f.register((await import('./routes/term')).default, {
    getStatusExplain: (ptyId: string) => hub.getStatusExplain(ptyId),
  });

  // Scratch terminals (scratch-terminal Spec): POST/DELETE /api/term/scratch.
  // Sweep orphaned scratch shells BEFORE the route can serve a getLive() — so a
  // browser rehydrating right after boot never re-attaches a shell whose owner is
  // already gone. Never throws (mirrors workspaces.reconcile().catch()).
  await (await import('./lib/scratch')).sweepOrphanScratch().catch(() => {});
  await f.register((await import('./routes/scratch-term')).default);

  // Workspaces (v1.x Spec 1): one-click isolated git worktree + branch per
  // session. Boot reconcile first (crash between `git worktree add` and the
  // json write, or vice versa, can orphan either side) so the rail never
  // shows a ghost workspace.
  await (await import('./lib/workspaces')).reconcile().catch(() => {});
  await f.register((await import('./routes/workspaces')).default);

  // Read-only branch line stats (+N/-N chip + changes panel).
  await f.register((await import('./routes/git')).default);

  // Embedded browser panel: what's listening for this session, what would start
  // it, and whether a URL will render in an iframe. Separate from /api/git/ports
  // on purpose — different source of truth, different platform story.
  await f.register((await import('./routes/preview')).default);

  // Teams v1 (Task 3): template CRUD + team start via the SHARED startSession.
  // onTeamWatch (Task 4): first /api/teams/members request for a team arms the
  // hub's lazy config.json watch → live {event:'team'} pushes for the roster panel.
  await f.register((await import('./routes/teams')).default, {
    onTeamWatch: (teamName: string, leadSessionId: string, configPath: string) =>
      hub.watchTeam(teamName, leadSessionId, configPath),
  });

  // Agent bridge (Task 16.5+): handoff / review / plan-off. Its spawn seam binds
  // to the SHARED startSession (opts shape already matches — bridge passes the
  // linkSrc OBJECT, startSession flattens it into tabMeta).
  // waitForStatus (Spec 5): the REST /api/bridge/wait route runs in THIS process
  // (same as the hub), so it calls hub.waitForStatus directly — no socket needed
  // here (only the MCP tool, a separate process, needs the wait-socket below).
  await f.register((await import('./routes/bridge')).default, {
    startSession: (opts) => startSession({ ...opts, mode: 'new' }),
    waitForStatus: (ptyId, status, timeoutSec) => hub.waitForStatus(ptyId, status, timeoutSec),
  });
  // Scratchpad (16.6): opening a scratchpad tab starts a file watch on its
  // .seshmux/handoff.md so either agent's write pushes {event:'scratchpad'}.
  await f.register((await import('./routes/scratchpad')).default, {
    onOpen: (projectId: string, repo: string) => hub.watchScratchpad(projectId, repo),
  });
  // Agent memory. Mutations ping {event:'memory'} so the panel and the statusbar
  // dropdown refresh; the same event also carries an agent's `remember`, which lands
  // from the mcp-bridge process and is only visible to us through the store watcher.
  await f.register((await import('./routes/memory')).default, {
    // Arm the store watcher as soon as anything LOOKS at memory. The write it exists to
    // notice — an agent's `remember` — comes from the mcp-bridge process and never reaches
    // these routes, so arming on mutation alone meant it was never armed in time.
    onOpen: () => hub.watchMemory(),
    onChanged: (projectId?: string) => {
      hub.watchMemory();
      hub.emit(projectId ? { event: 'memory', projectId } : { event: 'memory' });
    },
    // Borrow the harvester's serial queue so a compaction cannot rewrite shards from a
    // snapshot while a harvest is appending to them.
    serialize: harvester ? <T,>(fn: () => Promise<T>) => harvester!.runExclusive(fn) : undefined,
  });
  // Custom session names (issue #63): seshmux-owned metadata, never the transcript.
  // A rename pings {event:'session-name'} so every open tab/rail/card relabels live.
  await f.register((await import('./routes/session-names')).default, {
    onChanged: (change: import('./routes/session-names').SessionNameChange) =>
      hub.emit({ event: 'session-name', ...change }),
  });
  // Saved tasks on the project boards, their review loop, and the lead agent's tools.
  const { default: taskRoutes, parseTask } = await import('./routes/tasks');
  const { defaultListLivePtys, defaultResolveRepo } = await import('./routes/bridge');
  const { createStarter } = await import('./lib/task-start');
  const { defaultWrite } = await import('./lib/task-agents');
  const { createReviewer } = await import('./lib/review');
  const agentDeps = {
    listLivePtys: defaultListLivePtys,
    write: defaultWrite,
    statusOf: (ptyId: string) => hub.getStatusExplain(ptyId)?.status,
    onChanged: () => hub.emit({ event: 'tasks' }),
    whyNot: (): string | null => sole.whyNot(),
  };
  const { activeRun } = await import('./lib/runs');
  const { createRunEngine } = await import('./lib/run-engine');
  const { agentLimit } = await import('./lib/agent-slots');
  const { listLeads, leadContext } = await import('./lib/leads');
  const starter = createStarter({ ...agentDeps, resolveRepo: defaultResolveRepo, activeRun });
  const reviewer = createReviewer({ ...agentDeps, activeRun, onMerged: () => void starter.advance() });
  const engine = createRunEngine({
    ...agentDeps,
    resolveRepo: defaultResolveRepo,
    startTask: (id) => starter.start(id, true),
    onMerged: () => void starter.advance(),
    agentLimit: async () => agentLimit((await readConfig()).settings),
    leadContext,
    leadPty: async (projectId) => {
      const lead = (await listLeads()).find((l) => l.projectId === projectId);
      if (!lead) return null;
      const [entries, live] = await Promise.all([readEntries(), defaultListLivePtys()]);
      const at = entries.find((e) => !e.endedAt && e.sessionId === lead.sessionId && live.some((p) => p.ptyId === e.ptyId));
      return at ? { ptyId: at.ptyId, token: lead.token } : null;
    },
  });
  await f.register(taskRoutes, {
    onChanged: agentDeps.onChanged,
    statusOf: agentDeps.statusOf,
    reviewer,
    starter,
    isStarting: starter.isStarting,
    activeRun,
    whyNot: agentDeps.whyNot,
    onPlanApproved: async (projectId: string) => void (await engine.startRun(projectId)),
  });
  await f.register((await import('./routes/runs')).default, { engine, onChanged: agentDeps.onChanged });
  // Agents go idle, close and write reports without telling anyone, so runs look for that. Queued
  // tasks too: another server on this config folder can change them.
  const lookAgain = () => {
    void engine.tick();
    void starter.advance();
  };
  const { createLeadTools } = await import('./lib/lead-tools');
  const { createSoleServer } = await import('./lib/sole-server');
  const sole = createSoleServer({
    socketPath: join(configDir(), 'lead.sock'),
    // Or an agent could be started again while its old session is being reopened.
    ready: withTimeout(restored, 60_000, 'restoring takes too long'),
    onOwned: () => {
      // Another server may have opened agents that this one never looked at: without a status they
      // would count as working for ever. Those it knows already are left alone.
      void defaultListLivePtys().then((ptys) => ptys.forEach((p) => hub.trackPty(p.ptyId)));
      lookAgain();
    },
    onRequest: createLeadTools({
      ...agentDeps,
      isStarting: starter.isStarting,
      parseTask,
      resolveRepo: defaultResolveRepo,
      review: (task) => reviewer.start(task),
      reviewing: (id) => reviewer.phaseOf(id),
      activeRun,
      decide: (projectId, decision) => engine.decide(projectId, decision),
      leadTooOld: (projectId) => engine.leadTooOld(projectId),
      lastMessage: async (task, ptyId) => {
        const sessionId = (await readEntries()).find((e) => !e.endedAt && e.ptyId === ptyId)?.sessionId;
        const provider = (await getProviders()).find((p) => p.id === task.provider);
        if (!sessionId || !provider) return undefined;
        const items = await provider.activity(task.projectId, sessionId);
        return items.filter((i) => i.kind === 'message').pop()?.text;
      },
    }),
  });
  const runTimer = setInterval(lookAgain, 5000);
  f.addHook('onClose', async () => {
    clearInterval(runTimer);
    sole.close();
  });
  // Read-only subagent-transcript viewer. onOpen starts the lazy per-session chokidar
  // watch → {event:'subagents'} pings drive live-refetch.
  await f.register((await import('./routes/subagents')).default, {
    onOpen: (projectId: string, sessionId: string) => hub.watchSubagents(projectId, sessionId),
  });
  // macOS notification relay (osascript can't run client-side). Darwin-only,
  // config-gated. Feeds the Toast's native-notification path (Task 15).
  await f.register((await import('./routes/notify')).default);
  // MCP approval reply (16.7): the UI POSTs {approved} here to resolve a pending
  // hub.requestApproval(). The approval LISTENER (lead-data's socket lib) binds
  // hub.requestApproval as its onRequest — wired below once that lib lands.
  await f.register((await import('./routes/approval')).default, {
    resolveApproval: (requestId: string, approved: boolean) => hub.resolveApproval(requestId, approved),
  });
  // Update (Task 18): after a successful `npm i -g`, run the SERVER-ONLY restart
  // choreography — broadcast server-restarting, let the frame flush, exit 75.
  // bin/seshmux.js's relaunch loop respawns the new version; the daemon + PTYs
  // are untouched (update-safety invariant).
  await f.register((await import('./routes/update')).default, {
    onApplied: async () => {
      hub.broadcastRestarting();
      void syncLedgerAtShutdown();
      // Flush the ws frame + the HTTP response, then exit for the relaunch loop.
      setTimeout(() => process.exit(75), 250);
    },
  });

  // Next passthrough via NotFoundHandler — NOT a '/*' catch-all ('/*' is invalid
  // find-my-way syntax and a wildcard route fights @fastify/websocket registration order).
  // WS upgrades for non-/ws/ paths (dev HMR at /_next/webpack-hmr) land here too via
  // @fastify/websocket's router dispatch. Handing those to Next's REQUEST handler
  // double-writes the socket (101 + HMR frames, then a raw 404 page) → browser
  // "Invalid frame header". Route them to Next's UPGRADE handler instead.
  // ponytail: head bytes buffered by @fastify/websocket are behind a private symbol;
  // an empty head is correct for browser handshakes.
  const nextUpgrade = app.getUpgradeHandler();
  f.setNotFoundHandler((req, reply) => {
    reply.hijack();
    // Chrome groups pages by site and ignores the port, so a busy localhost:3000 in the preview
    // panel would share this page's thread and freeze every terminal. This asks for our own process.
    reply.raw.setHeader('Origin-Agent-Cluster', '?1');
    if ((req.raw.headers.upgrade ?? '').toLowerCase() === 'websocket') {
      nextUpgrade(req.raw, req.raw.socket, Buffer.alloc(0));
      return;
    }
    handle(req.raw, reply.raw);
  });

  let loginListener: { close(): Promise<void> } | undefined;
  f.addHook('onClose', () => loginListener?.close());
  await f.listen({ port, host: bindHost });

  // How bin/seshmux.js gets a login link. Without this socket the link below is the only way in.
  try {
    loginListener = await startLoginListener(loginSocketPath(configDir(), port), login.newCode);
  } catch (e) {
    console.error('[seshmux] login socket unavailable:', (e as Error).message);
  }
  if (!loginListener || (dev && !login.hasSessions())) {
    const url = `http://${displayHost(bindHost)}:${port}/login?k=${login.newCode()}`;
    console.log(`\n[seshmux] SIGN IN (works once, for 60 seconds): ${url}\n[seshmux] Later: ${loginCommand}\n`);
  } else if (dev) {
    console.log(`[seshmux] signed-in browsers stay signed in. For another one: ${loginCommand}`);
  }
  return f;
}

// Allow direct execution: `tsx server/index.ts` (dev spike) or compiled JS in prod.
// argv[1] is an OS-native path — on win32 that's backslash-separated, so compare
// against a slash-normalized copy or this never matches and the server silently
// exits 0 without listening. Normalizing is a no-op for posix separators.
const entryPath = (process.argv[1] ?? '').replace(/\\/g, '/');
const isMain = entryPath.endsWith('server/index.ts') || entryPath.endsWith('server/index.js');
if (isMain) {
  // Direct `tsx server/index.ts` runs: a user Ctrl-C (SIGINT) / SIGTERM syncs the
  // ledger before exiting, without changing the conventional exit codes. The
  // supervised path (bin/seshmux.js) is covered by SIGUSR2/onApplied above.
  // Preview proxies are plain http listeners owned by this process; left open
  // they would hold the event loop and keep a "stopped" server alive.
  const closeProxies = async () => {
    (await import('./lib/preview-proxy')).stopAllProxies();
  };
  process.once('SIGINT', () => {
    void closeProxies().finally(() => syncLedgerAtShutdown().finally(() => process.exit(130)));
  });
  process.once('SIGTERM', () => {
    void closeProxies().finally(() => syncLedgerAtShutdown().finally(() => process.exit(143)));
  });
  const dev = process.env.NODE_ENV !== 'production';
  const port = Number(process.env.PORT) || 4700;
  const host = validateBindHost(process.env.SESHMUX_HOST ?? '127.0.0.1');
  startServer({ port, host, dev }).then(() => {
    console.log(`[seshmux] server on http://${displayHost(host)}:${port} (dev=${dev})`);
  });
}
