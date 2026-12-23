// Thin typed fetch helpers for the REST API (Task 7). Relative paths only —
// server and client share an origin, so no base URL config needed.
import type {
  Project,
  SessionMeta,
  Config,
  ProviderId,
  CustomizationItem,
  SubagentNode,
  SubagentDetail,
  PrRef,
} from './types';
import type { RunRole, RunSpec } from './run-plan';
import type { Run } from './runs';
import { dismissalKey } from './store';
import { addDismissed, removeDismissed } from './dismissed';

// Per-process auth token embedded in the served HTML (Task 6.5). Sent on every /api/*
// call; the server 401s without it. WS clients read the same global for their query param.
declare global {
  interface Window {
    __SESHMUX_TOKEN?: string;
    __SESHMUX_VERSION?: string; // of the server that served this page; empty on a dev server
  }
}

function authToken(): string {
  return typeof window !== 'undefined' ? window.__SESHMUX_TOKEN ?? '' : '';
}

// A 401 means the token baked into THIS page's HTML is no longer the server's:
// the server process restarted and minted a new one (every server/ save does
// that under `tsx watch`). The page can only get the new token by re-fetching
// its HTML, so reload once — otherwise the tab looks alive while every request
// and every websocket silently fails.
//
// Once per page load, tracked in sessionStorage: if the reload lands and STILL
// 401s, the error surfaces normally instead of looping. Any successful request
// clears the latch, so a later rotation can self-heal again.
const RELOAD_LATCH = 'seshmux-reloaded-for-token';

function recoverFromStaleToken(): void {
  if (typeof window === 'undefined') return;
  if (sessionStorage.getItem(RELOAD_LATCH)) return; // already tried — don't loop
  sessionStorage.setItem(RELOAD_LATCH, '1');
  window.location.reload();
}

const servedPage = () => fetch('/', { cache: 'no-store' }).then((r) => r.text()).catch(() => '');

/** Whether the server now runs another version than the one this page came from. */
export async function isOutdated(): Promise<boolean> {
  if (!window.__SESHMUX_VERSION) return false;
  const found = /window\.__SESHMUX_VERSION="([^"]+)"/.exec(await servedPage());
  return !!found && found[1] !== window.__SESHMUX_VERSION;
}

/** Takes the new token from a freshly served page, as a reload would. For while a dialog is open:
 *  a reload would lose what was typed in it. False = there is no newer one. */
async function renewToken(): Promise<boolean> {
  if (typeof document === 'undefined' || !document.querySelector('[role="dialog"]')) return false;
  const found = /window\.__SESHMUX_TOKEN=("[^"]+")/.exec(await servedPage());
  if (!found) return false;
  const token = JSON.parse(found[1]) as string;
  if (token === authToken()) return false;
  window.__SESHMUX_TOKEN = token;
  return true;
}

export const CONNECTION_LOST = 'The connection to seshmux was lost, so this may not have worked';

/** No answer from the server at all. What was sent may have arrived. */
export class ConnectionLost extends Error {
  constructor() {
    super(CONNECTION_LOST);
  }
}

async function req<T>(path: string, init?: RequestInit, renewed = false): Promise<T> {
  const token = authToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      // Only claim a JSON body when one exists — Fastify 400s an
      // application/json request whose body is empty (body-less POSTs).
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      'x-seshmux-token': token,
      ...init?.headers,
    },
  }).catch((e: unknown) => {
    throw e instanceof TypeError ? new ConnectionLost() : e; // "Failed to fetch"
  });
  if (!res.ok) {
    if (res.status === 401) {
      // Refused before it did anything, so it can be sent again. Another request may have renewed it.
      if (!renewed && (token !== authToken() || (await renewToken()))) return req(path, init, true);
      recoverFromStaleToken();
    }
    // Surface the server's {error} message when present — callers show it to the user.
    const body = await res.json().catch(() => null);
    const msg = body && typeof body.error === 'string' ? body.error : `${path} -> ${res.status}`;
    // `status` lets a caller tell a permanent 4xx from a retryable failure.
    throw Object.assign(new Error(msg), { status: res.status });
  }
  // Only when actually set — this runs on every poll, and sessionStorage
  // writes are synchronous.
  if (typeof window !== 'undefined' && sessionStorage.getItem(RELOAD_LATCH)) {
    sessionStorage.removeItem(RELOAD_LATCH);
  }
  return res.json() as Promise<T>;
}

export { authToken };

export function getProjects(): Promise<Project[]> {
  return req('/api/projects');
}

/** Default location for the new-project dialog + native-picker availability. */
export function getHomeDir(): Promise<{ home: string; picker: boolean }> {
  return req('/api/projects/home');
}

/**
 * Open the OS folder chooser. Runs on the machine hosting seshmux, which for a
 * local-first app is yours. `path: null` = cancelled (a normal outcome).
 */
export function pickFolder(startIn?: string): Promise<{ path: string | null }> {
  return req('/api/projects/pick', { method: 'POST', body: JSON.stringify({ startIn }) });
}

/**
 * Create (or adopt) <parent>/<name> so a session can be started in it. seshmux
 * has no project registry — a project IS a cwd an agent has run in — so this
 * only makes the directory; the caller starts the session.
 */
export function createProjectFolder(parent: string, name: string): Promise<{ path: string; existed: boolean }> {
  return req('/api/projects/create', { method: 'POST', body: JSON.stringify({ parent, name }) });
}

/**
 * Resolve an EXISTING folder (~ expanded, made absolute) so a session can be
 * started in it. Rejects when the path is not an existing directory — unlike
 * createProjectFolder, this never creates anything.
 */
export function openProjectFolder(path: string): Promise<{ path: string }> {
  return req('/api/projects/open', { method: 'POST', body: JSON.stringify({ path }) });
}

/** Deep width-correct scrollback for a live PTY (tmux capture-pane via the
 *  daemon's additive history RPC). A daemon predating the method answers
 *  200 + { supported: false } (not an error — see routes/term.ts); callers
 *  degrade to the ring buffer. Throws only on real failures. */
export function getTermHistory(ptyId: string, lines = 2000): Promise<{ supported: boolean; data: string }> {
  return req(`/api/term/${encodeURIComponent(ptyId)}/history?lines=${lines}`);
}

export function getSessions(
  projectId: string,
  opts?: { before?: number; limit?: number; q?: string; archived?: 'exclude' | 'only' },
): Promise<SessionMeta[]> {
  const qs = new URLSearchParams();
  if (opts?.before != null) qs.set('before', String(opts.before));
  if (opts?.limit != null) qs.set('limit', String(opts.limit));
  if (opts?.q) qs.set('q', opts.q);
  if (opts?.archived) qs.set('archived', opts.archived);
  const suffix = qs.toString() ? `?${qs}` : '';
  return req(`/api/projects/${projectId}/sessions${suffix}`);
}

