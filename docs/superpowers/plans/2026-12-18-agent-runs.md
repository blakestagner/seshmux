# Agent runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One board for every agent in every project, model choice enforced by seshmux, and plans that run through gated stages after one approval.

**Architecture:** A run is a saved state machine (`runs.json`) advanced by one server module, `run-engine.ts`. It reuses today's tasks, starter, reviewer and shared-branch merge; agents report through a file in their worktree. The UI reads runs from `GET /api/tasks` and derives the Needs you list with a pure function.

**Tech Stack:** Node 20+, TypeScript, Fastify, zod, Next.js 15, SCSS modules, vitest.

**Spec:** `docs/superpowers/specs/2026-12-18-agent-runs-design.md`

## Global Constraints

- Agent paths, binaries, flags and model lists only in `server/lib/providers/`.
- Text styled only through `styles/typography.scss` mixins; shared visuals from `components/ui/`.
- Daemon protocol untouched. Nothing kills a daemon-owned terminal, except Plan with agents closing the one chat the user pressed it in.
- Only the user merges into their own branch. Worktrees are never removed by the engine.
- Nothing types into an agent that is not `idle`.
- Defaults: 2 repair rounds, 8 agents working across all projects, 15 minutes per check command, 1 retry for a blocked builder, 1 reminder for a missing report.
- A run agent without a model is refused, never started on the CLI default.
- New behaviour must work on Windows: argument arrays, no POSIX shell assumptions. Check commands are the exception: they are shell text and run with `shell: true`.
- Codex lead is out of scope. No live Codex test.
- No em dashes in copy, comments or docs. No new dependencies.
- Commits use a pathspec and end with the session's attribution lines.

## Review Focus

1. A report or check result written for an older commit: must not count (Tasks 5, 6).
2. A server restart in the middle of each stage: the run continues, with no second agent or double merge (Task 6).
3. A harness file or command changed after approval: checks stop and approval is asked again (Task 5).
4. The contract edited by hand while agents work: nothing new starts, merges or advances (Task 6).
5. Plan with agents pressed while the chat is busy, or its resume fails: the conversation is never lost (Task 8).

## Files

| File | Responsibility |
|---|---|
| `server/lib/providers/{types,claude,codex}.ts` | `models()`, `withModel`, `withoutSubagents` |
| `server/lib/live-ledger.ts`, `restore.ts`, `server/session-start.ts` | carry model and subagent limits through launch and restore |
| `server/lib/run-spec.ts` (new) | plan's structured part: types, validation, text for hashing |
| `server/lib/run-checks.ts` (new) | run approved commands, record results by commit |
| `server/lib/run-report.ts` (new) | read and validate `.seshmux/report.json` |
| `server/lib/runs.ts` (new) | `runs.json` store |
| `server/lib/run-engine.ts` (new) | stage transitions, the only writer of run state |
| `server/lib/run-prompts.ts` (new) | prompt text for roles, repairs and the lead |
| `server/lib/agent-slots.ts` (new) | machine-wide limit and turn taking |
| `server/routes/runs.ts` (new) | run actions from the user |
| `lib/client/needs-you.ts` (new) | pure: what needs the user |
| `components/{NeedsYou,RunStrip,ModelSelect}/` (new) | board parts |

---

### Task 1: Models reach every launch

**Files:** Modify `server/lib/providers/{types,claude,codex}.ts`, `server/session-start.ts`, `server/lib/live-ledger.ts`, `server/lib/restore.ts`, `server/lib/review.ts` (`defaultAsk`). Test: `test/providers/models.test.ts`, `test/server/session-start.test.ts`, `test/server/live-ledger.test.ts`.

**Interfaces, produces:**
```ts
interface ModelOption { id: string; label: string }
// AgentProvider
models(): Promise<ModelOption[]>;
// ProviderCommands; both work on interactive, resume and headless argv
withModel(argv: string[], model: string): string[];
withoutSubagents(argv: string[]): string[];
// StartSessionInput and LedgerEntry
model?: string; noSubagents?: boolean;
export async function checkModel(provider: ProviderId, model: string): Promise<void>; // throws for the user
```

