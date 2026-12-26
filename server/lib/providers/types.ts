// AgentProvider seam. Everything agent-specific (store paths, binary names, jsonl schema,
// ctx math, spawn/resume argv) lives behind this interface. HARD RULE 3: no `~/.claude` /
// `~/.codex` path and no agent binary name may appear outside server/lib/providers/.

import type { Ctx, Msg } from '../store/transcript';
import type { Project, ProviderId, SessionMeta } from '../store/scan';
import type { SearchHit, SearchOpts } from '../store/search';
import type { UsageSummary } from '../store/usage';
import type { CustomizationScanners, CustomizationScope } from './customizations';
import type { TeamInfo } from '../store/teams-store';
import type { ActivityItem } from '../store/activity';

export type { ActivityItem } from '../store/activity';
export type { Ctx, Msg } from '../store/transcript';
export type { Project, ProviderId, SessionMeta } from '../store/scan';
export type { SearchHit, SearchOpts } from '../store/search';
export type { UsageSummary } from '../store/usage';
export type { CustomizationItem, CustomizationScanners, CustomizationScope } from './customizations';
export type { TeamInfo, TeamMemberInfo } from '../store/teams-store';

/** What one agent session did, for the Agents board. */
export interface SessionStats {
  toolCalls: number;
  turns: number;
  tokens: number | null;
  byTool: { name: string; count: number }[]; // most used first, at most 8
  startedAt: number | null;
  lastAt: number | null;
  recent: { at: number | null; name: string; summary: string }[]; // the last tool calls, newest first
}