// Per-session archive (server/routes/archived-sessions.ts). Never touches a transcript.
export type ArchivedSession = { provider: ProviderId; sessionId: string; projectId: string; archivedAt: number };

export function getArchivedSessions(): Promise<ArchivedSession[]> {
  return req('/api/sessions/archived');
}

export function putArchivedSession(
  s: { provider: ProviderId; sessionId: string; projectId: string },
  archived: boolean,
): Promise<ArchivedSession[]> {
  return req('/api/sessions/archived', { method: 'PUT', body: JSON.stringify({ ...s, archived }) });
}

export type Msg = { role: 'user' | 'assistant'; text: string; tools: { name: string; input: string; output: string }[]; ts: number };
export type Ctx = { tokens: number; window: number; pct: number; model: string } | null;

// The route returns `meta` (the owning SessionMeta) alongside msgs/ctx — the URL
// carries no provider, so the server resolves it and hands back the full meta
// for the transcript header (title/branch/provider chips).
export function getTranscript(
  projectId: string,
  sessionId: string,
): Promise<{ msgs: Msg[]; ctx: Ctx; meta: SessionMeta; truncated?: boolean }> {
  return req(`/api/transcript/${projectId}/${sessionId}`);
}

export type ActivityItem = { kind: 'thinking' | 'message' | 'tool'; text: string; ts: number };

/** Recent thoughts / messages / tool calls, oldest first. */
export function getActivity(
  provider: ProviderId,
  projectId: string,
  sessionId: string,
): Promise<{ items: ActivityItem[] }> {
  return req(`/api/activity/${provider}/${projectId}/${sessionId}`);
}

export type SearchHit = { project: string; provider: ProviderId; sessionId: string; title: string; snippet: string; ts: number };

export function search(q: string): Promise<SearchHit[]> {
  return req(`/api/search?q=${encodeURIComponent(q)}`);
}

export function getEnv(): Promise<unknown> {
  return req('/api/env');
}

// Per-provider argv preview + capability flag for the New-session modal (hard rule 3 — the
// UI never hardcodes binary names/flags; the server derives this from provider.commands).
// Separate typed getter (rather than tightening getEnv's return) so the two existing
// getEnv() call sites — each casting to their OWN narrower local EnvResponse shape — don't
// have to widen their casts for a field they don't use.
export type CommandPreview = { fresh: string; continue: string; plan?: string; hasPlan: boolean };

export function getEnvCommands(): Promise<Record<ProviderId, CommandPreview>> {
  return req('/api/env').then((e) => (e as { commands?: Record<ProviderId, CommandPreview> }).commands ?? ({} as Record<ProviderId, CommandPreview>));
}

// Task 5 Step 1b: per-provider claude-swarm teammate backend — the Teams entry
// points gate on this (only 'tmux'/'iterm2' produce attachable member jsonls).
export function getEnvTeams(): Promise<Partial<Record<ProviderId, { teammateMode: string | null }>>> {
  return req('/api/env').then(
    (e) => (e as { teams?: Partial<Record<ProviderId, { teammateMode: string | null }>> }).teams ?? {},
  );
}

export function getUsage(days = 30): Promise<unknown> {
  return req(`/api/usage?days=${days}`);
}

// Plan rate limits, normalised across providers — `windowMinutes` is the semantic value
// (300 = 5h, 10080 = weekly); the label is the UI's business.
export type UsageMeter = {
  windowMinutes: number;
  pct: number;
  resetsAt: string | null;
  scope?: 'opus';
};
export type ProviderLimits = {
  provider: ProviderId;
  meters: UsageMeter[];
  /** Present only for snapshot sources (Codex) — absent means a live reading. */
  capturedAt?: string;
};

// An empty array = nothing to show (not signed in, API-key auth, offline, provider absent).
export function getUsageLimits(): Promise<{ providers: ProviderLimits[] }> {
  return req('/api/usage/limits');
}

export function getConfig(): Promise<Config> {
  return req('/api/config');
}