- [ ] **Step 1: Confirm the CLIs.** `claude --help`, `codex --help`, `codex exec --help`, `codex resume --help`. Claude: `--model=<id>` and `--disallowedTools=Agent,Task,Workflow`, inserted straight after the binary. Codex: `-c model="<id>"` and `--disable multi_agent`, placed where `exec` and `resume` both accept them. Claude models are the aliases `haiku`, `sonnet`, `opus`, `fable`. Codex models come from `~/.codex/models_cache.json` (`models[].slug`, `display_name`); an unreadable file gives `[]`.
- [ ] **Step 2: Write failing tests:**
  - `withModel` keeps `--` and everything after it last, for fresh, freshPrompt, resume and headlessPlan argv of both providers.
  - a model id starting with `-` or holding a space makes `checkModel` throw; an id not in `models()` throws; when `models()` is empty, a well-formed id passes.
  - `startSession({model:'haiku', noSubagents:true})` spawns argv with both and writes both to the ledger.
  - `startSession({resumeId})` takes them from the caller; `reconcile` passes the entry's values to `startSession`.
- [ ] **Step 3: Run, see them fail, implement, see them pass:** `npx vitest run test/providers/models.test.ts test/server/session-start.test.ts test/server/live-ledger.test.ts test/server/restore*.test.ts`
- [ ] **Step 4: Commit** `feat(models): pass a chosen model to every launch and restore`

### Task 2: Single tasks with a model and Start now

**Files:** Modify `server/lib/tasks.ts`, `server/lib/task-start.ts`, `server/routes/tasks.ts`, `server/lib/lead-tools.ts`, `server/lib/bridge/lead-mcp.ts`, `lib/client/api.ts`, `components/TaskModal/`, `components/AgentsView/AgentsView.tsx`. Create `components/ModelSelect/`. Test: `test/routes/routes-tasks.test.ts`, `test/server/plans.test.ts`.

**Interfaces, produces:**
```ts
// Task
model?: string; name?: string; runId?: string; role?: RunRole; // role and runId only inside a run
type RunRole = 'harness' | 'foundation' | 'builder';
GET /api/models -> { [provider]: ModelOption[] }
POST /api/leads { projectId, model? }
<ModelSelect provider value onChange /> // first option: "CLI default"
```

- [ ] **Step 1: Failing tests:** a task's model reaches `startSession`; an unknown model gives 400; with an active run (injected `activeRun(projectId)`), a task without `runId` starts with `base` undefined and no contract in its prompt; without a run, plan behaviour is unchanged; a lead's extra agent during a run gets the run's id, role `builder` and the builder model.
- [ ] **Step 2: Implement.** TaskModal gains the model choice, and two buttons: `Add task` and primary `Start now` (create, then `startTask`). Start lead agent gains a model choice. The lead's instructions say to suggest one agent when one can do the work.
- [ ] **Step 3:** run both test files and `npx tsc --noEmit`. **Commit** `feat(tasks): choose a model and start in one step`

### Task 3: One board for everything

**Files:** Modify `components/AgentsView/`, `lib/client/{status-rollup,task-board,api}.ts`, `server/routes/term.ts`. Create `lib/client/needs-you.ts`, `components/NeedsYou/`. Test: `test/client/{needs-you,status-rollup,task-board}.test.ts`, `test/routes/routes-term.test.ts`.

**Interfaces, produces:**
```ts
export function mergeLive(cards: AgentCardData[], live: LiveSession[], statuses: Record<string, NIStatus>): AgentCardData[];
// AgentCardData.tabId becomes optional: no tab is open here for that agent
export type NeedKind = 'plan' | 'commands' | 'question' | 'waiting' | 'blocked' | 'exhausted' | 'lead' | 'unverified' | 'ready';
export interface Need { id: string; projectId: string; kind: NeedKind; text: string; ptyId?: string; taskId?: string; runId?: string }
export function needsYou(items: BoardItem[], plans: Plan[], runs: Run[]): Need[];
```