export interface DetectResult {
  found: boolean;
  path?: string;
  version?: string;
  store?: { projects: number; bytes: number };
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface ProviderCommands {
  fresh(cwd: string): string[];
  continue(cwd: string): string[];
  resume(cwd: string, id: string): string[];
  plan?(cwd: string): string[];
  // Fresh interactive session with an initial prompt already submitted — replaces the
  // race-prone "spawn fresh() then write firstPrompt into the TUI after a settle delay"
  // seam (a slow-booting TUI, e.g. one printing MCP setup warnings, could swallow the
  // delayed write entirely). Optional: only implemented where the CLI has a documented
  // positional/flag for an initial prompt; callers must fall back to the delayed-write
  // path when a provider omits this.
  freshPrompt?(cwd: string, prompt: string): string[];
  // Make a NEW session (fresh/freshPrompt/plan argv) use the UUID we chose, so seshmux knows
  // which session each PTY runs without guessing from its folder. Optional: omit it where the
  // CLI can't; those sessions are matched when their file first appears (ledger-binding.ts).
  withSessionId?(argv: string[], sessionId: string): string[];
  // Give one session an extra MCP server from a config file, with its tools pre-approved.
  // Optional: providers without it can't run a project's lead agent.
  withMcpConfig?(argv: string[], file: string, serverName: string): string[];
  // Launch on this model / without the tools that start subagents (which could pick another
  // model). Both take any agent argv above or below, and keep `--` and what follows it last.
  withModel(argv: string[], model: string): string[];
  withoutSubagents(argv: string[]): string[];
  /** Without the tools that change files. A lead hands out work, so it needs a provider that has this. */
  withoutEditing?(argv: string[]): string[];
  /** Refuses, while the agent works, edits outside the files listed in `scopeFile` (lib/file-scope.ts). */
  withFileScope?(argv: string[], scopeFile: string): string[];
  /** Gives each new conversation of a lead the notes, and writes its id to `sessionFile`. After withModel. */
  withLeadNotes?(argv: string[], sessionFile: string, notesFile: string): string[];
  // Headless (non-interactive) argv for the agent bridge. Binary names + sandbox flags live
  // here (hard rule 3) — the bridge caller only does execFile/output-capture, no CLI knowledge.
  // Both put the untrusted text AFTER a `--` end-of-options separator so it can't smuggle a flag.
  //   headlessPlan: read-only planning (plan-off). MUST be provably non-writing.
  //   headlessAsk:  a headless question (MCP ask_*). Sandbox is per-provider, unchanged.
  headlessPlan(cwd: string, task: string): string[];
  headlessAsk(cwd: string, prompt: string): string[];
}

export interface ListSessionOpts {
  before?: number;
  limit?: number;
  q?: string;
}

// Optional hook-based status authority (Spec 2). Providers that can install
// lifecycle hooks into the agent's own config implement this; providers that
// can't (no documented hook surface) omit it — callers must feature-test with
// `provider.statusHooks?.hooksAvailable()` before offering the Settings toggle.
export interface StatusHookSupport {
  hooksAvailable(): boolean;
  installHooks(): Promise<void>;
  uninstallHooks(): Promise<void>;
  refreshHookScript(): Promise<void>; // after an update; installs nothing
  hooksInstallState(): Promise<{ installed: boolean; upToDate: boolean; version: number | null }>;
}

// Subagent tree viewer (Spec: subagent-viewer). A flat node list; the tree is assembled
// client-side via parentId. jsonlPath is server-side only — routes strip it before responding.
export interface SubagentNode {
  id: string;
  parentId: string | null;
  label: string;
  agentType: string | null;
  group: string | null;
  model: string | null;
  status: 'running' | 'done' | 'error';
  tokens: number | null;
  toolCalls: number | null;
  startedAt: number | null;
  endedAt: number | null;
  jsonlPath?: string;
}

export interface SubagentActivity {
  tool: string;
  summary: string;
}

export interface SubagentDetail {
  node: SubagentNode;
  prompt: string;
  activity: SubagentActivity[];
  outcome: { raw: string; kind: 'json' | 'text' };
}

export interface SubagentSupport {
  list(projectId: string, sessionId: string): Promise<SubagentNode[]>;
  detail(projectId: string, sessionId: string, agentId: string): Promise<SubagentDetail | null>;
}

// Teams v1 (native `claude-swarm` teammates). Optional/feature-tested: only providers
// that have a documented team-roster file layout implement this — codex omits it, so
// call sites must guard with `provider.teams?`.
export interface TeamSupport {
  teamRoster(teamName: string): Promise<TeamInfo | null>;
  teamByLeadSession(leadSessionId: string): Promise<TeamInfo | null>; // for auto-name resolution
  // Absolute path to a team's config.json (Task 4: events-hub lazy-watches this
  // for live roster pushes). Hard rule 3: the path literal stays here, not in
  // the hub — callers only ever get a resolved absolute path.
  configPath(teamName: string): string;
  // Task 5 Step 1b: the claude-swarm teammate backend, read from the SAME
  // ~/.claude/settings.json the customizations `hooks` scanner already reads
  // (hard rule 3 — path stays behind this provider). Only 'tmux'/'iterm2'
  // produce attachable member jsonls; 'in-process'/'auto'/undefined do not,
  // so the client gates the Teams entry point on this value.
  teammateMode(): Promise<string | undefined>;
}

export interface AgentProvider {
  id: ProviderId;
  detect(): Promise<DetectResult>;
  scanProjects(): Promise<Project[]>;
  listSessions(projectId: string, opts?: ListSessionOpts): Promise<SessionMeta[]>;
  // Every session id whose transcript exists ANYWHERE in the store (any project). One
  // walk answers "does X still exist" for any number of ids. Used to decide whether a
  // seshmux archive record may be dropped, so it must fail CLOSED: THROW when any part
  // of the store can't be read (never a quietly short set for an unreadable dir).
  // Optional — a provider without it simply never has its archive records pruned.
  allSessionIds?(): Promise<Set<string>>;
  // `truncated` = the oldest history was dropped by a byte cap (huge session); the client
  // surfaces it so a partial transcript never looks complete.
  parseTranscript(
    projectId: string,
    sessionId: string,
  ): Promise<{ msgs: Msg[]; ctx: Ctx | null; truncated: boolean }>;
  readCtx(projectId: string, sessionId: string): Promise<Ctx | null>;
  // Whether this conversation began with /clear in the terminal of another one.
  startedByClear?(projectId: string, sessionId: string): Promise<boolean>;
  // Recent thoughts / messages / tool calls, oldest first (Agents board cards). Tail read only.
  activity(projectId: string, sessionId: string): Promise<ActivityItem[]>;
  // Counts of what the session did (tool calls, turns, tokens), streamed from its transcript and
  // cached by file size + mtime. Optional: a provider whose transcript can't be read that way omits it
  // (Codex rollouts are zstd-compressed files), and callers show no numbers.
  sessionStats?(projectId: string, sessionId: string): Promise<SessionStats | null>;
  // Forward, resumable read for the memory harvester (server/lib/memory/harvest.ts).
  //
  // The opposite of parseTranscript in every respect that matters: that one tail-reads a
  // bounded window because a human opening a transcript wants the END of it (and BUG-C2
  // proved an unbounded read OOMs the server on a 325MB file). Harvesting wants the WHOLE
  // session, oldest first, and gets there across several calls — `offset` in, `nextOffset`
  // out — so a 46MB transcript is consumed in `maxBytes` slices and never buffered whole.
  //
  // Optional: a provider that omits it is simply skipped by the harvester, so memory
  // degrades to "the providers that support it" rather than failing.
  harvestFrom?(
    projectId: string,
    sessionId: string,
    offset: number,
    maxBytes: number,
    // `stalled` distinguishes a clean EOF from an unterminated final line — see
    // ForwardSlice in store/transcript.ts. A caller deciding whether a session is FINISHED
    // must not treat the second as the first.
  ): Promise<{ msgs: Msg[]; nextOffset: number; done: boolean; stalled?: boolean }>;
  search(q: string, opts?: SearchOpts): Promise<SearchHit[]>;
  usage(days: number): Promise<UsageSummary>;
  // The models a user can pick. Empty = the list could not be read.
  models(): Promise<ModelOption[]>;
  commands: ProviderCommands;
  needsInputPatterns: RegExp[];
  // Typed into a running session, makes it summarise its conversation. Optional: a provider
  // without it has a long-lived lead that only grows.
  compactCommand?: string;
  // The part of a whole drawn screen where a question can be open. Without it: all of the screen.
  promptArea?(screen: string): string;
  // Drop any memoized store scans so the next read re-walks disk. The events-hub
  // watch fan-out calls this on session-new/touch — WHERE a provider caches is
  // its own business (claude: scan.ts scanRoot memo; codex: allSummaries memo).
  invalidateCache?(): void;
  statusHooks?: StatusHookSupport;
  customizations?: CustomizationScanners;
  subagents?: SubagentSupport;
  teams?: TeamSupport;
  // v2 authoring seam: absolute path a named skills/agents item WOULD live at.
  // Only providers with a writable layout implement it (claude); the route 400s
  // when absent. Path knowledge stays here (hard rule 3).
  customizationWriteTarget?(scope: CustomizationScope, section: 'agents' | 'skills', name: string): string;
  // Marketplace phase 2: plugin list/install argv. Optional — only providers with a
  // documented plugin CLI surface implement it (claude); the route reports
  // `{ supported: false }` when absent. Argv (binary name, flag order) stays here
  // (hard rule 3); callers only exec + parse JSON.
  pluginCommands?: {
    listAvailable(): string[];
    listMarketplaces(): string[];
    install(plugin: string, scope: 'user' | 'project'): string[];
    uninstall(plugin: string, scope: 'user' | 'project'): string[];
  };
}

// Lazily built registry: claude is always present; codex is included only when its store
// is detected on disk. Import providers here (not vice-versa) to avoid cycles.
let cached: AgentProvider[] | null = null;

export async function getProviders(): Promise<AgentProvider[]> {
  if (cached) return cached;
  const { ClaudeProvider } = await import('./claude');
  const { CodexProvider } = await import('./codex');

  const claude = new ClaudeProvider();
  const providers: AgentProvider[] = [claude];

  const codex = new CodexProvider();
  const codexDetect = await codex.detect();
  if (codexDetect.found || (codexDetect.store && codexDetect.store.projects > 0)) {
    providers.push(codex);
  }
  cached = providers;
  return providers;
}

/** Throws a message for the user unless this agent can be launched on this model. */
export async function checkModel(id: ProviderId, model: string, providersFn = getProviders): Promise<void> {
  if (!/^[A-Za-z0-9][\w.:/-]*$/.test(model)) throw new Error(`"${model}" is not a valid model name`);
  const provider = (await providersFn()).find((p) => p.id === id);
  if (!provider) throw new Error(`${id} is not available on this machine`);
  const offered = await provider.models();
  if (offered.length && !offered.some((m) => m.id === model)) {
    throw new Error(`${id} has no model "${model}". Choose one of: ${offered.map((m) => m.id).join(', ')}`);
  }
}

// Test hook: reset the memoized registry.
export function _resetProviders(): void {
  cached = null;
}