export function putConfig(cfg: Config): Promise<Config> {
  return req('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
}

// ── Terminal sessions (Task 13/14) ──────────────────────────────────────────
export type SessionMode = 'new' | 'continue' | 'plan';

export type TabMeta = {
  ptyId: string;
  provider: ProviderId;
  projectPath: string;
  // Id this cwd will have once it holds a session — see server/session-start.
  // Older servers omit it; callers fall back to the path.
  projectId?: string;
  mode: string;
  tmux: boolean;
  linked?: boolean;
  linkedKind?: 'handoff' | 'review';
  linkSrc?: string;
};

export function startSession(opts: {
  projectPath: string;
  provider: ProviderId;
  mode: SessionMode;
  resumeId?: string;
  firstPrompt?: string;
  model?: string; // '' = the CLI's default
}): Promise<{ ptyId: string; tabMeta: TabMeta }> {
  return req('/api/sessions/start', { method: 'POST', body: JSON.stringify(opts) });
}

// projectId = the OWNING project's id (a worktree PTY folds to its parent project) —
// prefer it over matching project.path === cwd, which misses folded worktrees.
// kind/ownerPtyId/ownerTmuxName are additive (scratch-terminal): a server predating
// scratch omits `kind`, and the client treats a missing kind as 'agent'. A scratch
// entry carries NO projectId/sessionId (the server skips session-enrichment for it).
export type LiveSession = {
  ptyId: string;
  cwd: string;
  tmuxName: string | null;
  provider?: ProviderId; // absent when the server has no record of the spawn
  projectId?: string;
  sessionId?: string;
  branch?: string | null;
  kind?: 'agent' | 'scratch';
  ownerPtyId?: string;
  ownerTmuxName?: string | null;
};

// `authoritative` is false when the server could not actually ask the daemon
// (not up yet / mid-relaunch), in which case `live` is an empty list that means
// "unknown", NOT "nothing is running". Callers that PRUNE state against this
// list must check it. Absent on a server predating the field → treat as true,
// which is exactly the old behaviour.
export function getLive(): Promise<{ live: LiveSession[]; authoritative?: boolean }> {
  return req('/api/sessions/live');
}

/** The live list is safe to prune persisted client state against. */
export function liveIsAuthoritative(r: { authoritative?: boolean }): boolean {
  return r.authoritative !== false;
}

// ── Scratch terminal (a plain shell bound to a session's cwd) ────────────────
// Spawn is idempotent per owner: a live scratch for this owner is re-adopted
// (returns its ptyId + existing:true) rather than spawning a second shell.
// `fresh` opts out — ⌘T wants ANOTHER shell, not the one already open.
export function startScratchTerminal(
  ownerPtyId: string,
  fresh = false,
): Promise<{ ptyId: string; existing: boolean }> {
  return req('/api/term/scratch', { method: 'POST', body: JSON.stringify({ ownerPtyId, fresh }) });
}

// Scratch-guarded server-side (404 on a non-scratch ptyId).
export function killScratchTerminal(ptyId: string): Promise<void> {
  return req(`/api/term/scratch/${encodeURIComponent(ptyId)}`, { method: 'DELETE' });
}

// End an agent session for real (tab ✕). Kills the PTY *and*, on the tmux tier,
// the tmux session behind it — closing a tab used to leave the agent process
// running forever. Already-dead ptyId resolves ok (no-op server-side).
export function killTerminal(ptyId: string): Promise<void> {
  return req(`/api/term/${encodeURIComponent(ptyId)}`, { method: 'DELETE' });
}

// Closing a session tab (desktop ✕ / mobile action sheet) ENDS the session.
// Both call sites route through here so they can't drift apart: record the
// dismissal first (if the kill fails, boot rehydrate must not reopen the tab),
// then kill. Never throws — the tab closes regardless.
//
// RELEASE THE DISMISSAL ONCE THE KILL LANDS. The entry only has to cover the
// window where the PTY is closed-but-not-yet-dead; past that it is pure
// liability, because daemon ptyIds are recycled (a fresh daemon numbers from
// pty-1 again, and with no tmux the dismissal key IS the ptyId). A permanent
// entry therefore blacklisted that slot forever: the next session handed
// `pty-1` was skipped by boot rehydrate and a terminal the user never closed
// disappeared on every refresh. A FAILED kill keeps its entry — that PTY is
// still alive and must still not be reopened; the boot-time pruneDismissed()
// clears it once it really dies.
export function endTermSession(tab: { kind: string; ptyId?: string; tmuxName?: string | null }): void {
  if (tab.kind !== 'term' || !tab.ptyId) return;
  const id = dismissalKey(tab); // tmuxName ?? ptyId — survives daemon restart
  addDismissed(id);
  void killTerminal(tab.ptyId).then(
    () => removeDismissed(id),
    () => {
      /* kill failed — PTY still live, keep suppressing it */
    },
  );
}

// ── Agent bridge (Task 16.5 handoff/review, 16.8 plan-off) ──────────────────
// Signatures per lead-data's route contracts (server/routes/bridge.ts). Both
// handoff/review spawn the opposite-provider session seeded with a brief/diff.
export type BridgeStart = { ptyId: string; tabMeta: TabMeta; provider: ProviderId };

export function bridgeHandoff(projectId: string, sessionId: string): Promise<BridgeStart> {
  return req('/api/bridge/handoff', { method: 'POST', body: JSON.stringify({ projectId, sessionId }) });
}

export function bridgeReview(projectId: string, sessionId: string): Promise<BridgeStart> {
  return req('/api/bridge/review', { method: 'POST', body: JSON.stringify({ projectId, sessionId }) });
}

// PlanResult/PlanoffResult mirror server/lib/bridge/planoff.ts.
export type PlanResult = { provider: ProviderId; ok: boolean; plan: string; error?: string; durationMs: number };
export type PlanoffResult = { claude: PlanResult; codex: PlanResult };

// sessionId is optional: with one, the server runs plan-off in that session's own
// cwd (a folded worktree); without, it runs at the project repo root.
export function bridgePlanoff(projectId: string, task: string, sessionId?: string): Promise<PlanoffResult> {
  return req('/api/bridge/planoff', { method: 'POST', body: JSON.stringify({ projectId, sessionId, task }) });
}

export function bridgePlanoffPick(
  projectId: string,
  provider: ProviderId,
  task: string,
  planoff: PlanoffResult,
  sessionId?: string,
): Promise<BridgeStart> {
  return req('/api/bridge/planoff/pick', {
    method: 'POST',
    body: JSON.stringify({ projectId, sessionId, provider, task, planoff }),
  });
}

// MCP bridge registration (Task 16.7 — Settings "Agent bridge" card Register button).
// /api/env returns bridge:{ claude:{registered}, codex:{registered} }; this POST writes
// the agent config (explicit, never silent).
export function registerBridge(): Promise<{ claude: boolean; codex: boolean }> {
  return req('/api/bridge/register', { method: 'POST' });
}

// ── Status hooks (Spec 2 — Settings "Deep agent integration" toggle) ────────
export interface HooksInstallState {
  available: boolean;
  installed: boolean;
  upToDate: boolean;
  version: number | null;
}
export function getHooksStatus(): Promise<Record<ProviderId, HooksInstallState>> {
  return req('/api/hooks/status');
}
export function installStatusHooks(provider: ProviderId): Promise<HooksInstallState> {
  return req('/api/hooks/install', { method: 'POST', body: JSON.stringify({ provider }) });
}
export function uninstallStatusHooks(provider: ProviderId): Promise<HooksInstallState> {
  return req('/api/hooks/uninstall', { method: 'POST', body: JSON.stringify({ provider }) });
}

// Approve/deny a pending MCP bridge cross-agent call (Task 16.7). Canonical path
// is /api/bridge/approval/:requestId. 404 = the request already timed out (server
// auto-denied) → the UI treats it as "too late, dismiss".
export function resolveApproval(requestId: string, approved: boolean): Promise<void> {
  return req(`/api/bridge/approval/${requestId}`, { method: 'POST', body: JSON.stringify({ approved }) });
}

// ── Shared scratchpad (Task 16.6) ───────────────────────────────────────────
export function getScratchpad(projectId: string): Promise<{ content: string }> {
  return req(`/api/scratchpad/${projectId}`);
}

export function putScratchpad(projectId: string, content: string): Promise<{ ok: boolean; content: string }> {
  return req(`/api/scratchpad/${projectId}`, { method: 'PUT', body: JSON.stringify({ content }) });
}
// ── GitHub PRs ──────────────────────────────────────────────────────────────
// PRs created during a session (extracted server-side from the transcript).
export function getSessionPrs(projectId: string, sessionId: string): Promise<{ prs: PrRef[] }> {
  return req(`/api/prs/${projectId}/${sessionId}`);
}

// ── Subagent viewer ─────────────────────────────────────────────────────────
// GET the flat subagent node tree for a session (empty for codex / no subagents).
export function getSubagents(project: string, session: string): Promise<{ nodes: SubagentNode[] }> {
  const qs = new URLSearchParams({ project, session });
  return req(`/api/subagents?${qs}`);
}

// GET one subagent's transcript detail (prompt/activity/outcome). Throws (404) if unknown.
export function getSubagentDetail(
  project: string,
  session: string,
  agent: string,
): Promise<SubagentDetail> {
  const qs = new URLSearchParams({ project, session, agent });
  return req(`/api/subagents/detail?${qs}`);
}

// ── macOS notification (Task 15) ────────────────────────────────────────────
// Server fires osascript when platform is darwin + config allows; returns
// delivered:false (never errors) otherwise. Injection-safe server-side, so pass
// raw title/body. Call unconditionally when a session goes waiting + doc hidden.
export function notify(title: string, body: string): Promise<{ ok: boolean; delivered: boolean; reason?: string }> {
  return req('/api/notify', { method: 'POST', body: JSON.stringify({ title, body }) });
}

// ── Self-update (Task 18) ───────────────────────────────────────────────────
export function checkUpdate(force = false): Promise<{
  current: string;
  latest: string;
  updateAvailable: boolean;
  installMethod: 'global' | 'npx' | 'local';
}> {
  return req(force ? '/api/update/check?force=1' : '/api/update/check');
}

export function applyUpdate(): Promise<{ ok: boolean; log: string; previous: string }> {
  return req('/api/update/apply', { method: 'POST' });
}

// ── Workspaces (v1.x Spec 1) ─────────────────────────────────────────────────
// One-click isolated git worktree + branch per session. Create reuses the
// SAME startSession result shape (ptyId/tabMeta) — server-side it flows
// through the shared startSession(), never a second spawn path.
export type WorkspaceRecord = {
  dir: string;
  branch: string;
  project: string;
  createdAt: number;
  filesChanged: number;
  // Worktree git knows about but seshmux did not create (`git worktree add`
  // by hand or by an agent). Shown, but the finish actions refuse it — the
  // server has no record and won't delete a directory it doesn't own.
  external?: boolean;
};

export function createWorkspace(
  projectId: string,
  provider?: ProviderId,
  mode?: SessionMode,
  model?: string,
): Promise<{ ptyId: string; tabMeta: TabMeta; workspace: { dir: string; branch: string; project: string } }> {
  return req('/api/workspaces', { method: 'POST', body: JSON.stringify({ projectId, provider, mode, model }) });
}

// ── Saved tasks ──────────────────────────────────────────────────────────────
export type Task = {
  id: string;
  projectId: string;
  goal: string;
  checks: { text: string; done: boolean }[];
  provider: ProviderId;
  model?: string; // unset = the CLI's default
  state: 'todo' | 'started' | 'done';
  createdAt: number;
  branch?: string;
  promptSent?: boolean; // false = its agent is open but still needs the goal
  ptyId?: string; // its live agent
  dir?: string; // its worktree
  after?: string[]; // ids of the tasks it waits for
  queued?: boolean; // started by you, waiting for those
  base?: string; // the shared branch its work merges into
  merged?: boolean; // its work is in that branch
  owns?: string[]; // the only files and folders its agent may change
  name?: string;
  runId?: string; // the run it is part of, and its role there
  role?: RunRole;
  fromLead?: boolean; // suggested by the project's lead agent
  review?: {
    commit: string;
    provider: ProviderId;
    at: number;
    attempt: number;
    verdict: 'pass' | 'defects';
    checks: { text: string; result: 'met' | 'not met' | 'unverified'; evidence: string }[];
    defects: string[]; // blocking: one is enough to fail the review
    minor?: string[]; // known problems that do not fail it
    accepted?: { text: string; reason: string; at: number }[]; // by the user
  };
  reviewNote?: string; // why the last review stopped early
  reviewing?: 'reviewing' | 'fixing';
  reviewStale?: boolean; // the work changed after the review
  acceptReview?: { ok: boolean; why?: string }; // set when its run is blocked and it is out of reviews: may the user accept its findings?
};
type TaskFields = Pick<Task, 'goal' | 'checks' | 'provider' | 'model' | 'owns' | 'after'>; // model '' = default

// ── What one agent of the board did (the details dialog and the numbers on its card) ──
export type AgentReview = { attempt: number; at?: number; verdict: 'pass' | 'defects'; problems: string[] };
export type AgentDetails = {
  // From its transcript. null = no transcript was found for it (not started, or its session is unknown).
  stats: {
    toolCalls: number;
    turns: number; // messages of the agent
    tokens: number | null; // output tokens, when the transcript has them
    byTool: { name: string; count: number }[]; // most used first, at most 8
    startedAt: number | null;
    lastAt: number | null;
    recent: { at: number | null; name: string; summary: string }[]; // the last 20 tool calls, newest first
  } | null;
  reviews: AgentReview[]; // oldest first; the last one is the current review
  sentBack: number; // how many reviews sent it back to work
  // Its place in a run, when it is part of one.
  run?: { role: string; phase: string; attempts: number; stuck?: string; waitsFor?: string };
  // What it last wrote in .seshmux/report.json of its worktree.
  report?: {
    status: string;
    commit?: string;
    summary?: string;
    questions?: string[];
    notTested?: string[];
    commands?: { checkId: string; command: string; expect: 'pass' | 'fail' }[];
  };
  work?: AgentWork; // what its branch changed; unset for a task that never had one
};
export type WorkFile = { path: string; added: number; removed: number; status: 'added' | 'modified' | 'deleted' };
export type AgentWork = {
  gone?: boolean; // its branch no longer exists
  files: WorkFile[]; // committed changes only, at most 200
  fileCount: number;
  commitCount: number;
  commits: { hash: string; subject: string }[]; // newest first, at most 20
};
export function getAgentFileDiff(taskId: string, path: string): Promise<{ diff: string; truncated: boolean }> {
  return req(`/api/tasks/${encodeURIComponent(taskId)}/diff?path=${encodeURIComponent(path)}`);
}
export function getAgentDetails(taskId: string): Promise<AgentDetails> {
  return req(`/api/tasks/${encodeURIComponent(taskId)}/details`);
}
/** The numbers shown on every card, for all tasks at once. A task without a transcript is left out. */
// uncounted = its transcript can't be counted, so toolCalls is only a placeholder.
export type AgentNumbers = Record<string, { toolCalls: number; sentBack: number; files?: number; uncounted?: true }>;
export function getAgentNumbers(): Promise<AgentNumbers> {
  return req('/api/tasks/numbers');
}
/** What earlier runs recorded for a project: the text of its .seshmux/lessons.md, null when there is none. */
export function getLessons(projectId: string): Promise<{ text: string | null; path: string }> {
  return req(`/api/lessons?project=${encodeURIComponent(projectId)}`);
}

export type ModelOption = { id: string; label: string };
export type Models = Partial<Record<ProviderId, ModelOption[]>>;

/** `canLead` = the agents that can be a project's lead. */
export async function getModels(): Promise<{ models: Models; canLead: ProviderId[] }> {
  const r = await req<{ models?: Models; canLead?: ProviderId[] }>('/api/models');
  return { models: r.models ?? {}, canLead: r.canLead ?? [] }; // an older server sends another shape
}

/** A project's running lead agent. */
export type Lead = { projectId: string; ptyId: string; provider?: ProviderId; model?: string };

/** A saved lead that is not running. Its conversation can be opened again, unless `reopen` says
 *  that it can't, or that the server could not tell. */
export type ClosedLead = Omit<Lead, 'ptyId'> & { reopen?: 'no' | 'unknown' };

/** What a project's agents work to. `dir` is set once its shared branch exists. `notChecked` = the
 *  project's own scripts that no check of the saved plan runs; missing = not known. */
export type Plan = { projectId: string; contract: string; approved: boolean; branch?: string; dir?: string; spec?: RunSpec; notChecked?: string[] };

/** Saves and approves exactly this. Contract and branch both empty removes the plan. */
export function savePlan(projectId: string, contract: string, branch: string, spec?: RunSpec): Promise<{ ok: boolean }> {
  return req('/api/plans', { method: 'PUT', body: JSON.stringify({ projectId, contract, branch, spec }) });
}

export function mergeTask(id: string): Promise<{ ok: boolean }> {
  return req(`/api/tasks/${id}/merge`, { method: 'POST' });
}

export async function getTasks(): Promise<{ tasks: Task[]; leads: Lead[]; closedLeads: ClosedLead[]; plans: Plan[]; runs: Run[] }> {
  type AnyLead = (Lead & { closed?: false }) | (ClosedLead & { closed: true });
  const r = await req<{ tasks: Task[]; leads: AnyLead[]; plans: Plan[]; runs?: Run[] }>('/api/tasks');
  // Apart, so that nothing takes a closed lead for a running one.
  const leads = r.leads.filter((l) => !l.closed);
  const closedLeads = r.leads.filter((l) => l.closed);
  return { ...r, leads, closedLeads, runs: r.runs ?? [] }; // an older server sends no runs
}

export function createTask(task: TaskFields & { projectId: string }): Promise<Task> {
  return req('/api/tasks', { method: 'POST', body: JSON.stringify(task) });
}

export function updateTask(id: string, patch: Partial<TaskFields> & { state?: 'done' | 'open'; queued?: false }): Promise<Task> {
  return req(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteTask(id: string): Promise<{ ok: boolean }> {
  return req(`/api/tasks/${id}`, { method: 'DELETE' });
}

type TaskStart = { ptyId: string; tabMeta: TabMeta; branch: string; promptSent?: boolean; queued?: undefined };
export function startTask(id: string): Promise<TaskStart | { queued: true }> {
  return req(`/api/tasks/${id}/start`, { method: 'POST' });
}

export function startLead(projectId: string, model: string): Promise<{ ptyId: string; tabMeta: TabMeta; sessionId?: string }> {
  return req('/api/leads', { method: 'POST', body: JSON.stringify({ projectId, model }) });
}

/** Forgets a closed lead. Its conversation stays in the session list. */
export function forgetLead(projectId: string): Promise<{ ok: boolean }> {
  return req(`/api/leads/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
}

/** Opens the project's closed lead again: the same conversation on the same model. */
export function reopenLead(projectId: string): Promise<{ ptyId: string; tabMeta: TabMeta }> {
  return req('/api/leads', { method: 'POST', body: JSON.stringify({ projectId, resume: true }) });
}

export function runAction(
  id: string,
  action: 'approve-commands' | 'send-back-commands' | 'answer' | 'accept' | 'accept-review' | 'ask-change' | 'retry' | 'pause' | 'resume' | 'stop',
  body?: object,
): Promise<{ ok: boolean }> {
  return req(`/api/runs/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: body && JSON.stringify(body) });
}

/** Makes an idle chat the lead. Its session moves to a new terminal. `error` = it was reopened,
 *  but as an ordinary chat. */
export function promoteLead(
  projectId: string,
  ptyId: string,
  model: string,
): Promise<{ ptyId: string; tabMeta: TabMeta; error?: string }> {
  return req('/api/leads/promote', { method: 'POST', body: JSON.stringify({ projectId, ptyId, model }) });
}

export function reviewTask(id: string): Promise<{ ok: boolean }> {
  return req(`/api/tasks/${id}/review`, { method: 'POST' });
}

export function sendTaskGoal(id: string): Promise<{ ok: boolean }> {
  return req(`/api/tasks/${id}/send`, { method: 'POST' });
}

// Always hits the server. Callers gating a DESTRUCTIVE action must use this
// one: the finish prompt's typed-confirm keys off filesChanged, and a stale
// (too-low) count would let a dirty discard through unconfirmed.
export function listWorkspaces(projectId: string): Promise<WorkspaceRecord[]> {
  return req(`/api/workspaces?project=${encodeURIComponent(projectId)}`);
}

// Shared-result variant for the POLLING callers (every terminal pane on mount
// and window focus, plus the rail's expanded projects). Those all ask the same
// question at the same moment, and each answer costs a `git worktree list` plus
// a `git status` per owned worktree — in a grid of panes that fan-out is N
// identical requests per focus event. One in-flight promise serves them all.
// Deliberately NOT used by refreshWsRecord (see above).
const wsInFlight = new Map<string, { at: number; promise: Promise<WorkspaceRecord[]> }>();
const WS_SHARE_MS = 2000;

export function listWorkspacesShared(projectId: string): Promise<WorkspaceRecord[]> {
  const hit = wsInFlight.get(projectId);
  if (hit && Date.now() - hit.at < WS_SHARE_MS) return hit.promise;
  const promise = listWorkspaces(projectId);
  wsInFlight.set(projectId, { at: Date.now(), promise });
  // A rejection must not be cached — the next poll should retry, not replay
  // the same failure for the rest of the window.
  void promise.catch(() => {
    if (wsInFlight.get(projectId)?.promise === promise) wsInFlight.delete(projectId);
  });
  return promise;
}

// Spawn a session in a worktree that already exists (rail worktree row). The
// server accepts `dir` only if git reports it as a worktree of this project.
export function openWorkspaceSession(
  projectId: string,
  dir: string,
  provider?: ProviderId,
  mode?: SessionMode,
): Promise<{ ptyId: string; tabMeta: TabMeta; workspace: { dir: string; branch: string; project: string } }> {
  return req('/api/workspaces/open', {
    method: 'POST',
    body: JSON.stringify({ projectId, dir, provider, mode }),
  });
}

export type WorkspaceFinishMode = 'merge' | 'keep' | 'discard';

// force is discard-only — set true after the caller's own typed "discard"
// confirm. The server independently refuses a dirty discard without it.
export function finishWorkspace(dir: string, mode: WorkspaceFinishMode, force = false): Promise<{ ok: boolean }> {
  return req('/api/workspaces', { method: 'DELETE', body: JSON.stringify({ dir, mode, force }) });
}

// ── Customizations browser (v1) ─────────────────────────────────────────────
export interface CustomizationsPayload {
  agents: CustomizationItem[];
  skills: CustomizationItem[];
  instructions: CustomizationItem[];
  hooks: CustomizationItem[];
  mcp: CustomizationItem[];
}

export function getCustomizations(scope: 'global' | 'project', projectId?: string): Promise<CustomizationsPayload> {
  const q = scope === 'project' ? `?scope=project&project=${encodeURIComponent(projectId!)}` : '?scope=global';
  return req(`/api/customizations${q}`);
}

// Create/overwrite one agent or skill file (Task 4 editor pane). Claude-only —
// the server enforces the name regex ([a-z0-9-]{1,64}) too, but the client
// gates Save on the same pattern so bad names never round-trip.
export function putCustomizationItem(body: {
  projectId: string;
  provider: ProviderId;
  section: 'agents' | 'skills';
  name: string;
  content: string;
}): Promise<{ ok: true; filePath: string }> {
  return req('/api/customizations/item', { method: 'PUT', body: JSON.stringify(body) });
}

// AI-polish a draft agent/skill body via the given provider's CLI (Task 3 route).
export function assistCustomization(body: {
  projectId: string;
  provider: ProviderId;
  section: 'agents' | 'skills';
  name: string;
  draft: string;
}): Promise<{ text: string }> {
  return req('/api/customizations/assist', { method: 'POST', body: JSON.stringify(body) });
}

// ── Marketplace (Task 5 — community browse/install + claude plugin marketplace) ──
export type MarketplaceItem = { path: string; name: string; description: string; section: 'agents' | 'skills' };
export type MarketplaceFile = { path: string; content: string };
// Mirrors server/lib/marketplace-scan.ts ScanWarning — advisory static-scan hits.
export type MarketplaceWarning = { path: string; line: number; rule: string; excerpt: string };
export type MarketplaceSource = { source: string; curated: boolean };
// Raw entries from `claude plugin list --available --json` / `marketplace list --json`
// (see server/routes/marketplace.ts) — shape beyond `name` is not our contract to own.
export type MarketplacePlugin = { pluginId?: string; name: string; description?: string; [k: string]: unknown };
export type MarketplaceInfo = { name?: string; [k: string]: unknown };
// One entry of `claude plugin list --available --json`'s `installed` array.
export type InstalledMarketplacePlugin = {
  id: string;
  version?: string;
  scope?: string;
  enabled?: boolean;
  installPath?: string;
  installedAt?: string;
  lastUpdated?: string;
  [k: string]: unknown;
};

export function getMarketplaceSources(): Promise<{ sources: MarketplaceSource[] }> {
  return req('/api/marketplace/sources');
}

// Read-modify-write settings.marketplaceSources through the existing config PUT
// (mirrors Settings.tsx's persistSetting — no dedicated marketplace-sources route).
export function addMarketplaceSource(cfg: Config, source: string): Promise<Config> {
  const settings = cfg.settings ?? {};
  const existing = Array.isArray(settings.marketplaceSources)
    ? (settings.marketplaceSources as string[])
    : [];
  const next: Config = { ...cfg, settings: { ...settings, marketplaceSources: [...new Set([...existing, source])] } };
  return putConfig(next);
}

export function browseMarketplace(source: string): Promise<{ items: MarketplaceItem[]; sha: string; curated: boolean }> {
  return req(`/api/marketplace/browse?source=${encodeURIComponent(source)}`);
}

// sha pins to the exact commit browse resolved (Task 1) — a stale-sha 502 means
// the source moved since browse; caller's error copy should suggest re-browsing.
export function getMarketplaceItem(
  source: string,
  path: string,
  sha: string,
): Promise<{ files: MarketplaceFile[]; warnings: MarketplaceWarning[] }> {
  return req(
    `/api/marketplace/item?source=${encodeURIComponent(source)}&path=${encodeURIComponent(path)}&sha=${encodeURIComponent(sha)}`,
  );
}

export function installMarketplaceItem(body: {
  // Optional: user-scope installs are project-independent (global modal).
  projectId?: string;
  source: string;
  path: string;
  section: 'agents' | 'skills';
  name: string;
  target?: 'project' | 'user';
  sha: string;
}): Promise<{ ok: true; filePaths: string[] }> {
  return req('/api/marketplace/install', { method: 'POST', body: JSON.stringify(body) });
}

// Opt-in Layer 3 AI review of a sha-pinned item (Task 4 route). Verdict is
// cached server-side (sha-pinned content is immutable) — `cached: true` means
// no fresh CLI run happened. Strictly click-triggered from the UI; never call
// this automatically (it spends provider tokens).
export function runSafetyCheck(body: {
  source: string;
  sha: string;
  path: string;
  provider: ProviderId;
  projectId: string;
}): Promise<{ verdict: 'ok' | 'caution' | 'danger'; concerns: string[]; cached: boolean }> {
  return req('/api/marketplace/safety-check', { method: 'POST', body: JSON.stringify(body) });
}

export function getMarketplacePlugins(
  projectId?: string,
): Promise<{
  supported: boolean;
  plugins?: MarketplacePlugin[];
  marketplaces?: MarketplaceInfo[];
  installed?: InstalledMarketplacePlugin[];
}> {
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return req(`/api/marketplace/plugins${q}`);
}

export function installMarketplacePlugin(body: {
  // Optional: user-scope installs are project-independent (global modal).
  projectId?: string;
  plugin: string;
  scope: 'user' | 'project';
}): Promise<{ ok: true; output: string }> {
  return req('/api/marketplace/plugins/install', { method: 'POST', body: JSON.stringify(body) });
}

export function uninstallMarketplacePlugin(body: {
  // Optional: user-scope uninstalls are project-independent (global modal).
  projectId?: string;
  plugin: string;
  scope: 'user' | 'project';
}): Promise<{ ok: true; output: string }> {
  return req('/api/marketplace/plugins/uninstall', { method: 'POST', body: JSON.stringify(body) });
}

// ── Teams (v1, Task 5) ───────────────────────────────────────────────────────
export type TeamMemberTemplate = { name: string; role: string; model?: 'opus' | 'sonnet' | 'haiku' };
export type TeamTemplate = { name: string; members: TeamMemberTemplate[]; createdAt: number };
export type TeamDef = { name: string; members: TeamMemberTemplate[] };

export function getTeamTemplates(): Promise<TeamTemplate[]> {
  return req('/api/teams');
}

export type TeamStartPayload = {
  projectId: string;
  template?: TeamDef;
  inline?: TeamDef;
  task: string;
  saveTemplate?: boolean;
};

export function startTeam(payload: TeamStartPayload): Promise<{ tabMeta: TabMeta }> {
  return req('/api/teams/start', { method: 'POST', body: JSON.stringify(payload) });
}

// Mirror of server/lib/store/teams-store.ts TeamMemberInfo/TeamInfo — client never
// imports server code (hard rule 3), re-declared here same as Project/SessionMeta.
// NOTE: no token/usage field exists on TeamMemberInfo server-side (Task 6 finding) —
// the roster shows "—" for token count rather than inventing a number or adding a
// heavy new per-member parse.
export type TeamMemberInfo = {
  name: string;
  agentType?: string;
  model?: string;
  color?: string;
  role?: string;
  backendType?: 'tmux' | 'in-process';
  isActive?: boolean;
  joinedAt: number;
  sessionId: string | null;
};

export type TeamInfo = {
  teamName: string;
  leadSessionId: string;
  createdAt: number;
  members: TeamMemberInfo[];
};

// GET /api/teams/members?leadSession=<id> — resolves + arms the live roster watch
// (Task 4) on first call for this team. Resolves to null when the session isn't a
// team lead (or its team dir is gone). That's the normal answer for nearly every
// session — it's a probe, not a resource fetch — so the server answers 200 + null
// rather than 404, which used to log a failed request on every page load.
export function getTeamMembers(leadSessionId: string): Promise<TeamInfo | null> {
  return req(`/api/teams/members?leadSession=${encodeURIComponent(leadSessionId)}`);
}

// approx: the count is a capped lower bound (huge untracked file).
export type FileChange = { path: string; added: number; removed: number; status: string; approx?: boolean };
// degraded: git failed server-side — a zeros payload; keep your last good value.
export type GitChanges = {
  added: number;
  removed: number;
  files: FileChange[];
  tree?: string[];
  root?: string; // absolute dir the tree paths hang off (tree requests only)
  degraded?: boolean;
};

// Branch line stats vs the repo's default branch (committed + dirty + untracked).
// tree=true adds the full tracked file list for the changes panel.
export function getGitChanges(projectId: string, branch?: string | null, tree?: boolean): Promise<GitChanges> {
  const params = new URLSearchParams({ project: projectId });
  if (branch) params.set('branch', branch);
  if (tree) params.set('tree', '1');
  return req(`/api/git/changes?${params}`);
}

// Unified diff for one changed file — the changes panel's click-through view.
export function getGitFileDiff(
  projectId: string,
  branch: string | null | undefined,
  path: string,
): Promise<{ diff: string; truncated?: boolean }> {
  const params = new URLSearchParams({ project: projectId, path });
  if (branch) params.set('branch', branch);
  return req(`/api/git/changes/file?${params}`);
}

export function getGitFile(
  projectId: string,
  branch: string | null | undefined,
  path: string,
): Promise<{ content?: string; truncated?: boolean; binary?: boolean; mtimeMs?: number }> {
  const params = new URLSearchParams({ project: projectId, path });
  if (branch) params.set('branch', branch);
  return req(`/api/git/file?${params}`);
}

/**
 * Save an edited file. `mtimeMs` is the one the read returned — the server
 * refuses (409) if the file changed underneath, so an agent writing the same
 * file mid-edit never gets clobbered.
 */
export function saveGitFile(
  projectId: string,
  branch: string | null | undefined,
  path: string,
  content: string,
  mtimeMs: number,
): Promise<{ mtimeMs: number }> {
  return req('/api/git/file', {
    method: 'PUT',
    body: JSON.stringify({ project: projectId, branch: branch ?? undefined, path, content, mtimeMs }),
  });
}

/** One directory's entries (dirs suffixed '/'), for expanding an ignored dir. */
export function getGitDir(
  projectId: string,
  branch: string | null | undefined,
  path: string,
): Promise<{ entries: string[] }> {
  const params = new URLSearchParams({ project: projectId, path });
  if (branch) params.set('branch', branch);
  return req(`/api/git/dir?${params}`);
}

/**
 * Drop a file into the repo. Raw body, one file per call (the browser hands
 * over File objects individually anyway). Returns where it actually landed —
 * the server never overwrites, so `name.txt` may come back as `name-1.txt`.
 */
export async function uploadFile(
  projectId: string,
  branch: string | null | undefined,
  dir: string,
  file: File,
): Promise<{ path: string; relPath: string }> {
  const params = new URLSearchParams({ project: projectId, name: file.name, dir });
  if (branch) params.set('branch', branch);
  return req(`/api/git/upload?${params}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: await file.arrayBuffer(),
  });
}

export interface PortEntry {
  port: number;
  pid: number;
  command: string;
  dir: string;
}

/**
 * Syntax check for the editor's squiggles. `checked: false` means we have no
 * checker for this file type — NOT that the file is clean.
 */
export function checkSyntax(
  projectId: string,
  branch: string | null | undefined,
  path: string,
  content: string,
): Promise<{ checked: boolean; errors: { line: number; message: string }[] }> {
  return req('/api/git/check', {
    method: 'POST',
    body: JSON.stringify({ project: projectId, branch: branch ?? undefined, path, content }),
  });
}

/**
 * Open the project (or one file in it) in the OS file manager — Finder on
 * macOS. Runs on the machine hosting seshmux, same as the folder picker.
 */
export function revealInFileManager(
  projectId: string,
  branch: string | null | undefined,
  path?: string,
): Promise<{ ok: true }> {
  return req('/api/git/reveal', {
    method: 'POST',
    body: JSON.stringify({ project: projectId, branch: branch ?? undefined, path }),
  });
}

/** SIGTERM whatever is listening on `port` (server re-verifies pid+port first). */
export function killPort(
  projectId: string,
  branch: string | null | undefined,
  port: number,
  pid: number,
  ptyId?: string | null,
): Promise<{ ok: true }> {
  return req('/api/git/ports/kill', {
    method: 'POST',
    body: JSON.stringify({ project: projectId, branch: branch ?? undefined, port, pid, ptyId: ptyId ?? undefined }),
  });
}

export function getPorts(
  projectId: string,
  branch: string | null | undefined,
  ptyId?: string | null,
): Promise<{ ports: PortEntry[]; supported: boolean; scope: 'repo' | 'machine' }> {
  const params = new URLSearchParams({ project: projectId });
  if (branch) params.set('branch', branch);
  // ptyId lets the server scan the terminal's REAL cwd (worktree-aware) instead
  // of inferring the dir from the branch name.
  if (ptyId) params.set('pty', ptyId);
  return req(`/api/git/ports?${params}`);
}

// ── preview browser (embedded browser panel) ────────────────────────────────
// Mirrors server/lib/preview.ts + dev-script.ts. `origin: 'output'` means the
// port came from scraping this session's PTY scrollback (the only source that
// works on Windows) rather than from lsof, so it has no pid/command/dir.
export interface PreviewPort {
  port: number;
  url: string;
  origin: 'process' | 'output';
  pid?: number;
  command?: string;
  dir?: string;
}
export interface DevScript {
  name: string;
  command: string;
}
export interface ScriptGroup {
  subdir: string;
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun';
  scripts: DevScript[];
}

function previewQuery(projectId: string | null | undefined, ptyId: string | null | undefined): string {
  const params = new URLSearchParams();
  if (projectId) params.set('project', projectId);
  // The PTY is the better key of the two: it resolves to the terminal's REAL
  // cwd (worktree-correct) and it is what the scrollback scrape reads.
  if (ptyId) params.set('pty', ptyId);
  return params.toString();
}

export function getPreviewPorts(
  projectId: string | null | undefined,
  ptyId: string | null | undefined,
): Promise<{ ports: PreviewPort[]; dir: string }> {
  return req(`/api/preview/ports?${previewQuery(projectId, ptyId)}`);
}

export function getDevScripts(
  projectId: string | null | undefined,
  ptyId: string | null | undefined,
): Promise<{ groups: ScriptGroup[]; dir: string }> {
  return req(`/api/preview/scripts?${previewQuery(projectId, ptyId)}`);
}

/** Spawn a scratch shell for `ownerPtyId` and type the dev command into it. */
export function runDevScript(
  ownerPtyId: string,
  script: string,
  subdir: string,
): Promise<{ ptyId: string; command: string }> {
  return req('/api/preview/run', {
    method: 'POST',
    body: JSON.stringify({ ownerPtyId, script, subdir }),
  });
}

/** Reachability + iframe-embeddability of a loopback URL. */
export function checkFrame(url: string): Promise<{ reachable: boolean; status: number; blocked: 'xfo' | 'csp' | null }> {
  return req(`/api/preview/frame?url=${encodeURIComponent(url)}`);
}

/**
 * A loopback origin serving `port`'s app with its framing headers removed.
 * Only needed when checkFrame() reports the app blocks embedding — see
 * server/lib/preview-proxy.ts for why this is a separate listener and not a
 * path on the main server.
 */
export function ensurePreviewProxy(port: number): Promise<{ proxyPort: number; targetPort: number }> {
  return req('/api/preview/proxy', { method: 'POST', body: JSON.stringify({ port }) });
}

// ── repo search / replace (changes panel search mode) ───────────────────────
export type SearchFlags = {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
};
export type SearchQuery = SearchFlags & { query: string; include: string; exclude: string; includeIgnored: boolean };
export type SearchMatch = { line: number; text: string };
export type SearchFile = { path: string; matches: SearchMatch[]; truncated?: boolean };
export type SearchResult = { files: SearchFile[]; total: number; truncated: boolean; error?: string };
export type ReplaceEdit = { path: string; line: number; expected: string; matchIndex?: number };
export type ReplaceResult = { changed: string[]; skipped: { path: string; line: number; reason: string }[] };

export function searchFiles(
  projectId: string,
  branch: string | null | undefined,
  q: SearchQuery,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const params = new URLSearchParams({ project: projectId, q: q.query });
  if (branch) params.set('branch', branch);
  if (q.caseSensitive) params.set('case', '1');
  if (q.wholeWord) params.set('word', '1');
  if (q.regex) params.set('regex', '1');
  if (q.include) params.set('include', q.include);
  if (q.exclude) params.set('exclude', q.exclude);
  if (q.includeIgnored) params.set('ignored', '1');
  return req(`/api/git/search?${params}`, { signal });
}

export function replaceInFiles(
  projectId: string,
  branch: string | null | undefined,
  q: SearchQuery,
  replacement: string,
  edits: ReplaceEdit[],
): Promise<ReplaceResult> {
  return req('/api/git/replace', {
    method: 'POST',
    body: JSON.stringify({ project: projectId, branch, ...q, replacement, edits }),
  });
}

// ── Agent memory ────────────────────────────────────────────────────────────

export type MemoryKind = 'prompt' | 'tool-call' | 'error' | 'artifact' | 'outcome' | 'decision' | 'lesson';
export type MemoryScopeMode = 'project' | 'all';

export interface MemoryRow {
  id: string;
  kind: MemoryKind;
  text: string;
  key?: string;
  provider: ProviderId;
  sessionId: string;
  ts: number;
  repo: string;
  projectId: string;
  branch: string | null;
  files: string[];
  commands: string[];
  pinned: boolean;
  hits: number;
  superseded: boolean;
  score: number;
  /** Estimated tokens this row costs if loaded — drives the dropdown's live budget. */
  tokens: number;
}

export interface MemoryQueryArgs {
  q?: string;
  project?: string;
  scope?: MemoryScopeMode;
  kind?: MemoryKind[];
  provider?: ProviderId;
  file?: string;
  limit?: number;
}

export function searchMemory(args: MemoryQueryArgs, signal?: AbortSignal): Promise<{ rows: MemoryRow[]; total: number }> {
  const params = new URLSearchParams();
  if (args.q) params.set('q', args.q);
  if (args.project) params.set('project', args.project);
  if (args.scope) params.set('scope', args.scope);
  if (args.kind?.length) params.set('kind', args.kind.join(','));
  if (args.provider) params.set('provider', args.provider);
  if (args.file) params.set('file', args.file);
  if (args.limit) params.set('limit', String(args.limit));
  return req(`/api/memory?${params}`, { signal });
}

/** Build the block to load into a session. Same composer the MCP tool uses server-side. */
export function packMemory(
  ids: string[],
  opts: { budgetTokens?: number; scope?: MemoryScopeMode } = {},
): Promise<{ text: string; used: number; budget: number; count: number }> {
  return req('/api/memory/pack', { method: 'POST', body: JSON.stringify({ ids, ...opts }) });
}

export function createMemory(input: {
  projectId: string;
  text: string;
  kind?: 'decision' | 'lesson';
  key?: string;
  files?: string[];
  pin?: boolean;
}): Promise<{ written: boolean; id?: string; superseded?: string[]; note?: string }> {
  return req('/api/memory', { method: 'POST', body: JSON.stringify(input) });
}

export function updateMemory(id: string, patch: { pinned?: boolean; text?: string }): Promise<{ ok: true }> {
  return req(`/api/memory/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export function deleteMemory(id: string): Promise<{ ok: true }> {
  return req(`/api/memory/${id}`, { method: 'DELETE' });
}

export function distillMemory(input: {
  projectId: string;
  sessionId: string;
  provider?: ProviderId;
  branch?: string | null;
}): Promise<{ facts: number; superseded: number; chunks: number; error?: string }> {
  return req('/api/memory/distill', { method: 'POST', body: JSON.stringify(input) });
}

export interface MemoryStats {
  total: number;
  pinned: number;
  superseded: number;
  byKind: Record<string, number>;
  projects: number;
  bytes: number;
}

export function memoryStats(): Promise<MemoryStats> {
  return req('/api/memory/stats');
}

export function compactMemory(opts: { retentionDays?: number; maxRecords?: number } = {}): Promise<{
  dropped: number;
  kept: number;
}> {
  return req('/api/memory/compact', { method: 'POST', body: JSON.stringify(opts) });
}

// Custom session display names (issue #63). Keyed `${provider}:${sessionId}`;
// see lib/client/session-names.ts for the client-side cache + hook.
export function getSessionNames(): Promise<{ names: Record<string, string> }> {
  return req('/api/session-names');
}

export function putSessionName(
  provider: ProviderId,
  sessionId: string,
  name: string,
): Promise<{ provider: ProviderId; sessionId: string; name: string | null }> {
  return req('/api/session-names', { method: 'PUT', body: JSON.stringify({ provider, sessionId, name }) });
}