- [ ] **Step 1: Failing tests:** a live agent without a tab gets one card under its project; one with a tab gets exactly one; scratch shells get none; clicking a card without a tab opens it and clears its dismissal; a waiting agent, and a lead's unapproved plan, each give one need; filtering to project A keeps A's needs and counts the others.
- [ ] **Step 2: Implement.** Refresh live sessions on mount, on `session-bound`, and when a terminal opens or closes. The top counter uses the same merged cards. Filter is a `Select` with `All projects` first, saved in localStorage `seshmux-agents-project`; a saved project that no longer exists falls back to all. Needs you sits above the boards and is hidden when empty; filtered, it shows `N more in other projects`.
- [ ] **Step 3:** tests, `npm run lint:styles`, tsc. **Commit** `feat(agents): every running agent on one board, with a project filter and Needs you`

### Task 4: The structured plan

**Files:** Create `server/lib/run-spec.ts`. Modify `server/lib/plans.ts`, `server/lib/lead-tools.ts`, `server/lib/bridge/lead-mcp.ts`, `server/routes/tasks.ts`. Test: `test/server/run-spec.test.ts`, `test/server/plans.test.ts`.

**Interfaces, produces:**
```ts
interface RunModel { provider: ProviderId; model: string }
interface PlanCheck { id: string; name: string; proves: string; command?: string; expect?: 'pass' | 'fail' }
interface PlanAgent { key: string; role: RunRole; name: string; goal: string; checks: string[]; owns: string[]; after: string[] } // after: keys
interface RunSpec {
  why: string; models: { harness?: RunModel; foundation?: RunModel; builder: RunModel; reviewer: RunModel };
  setup?: string; checks: PlanCheck[]; agents: PlanAgent[];
  reviewers: ('security' | 'correctness' | 'performance')[]; atOnce: number; repairRounds: number;
}
export function parseSpec(input: unknown): RunSpec;                 // throws for the user
export function specProblem(spec: RunSpec): string | null;          // ownership, waits, cycles, roles
// Plan gains spec?: RunSpec; approval hash = contract + branch + JSON of spec
```

- [ ] **Step 1: Failing tests for `specProblem`:** overlap between two builders that can run together is refused and allowed when one waits for the other; unknown key, cycle, builder without paths, more than one harness or foundation, a builder owning a harness or foundation path, a role in use without a model, no checks, `atOnce` outside 1 to 10, `repairRounds` outside 0 to 5, and a spec without a shared branch are each refused with a message naming the agent.
- [ ] **Step 2: Failing tests for plans:** changing any spec field clears approval; a plan saved before this change, with no spec, stays approved; `propose_plan` with a spec during a run cannot remove or re-scope a started agent.
- [ ] **Step 3: Implement,** tests pass. **Commit** `feat(plans): agents, models and checks are part of the approved plan`

### Task 5: Check commands and reports

**Files:** Create `server/lib/run-checks.ts`, `server/lib/run-report.ts`. Test: `test/server/run-checks.test.ts`, `test/server/run-report.test.ts`.

**Interfaces, produces:**
```ts
interface CheckResult { checkId: string; commit: string; ok: boolean; output: string; at: number; by: 'command' | 'reviewer' | 'user' }
export async function commandsHash(dir: string, spec: RunSpec, commands: PlanCheck[], harnessOwns: string[]): Promise<string>; // setup, commands, and git blob ids under harnessOwns at HEAD
export async function runChecks(dir: string, opts: { setup?: string; commands: PlanCheck[]; approved: string; hash: () => Promise<string>; timeoutMs?: number }): Promise<{ results: CheckResult[]; setupError?: string }>;
interface AgentReport { status: 'done' | 'blocked'; commit: string; summary: string; notTested: string[]; questions: string[]; commands?: { checkId: string; command: string; expect: 'pass' | 'fail' }[] }
export async function readReport(dir: string, head: string): Promise<{ report?: AgentReport; problem?: string }>;
```

- [ ] **Step 1: Failing tests with real git repos in temp folders:** pass, fail and timeout (whole process tree killed, also on Windows); output keeps the last 8,000 characters; `HEAD` moving during a run throws the result away; a hash that differs from `approved` runs nothing and throws `ApprovalChanged`; setup runs first, again only when a lockfile's blob id changes, and its failure returns `setupError` with no results; a report that is missing, over 64 KB, not JSON or for another commit gives `problem`.
- [ ] **Step 2: Implement.** Commands get the user's environment without `SESHMUX_*` variables. `.seshmux/` is ignored by git in the worktree, so the report never enters a commit.
- [ ] **Step 3:** tests pass. **Commit** `feat(runs): run approved checks and read agent reports`

### Task 6: The run engine

**Files:** Create `server/lib/runs.ts`, `server/lib/run-engine.ts`, `server/lib/run-prompts.ts`. Modify `server/lib/review.ts`, `server/lib/task-start.ts`, `server/index.ts`. Test: `test/server/run-engine.test.ts`, `test/server/runs.test.ts`.

**Interfaces, produces:**
```ts
type Stage = 'harness' | 'foundation' | 'build' | 'integrate' | 'review' | 'ready';
type RunStatus = 'running' | 'approve-commands' | 'lead' | 'user' | 'paused' | 'blocked' | 'exhausted' | 'ready' | 'stopped';
interface Defect { id: string; check: string; location: string; expected: string; actual: string; owner: string; kind: 'data' | 'security' | 'other'; failedCheck?: boolean; repeat?: boolean; accepted?: { by: 'lead' | 'user'; reason: string } }
interface Decision { from: string; question: string; answer: string; why: string; by: 'lead' | 'user'; at: number }
interface Run { id: string; projectId: string; spec: RunSpec; stage: Stage; status: RunStatus; note?: string; round: number; taskIds: Record<string, string>; commandsApproved?: string; commands: PlanCheck[]; results: CheckResult[]; defects: Defect[]; seen: string[]; decisions: Decision[]; questions: { id: string; text: string; options: string[]; recommendation: string }[]; instructions: string; startedAt: number }
createRunEngine(deps): {
  startRun(projectId): Promise<Run>; tick(): Promise<void>;
  approveCommands(id): Promise<void>; answer(id, questionId, text): Promise<void>;
  acceptFailure(id, reason): Promise<void>; oneMoreRound(id): Promise<void>;
  pause(id): Promise<void>; resume(id): Promise<void>; stop(id): Promise<void>;
  decide(projectId, decision: StageDecision): Promise<void>; // the lead
}
```
`tick()` is serialized, idempotent and does at most one transition per run. It is called on task, status and plan changes, every 5 seconds while a run is active, and at server start.

- [ ] **Step 1: Failing tests with fake agents, real store and real git:**
  - happy path through every stage, and a plan without harness, foundation and reviewers going straight to build.
  - harness: commands wait for the user and none runs before approval; after approval, a result on the starting code that differs from the expected one goes back to the harness, and its fix needs approval again.
  - foundation's files are refused to builders; a sent-back foundation reruns the checks of merged work.
  - a blocked builder is retried once with the lead's answer, then needs the user.
  - in a run, a review with only unverified checks merges; outside a run it still waits for the user.
  - integrate: failures are routed by owner; an owner not in the plan becomes `blocked`; a check without a command goes to the reviewer, and unverified goes to the user.
  - same `owner|check|location` after a repair sets `repeat`, and the message says the last fix did not work.
  - rounds used up gives `exhausted`; one more round, accept and stop each work.
  - the lead cannot accept a failed check, or a `data` or `security` finding, and cannot proceed with one uncovered.
  - unapproved plan, pause and stop: nothing starts, merges or advances; agents keep running.
  - a new engine on the same files, after each stage's save, finishes without a second agent or a second merge.
  - `ready` only when every check has a passing or user-accepted result on the shared branch's current head.
- [ ] **Step 2: Implement.** The contract is followed by the decisions in every prompt, with the user's answers marked as final. `decisions.md` and `lessons.md` in `<repo>/.seshmux/` are written from the store and never read back, except lessons, which are given to the next lead.
- [ ] **Step 3:** tests pass, tsc. **Commit** `feat(runs): stages with gates, repairs and restart`

### Task 7: The limit across projects

**Files:** Create `server/lib/agent-slots.ts`. Modify `run-engine.ts`, `components/Settings/Settings.tsx`. Test: `test/server/agent-slots.test.ts`.

**Interfaces, produces:** `export function pickNext(waiting: { projectId: string; taskId: string; since: number }[], working: { projectId: string }[], limit: number): string[]`. Setting: `agentLimit`, default 8, 1 to 30.

- [ ] **Step 1: Failing tests:** never over the limit; the project with fewest working agents goes first, then the oldest; hand-started tasks count but are never held back; an idle or waiting agent does not hold a slot; reviewers count while they run.
- [ ] **Step 2: Implement,** tests pass. **Commit** `feat(runs): share one agent limit between projects`

### Task 8: The lead: decisions and Plan with agents

**Files:** Modify `server/lib/{leads,lead-tools}.ts`, `server/lib/bridge/{lead-mcp,lead-socket}.ts`, `server/routes/tasks.ts`, `app/page.tsx`, the tab's status bar component. Test: `test/server/lead-tools.test.ts`, `test/routes/routes-tasks.test.ts`.

**Interfaces, produces:**
```ts
tool decide_stage { proceed, answers: {question, answer, why}[], accept: {defectId, reason}[], forUser: {question, options, recommendation}[], instructions, lessons? }
POST /api/leads/promote { projectId, ptyId, model? } -> StartSessionResult
```

- [ ] **Step 1: Failing tests:** promote refuses a busy chat, a provider that cannot lead, a session without an id, and a project with a live lead or active run; it saves the lead, ends the old terminal, then resumes the same session with the tools; if the resume fails, the lead is removed and the session is resumed without them; `decide_stage` outside the `lead` status is refused; a lead that is closed shows as a need.
- [ ] **Step 2: Implement.** The button is `Plan with agents`, in the tab's status bar, with a confirm that says the terminal closes and reopens and the conversation is kept. The old tab is replaced in place.
- [ ] **Step 3:** tests pass. **Commit** `feat(lead): turn a chat into the lead, and decide between stages`

### Task 9: Runs on the board

**Files:** Create `server/routes/runs.ts`, `components/RunStrip/`. Modify `components/{PlanModal,AgentsView,NeedsYou}/`, `lib/client/api.ts`, `server/index.ts`. Test: `test/routes/routes-runs.test.ts`, `test/client/needs-you.test.ts`.

**Interfaces, produces:** `POST /api/runs/:id/{approve-commands,answer,accept,retry,pause,resume,stop}`; `GET /api/tasks` gains `runs`.

- [ ] **Step 1: Failing route tests:** each action reaches the engine; a wrong state gives 409 with a readable message; approving a plan with a spec starts its run once, also on a double click.
- [ ] **Step 2: Implement.** PlanModal shows why, agents grouped by what runs side by side, owned files, models and checks, all editable. The commands approval shows each command, what it proves and its expected result on the starting code, and says that a check such as `npm test` also runs code the agents wrote. The strip is `Harness ✓  Foundation ✓ (1 repair)  Build 2/4  Integrate  Review`; selecting a stage shows its agents, results and defects. Ready shows results, accepted failures and what was not tested, beside Finish branch.
- [ ] **Step 3:** tests, `npm run lint:styles`, tsc, style-guardian. **Commit** `feat(agents): follow and steer runs from the board`

### Task 10: Prove it and document it

- [ ] **Step 1:** README Agents view section and `docs/HANDOFF.md`, including known limits.
- [ ] **Step 2:** `env -u SESHMUX_BIN npm test`, `npx tsc --noEmit`, `npm run build`, provider-auditor. All clean.
- [ ] **Step 3:** whole-branch review by a fresh reviewer; fix confirmed findings with a test each.
- [ ] **Step 4: Live run.** Create `~/Documents/GitHub/recipe-box` (Next.js). Every Claude role on Haiku, Codex off, plus a single task in another throwaway repo. Check in the browser: plan, approval, commands, each stage, a restart mid-build, Needs you, the filter and Ready. Confirm from the transcripts that every agent used Haiku.
- [ ] **Step 5:** push the branch. The user decides on the PR.
