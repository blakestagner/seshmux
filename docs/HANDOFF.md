# seshmux — Development Handoff

Read this first. It replaces the pre-build handoff (which opened with "nothing has been coded yet" — true in July 2026, now badly out of date).

**Status: shipped.** `seshmux` is published on npm and installs clean on a fresh machine. CI runs ubuntu, macOS and Windows × node 20/22, about 1,700 tests.

---

## Where things are

| | |
| --- | --- |
| npm | `seshmux` — published; `npm view seshmux version` for the latest |
| `main` | version **0.10.0** once #80 is merged; 0.9.2 is the last one on npm (checked 2026-12-26) |
| Tests | `npm test` = lint:styles gate, then vitest |
| CI | `.github/workflows/ci.yml` — ubuntu + macOS + Windows × node 20/22. Installs tmux, because the daemon's tmux-tier tests **silently SKIP** without it (a CI that gates on nothing looks green). |

## Current work: agent runs (updated 2026-12-18)

Goal: a board for every agent, a lead agent that plans, and seshmux carrying out an approved plan in stages. Everything below is on `feat/lead-agent`. The design is `docs/superpowers/specs/2026-12-18-agent-runs-design.md`, and the build plan is in `docs/superpowers/plans/` under the same date.

| Step | State |
| --- | --- |
| Board per project, sessions matched to tabs, saved tasks | merged, #75 to #77 |
| Lead agent, review loop, plans, shared branch, tasks that wait | on the branch |
| Runs: structured plan, stages, checks, models per role, Needs you, Plan with agents | on the branch |
| A live run with real agents | done on 2026-12-18: Claude Haiku 5.5, macOS, a small Next.js app, from plan to Ready |
| Codex as lead | the next PR |

Rules: an idle agent means Review, never Done. Only the user merges into their own branch. Nothing is typed into an agent that is not idle, because it would answer a question. A gate that can't get an answer stays closed.

### How it fits together

| File (`server/lib/` unless noted) | Owns |
| --- | --- |
| `run-engine.ts` | The only writer of run state: ticks, jobs, following a changed plan, and what the user and the lead may do |
| `run-agents.ts` | One agent of a run: start, report, review, merge, and work sent back to it |
| `run-head.ts` | Where the shared branch must be, and the question when someone else moved it |
| `run-stages.ts` | The gates: when a stage is finished, repairs, and which decisions the lead may take |
| `runs.ts` | The `Run` type and `runs.json`, one run per project |
| `run-spec.ts` | The structured part of a plan: reading and validating it |
| `run-checks.ts` | Running approved commands, and the hash their approval is tied to |
| `file-scope.ts` | The files each agent may change, saved for the hook that refuses other edits while it works |
| `run-report.ts` | Reading `.seshmux/report.json`, which each run agent writes |
| `run-lessons.ts` | What a run records (`Run.record`) and its section in the project's `.seshmux/lessons.md`, which the next lead and its agents read as `earlierRuns` |
| `run-folder.ts` | Which folders a run uses: any session opened there follows the plan, and their worktrees can't be finished |
| `run-files.ts` | What the user can choose when an agent needs a file of another agent |
| `run-prompts.ts` | Every prompt of a run, and reading the reviewers' replies |
| `sole-server.ts` | Which server acts on runs when two use one config folder: the one that holds `lead.sock` |
| `agent-slots.ts` | The limit across projects, and who is next |
| `plans.ts` | The contract file, approval, the shared branch, and merging into it |
| `tasks.ts`, `task-start.ts` | Saved tasks, and starting an agent for one |
| `review.ts` | Reviewing one task. The loop for tasks outside a run, and the single review a run uses |
| `leads.ts`, `lead-tools.ts`, `bridge/lead-mcp.ts` | The lead's record, its tools, and their descriptions |
| `lead-promote.ts` | Plan with agents: ends a chat's terminal and resumes the session as the lead |
| `server/routes/{tasks,runs}.ts` | Tasks, plans and leads; the user's actions on a run |
| `lib/client/{task-board,needs-you,runs,promote}.ts` | Pure board logic: columns, Needs you, the stage strip, the button |

**A run.** `harness -> foundation -> build -> integrate -> review -> ready`. Stages the plan does not use are skipped. A tick runs every 5 seconds, and after each job and each action on a run. It moves each run at most one step, then saves it. Slow work (starting an agent, a review, the checks) is a job outside the tick. Its result is dropped if the run was paused or its plan changed meanwhile, except when its effect is already out there (an agent was started or told something). Jobs live in memory: after a restart the saved state asks for the same job again, so each must be safe to repeat.

Its status says who it waits for: `running`, `approve-commands`, `lead`, `user`, `paused`, `blocked`, `exhausted`, `ready` or `stopped`. After harness, foundation, build, integrate and review it waits for the lead's `decide_stage`. The lead is asked twice, then the user is told. When the user answers a question the lead asked after a stage, the lead must decide again (`run.answered`): after the checks a change goes in `fix`, which makes it an open finding of the file's owner, with the usual repair, checks, recheck and round limit. What the user asked for (`wanted`) only the user can leave. A question about an open finding is tied to it (`RunQuestion.finding`): "Leave it as it is" accepts it for the user, and any other option is the extra round that repairs it. While a run goes on, `start_agent` refuses files that an agent of the run owns. When the lead says no with nothing open, or without acting on the user's answer, it is asked once more with the facts (`run.refused`), and its second no stops the run for the user. A lead keeps the tools it was opened with, so it sends their version (`LEAD_TOOLS` in `lead-socket.ts`); when that is too old, its decision is not used and the run tells the user to close and reopen the lead. Raise the number when `decide_stage` gets a field the server counts on. From Ready, `ask-change` goes the same way. The lead itself is launched without editing tools (`withoutEditing`). Uncommitted files in the folder of the shared branch stop the run with a question, before merges, checks and reviews (`run-head.ts`); a run that is ready only asks once it goes on. A ready run from before this, with an answer nobody acted on, asks the user about it (`askLost`). `ready` needs every check passed, or accepted by the user, on the current commit. The user accepts failures one at a time. Findings of the extra reviewers get 2 rounds of fixes (`REVIEW_ROUNDS` in `run-stages.ts`).

**The shared branch** may only move by the engine's own merges of work that passed its review. On any other commit, or when its folder is on another branch, the run stops and asks the user. They keep the commits or stop the run. Putting the branch back also lets the run go on. Kept commits make every check and every reviewer in the plan run again.

**An agent in a run** goes `todo -> working -> review -> merging -> merged`, or `blocked`. Its report decides, never the fact that it went quiet, and a report for another commit does not count. One missing report gets one reminder. A blocked agent gets one answer from the lead, then the user is asked. After 3 reviews with problems it is stuck and needs the user, who can let it try again, or accept its open findings with a reason (`acceptReview`). That needs every check met and no file of another agent changed, and merges exactly the reviewed commit.

**A review** fails on a blocking finding, a check that is not met, or a file outside the agent's paths. Minor findings are kept in `task.review.minor` and shown to the lead the last time it decides. Each review gets the earlier rounds and the agent's answers, as data. An open finding only goes away when a reviewer says it is solved. An agent may change only its own files, and one that owns none may change nothing. The lead can't allow more: it sends that work to a finished agent that owns the files (`sendTo` in `decide_stage`, or else the foundation).

**Files of other agents** (`run-files.ts`). A question about a blocked agent gets two more options when git or the plan shows that it is about a file of another, finished agent: let it change exactly those files (`AgentState.granted`, which the ownership check and the prompts honour), or send the work to the owner (`AgentState.waitsFor`: it waits, and then gets the result). Only choosing an option allows anything; a free answer does not, and the question says so. Both are checked again when the user answers. An agent that is out of reviews because of such files gets this question too, instead of only being stuck.

**Checks.** A result counts only for the commit the shared branch is on now, so every merge makes all checks run again. Approval covers the commands, the setup command and the harness's files, both committed and on disk. The user approves the hash they read (`commandsOffered`), so a change while they read is refused. So is anything the approval can't cover: links, ignored files, files git is told to hide. The user can also send a harness's commands back with a reason. A check without a command is judged by a reviewer, and the user is asked when the reviewer can't confirm it.

**Plans.** The contract is `<repo>/.seshmux/contract.md`. Approval is a hash in `plans.json`: of the contract alone when the plan has no agents, else of contract, branch and spec. A caller that leaves out the spec of a plan that has one is refused, so agents are never dropped or approved unseen. An agent that has started keeps its role, files and model. The shared branch has its own worktree, so merges never touch the user's checkout.

**Models.** `withModel` and `withoutSubagents` in `server/lib/providers/` add the options to any launch. The live ledger and the lead record keep them, so restores and resumes launch the same way. In the worktree of an active run's agent, or a folder inside it, `startSession` itself adds the model and the limit from the task, however the session is opened. It refuses another provider there, so handoff and cross-review to the other agent are refused too. Plain shells are not affected. `startSession` does not check that a model exists: its callers run `checkModel` first.

**Plan with agents.** The order in `lead-promote.ts` matters: every refusal first, save the lead, end the terminal, wait until it is known to be gone, resume. A resume that fails reopens the chat as it was. If nobody can tell whether the old terminal is gone, nothing is resumed and the user gets the session id.

**Tasks of an active run** belong to the engine. Editing, finishing, reopening, deleting, reviewing or merging one is refused with a 409 until the run is stopped or its branch is finished, and so is `message_agent` from the lead, which answers questions through `decide_stage`. This also holds while the run is `ready`, because it can go on from there. The user can still start an agent the lead added, start one again whose terminal was closed, press Send goal, and decline a suggestion nobody started by deleting it.

**Finishing a worktree a run uses** (an agent's or the shared one) is refused in `workspaces.remove`, in every mode, until the run is `ready` or `stopped`. Ready has to be allowed, because **Finish branch** is how the user takes the result. `runs.json` and `tasks.json` are read strictly there: if they can't be read, nothing is removed, also not an ordinary worktree.

**Single tasks during a run** are marked `standalone` at start: default branch, no contract, also after the run ends. A task from before the run can't be merged into the branch the run uses.

**Sessions and tabs.** The server owns the match and announces it with `session-bound`. New Claude sessions launch with an id seshmux chose. Codex and `claude --continue` can't take one, so they are matched by exact folder when their transcript first appears. A goal goes in the launch command when the provider has `freshPrompt` and, on Windows, the CLI is a real `.exe` and the prompt is under 16,000 characters. Otherwise the card shows **Send goal**.

### Next PR: Codex as lead

- `canLead` in `leads.ts` decides who can lead: today a provider needs `withMcpConfig`, `withoutEditing` and `withSessionId`. `POST /api/leads` in `routes/tasks.ts` takes the first provider that has all three, so it needs a choice.
- Codex can't be given a session id at launch. So its lead must be saved once its session binds, because `liveLeads` and the resume lookup in `session-start.ts` match by session id.
- `writeLeadConfig` in `leads.ts` writes Claude-style JSON. Pass neutral data instead (command, arguments, environment) and let each provider's `withMcpConfig` format it. The token must never be on the command line.
- Codex 0.155.1 accepts `-c mcp_servers.<name>.*` overrides, including `default_tools_approval_mode="approve"`.
- Still to check: that Codex passes an MCP server's instructions to the model, and that it allows the 300 second wait of `list_agents`.

### Known limits

Runs:

- **An agent can still sign itself in, but not with a plain request, and it shows.** The page holds no secret any more. A browser signs in with a one-time link (`/login?k=…`, 60 seconds) and then needs two things for every `/api/*` call and websocket: an HttpOnly cookie and a page key in localStorage. Two, because browsers send a cookie to every port of 127.0.0.1, so also to an agent's dev server that the user opens. Code: `server/lib/web-login.ts`, `web-guard.ts`, `login-socket.ts`, `bin/lib/login.js`. What remains: an agent runs as the same OS user, so it can do what `seshmux` does. It can run `seshmux login` or ask the login socket for a link, add an entry to `web-sessions-<port>.json` that counts after the next server start, read the browser's own files, or talk to the daemon's socket. Every sign-in with a link is logged by the server and shown in the pages that are open at that moment. If no page is open, only the log has it. The other three ways are not shown. So the approvals protect against mistakes and shortcuts, not against an agent that sets out to attack the app. That needs another OS user or a sandbox for agents.
- To sign out every browser, stop the server, delete `web-sessions-<port>.json` in the config folder and start it again. There is no button for it. A sign-in lasts 90 days.
- The engine's own merges and new worktrees in a run ignore the project's git hooks, because agents can write those. So a project that prepares worktrees in `post-checkout` needs a setup command in the plan.
- **Finish branch** never runs git hooks for its merge (hooks folder off, fsmonitor off), because agents write the branch and deciding which of its files git would run as a hook was a list that could only be got wrong. When the project has hooks, the result carries `hooksNote` and the app says so; a project that relies on `post-merge` (for example to install packages) runs it by hand after finishing. Tools that run from their own config during other git commands (lefthook, pre-commit) are not involved in the merge.
- **Merge drivers and filters.** A tracked `.gitattributes` can name a driver or filter, but the command comes only from the git config, which git never takes from a branch. So a branch alone can't make git run a new program, and seshmux leaves them on, because turning them off would break git-lfs. Two things do get past this. A command the user configured that runs a file of the repository (`./scripts/merge.sh`) runs that file as the checkout has it. And all worktrees share the repository's `.git/config`, which the file ownership does not protect: an agent with a shell, or with an edit by absolute path, can define a driver there, as it can change any other file of the user.
- Saved data that can't be read (`StoreReadError` in `json-store.ts`) is never taken for empty: a tick does nothing, and routes answer 503. An invalid `tasks.json` counts as unreadable until the user repairs or moves it, because a run without its tasks would make them again. The other stores read invalid JSON as empty, and copy the file to `<file>.corrupt` before they replace it.
- Two live runs so far, both with Claude on macOS: recipe-box and trip-budget. The second went on after a reboot had closed an agent's terminal, and reached Ready on 2026-12-26. Three more on Windows 11 on 2026-12-29 (pr80-probe, Claude Haiku), all to Ready, with signed merges, a question to the user and a server restart in between. Codex agents inside a run, and Linux, are untested.
- Only tested with fake agents: **Send this to** the owner of a file, the lead's `sendTo`, **Accept as it is**, **Leave it as it is** on a finding, the question about uncommitted files, and the message about a lead that is older than the server.
- A lead has no editing tools, but it can still change files with shell commands. Its instructions forbid that. In the folder of the shared branch the run notices it, elsewhere nothing does.
- A lead that is older than the server is only noticed when it calls `decide_stage`.
- The plan's `policy` (`autoFix`, `autoRounds` 0 to 5) lets a run take the lead's recommended repair of a finding without asking, one round each, counted in `Run.autoUsed`. `autoFix` with `autoRounds` 0 does nothing. Ready lists what it decided.
- `.seshmux/lessons.md` is local to one checkout (`.seshmux/.gitignore` ignores it), holds at most 3,000 characters per run, and is a record, not an instruction: prompts quote it inside `<earlier-runs>`.
- Live on 2026-12-23: compaction took a real lead from 226k to 20k tokens in 26 s. A page reload lost bracketed paste in agent terminals (fixed in `TerminalPane`); mouse tracking and other modes the TUI set once are still lost after a reload in the tmux tier.
- A script run with extra arguments (`npm run lint -- --ignore-pattern x`) does not count as run, so it is listed under "Not checked" and in the lessons. That is on purpose for `npm test -- one-file`, and wrong for the lint case seen live.
- Finishing a run's branch leaves its agents' tabs, processes and worktrees until the user presses **Clean up** in the project's header on the board (`clean-up.ts`). It skips an agent that is not idle, has a side shell open or has uncommitted files, and says which. The policy acting on a finding was not seen in the live runs (no case arose), only in tests. The scope hook refused a real Claude Haiku's write on 2026-12-26 (CLI 2.1.358), outside a run.
- The terminal takes OSC 52 clipboard writes (`lib/client/osc52.ts`) once, within 1.5 s of a mouse selection (or Ctrl+C on it) in that pane, while the program has the mouse, and never answers a read. Seen on the real page: a drag in a fullscreen Claude Code copied the selected text. Nothing of the Windows copy and paste work was run on Windows.
- Two tmux servers can end up sharing the one default socket path (a new one starts while the old one's socket file is gone). Only one is reachable then; the other's sessions keep running but can't be found again after a daemon restart.
- An agent of the board has no tab or grid tile unless the user opens it from its card, and that tab is gone again after a reload. Chats, workspaces and new projects can be started on a chosen model.
- After a server restart, finished agents show as working for up to a minute, until the status classifier has seen them be quiet.
- A lead over 100k tokens is told to `/compact` before the engine asks it something (`LEAD_COMPACT_AT`), once per question. It can still pass 100k while it answers, or between questions when the user talks to it. Text the user left unsent in the lead's input is sent together with the command, as with any prompt. Worked in a live run on 2026-12-26: about 50 s, and the lead then carried out the user's answers.
- A review starts again from the beginning after a server restart.
- Files the user lets an agent change stay allowed until the run ends.
- The scope hook refuses edits in every checkout of the project but the agent's own, also by absolute path. An edit with the shell is not refused, and outside its worktree the review does not see it.
- Prices in `store/usage.ts` are typed in by hand (2026-12-26). They leave out fast mode and data residency.
- The engine's own merges are signed when `commit.gpgsign` is on. When that fails or takes over 20 seconds (a passphrase, a key to touch), the merge is made unsigned and the run says so at Ready. A signing program named in the repository's own config is ignored in every merge seshmux makes, because agents can write that file: it has to be in the global config. A repository that requires signed commits then refuses the branch.
- The lead can send one stage back 3 times, plus the extra rounds the user allows; then the user is asked. A change of the plan, a change asked for at Ready and commits the user keeps give the run its repair rounds again.
- After Stop, starting the same plan again takes over the merged agents whose role, goal, checks and files are the same. Everything else is done anew.
- Stop ends the check command that runs. A server that is killed hard leaves its check commands running.
- Output without the question does not end `waiting`: the hub reads the drawn screen again (`lookAgainSoon` in `events-hub.ts`), after 0.3 s and up to 8 s when the question keeps being there. So a status can stay on waiting for some seconds after an answer. The screen is drawn from at most 4 MB of scrollback, so a question that stays open while more than that is printed is lost.
- A launch command over 15,000 bytes runs without tmux (`TMUX_ARGS_MAX` in `session-start.ts`), because tmux refuses it.
- After a daemon restart, tmux sessions keep their ptyId. Two that already had the same one, from a restart before this change, still share a status hook until they are reopened.
- A lead gets `.seshmux/notes.md` at the start of each conversation, also after `/clear`, from a SessionStart hook (`providers/lead-hook.ts`), and keeps it with `save_notes` (at most 8,000 characters, the version before is `notes.previous.md`). The hook also says which conversation the terminal is on, and `listLeads` moves the lead's record and the ledger there. Leads opened before this change have neither until they are reopened. A lead that is closed right after `/clear`, before any message, can't be reopened: a new lead gets the same notes. How well a lead keeps the notes depends on the model. Anyone who can write in the project folder can change them, so they are passed on as a record and not as an instruction.
- Two servers that start within seconds of each other after a reboot can both restore the same session.
- "Not checked" at Ready can list too much: a check that does the same with other arguments does not count for a script. `lint:css` is not listed when `lint` exists, and packages are only found through `workspaces` in package.json.
- The lead may ask about minor notes once in the last stage, all together. After an answer there it is told not to, because each repair is read again and brings new ones; they are listed at Ready. That is a rule in its prompt, not enforced; the live lead followed it on 2026-12-26.
- Minor notes at Ready may be solved already. They say so, because nothing knows which ones are.
- Only Claude can lead. A Codex agent in a run needs **Send goal**, because Codex can't take its goal at launch.
- A user who types `/model` changes that agent's model. Plan with agents does not see such a change: it passes only a model seshmux launched the chat with.
- Codex exits on a feature name it doesn't know. A version without `multi_agent_v2` would not start a run agent.
- Approval does not cover project code that a check runs, such as the tests behind `npm test`.
- `.env` and other ignored files are copied into a worktree only when the project's `.worktreeinclude` names them (gitignore syntax, as in Claude Code; `copyIncluded` in `workspaces.ts`), because the user decides which secrets an agent gets. Without that file, checks that need them fail.
- While an agent works, file ownership is only enforced for Claude's editing tools (a PreToolUse hook passed with `--settings`, `providers/scope-hook.ts`, fed by `file-scope.ts`). Shell commands and Codex agents are only checked at review. The hook fails open, also when the user's settings have `disableAllHooks`.
- Plan with agents also closes the chat's side shells, and takes at least 2.5 seconds, because the resumed chat must stay open that long to count.
- Reopening a closed lead does not check that it stays open. Leads saved before their folder was recorded are resumed from the project folder.
- Run worktrees are kept until the user cleans them up. The agents of a run that was stopped before their work was merged are not offered for that.
- Plans with agents need git 2.38 or newer, for `git merge-tree --write-tree`. An older git is refused when the run starts.
- Only one server per config folder acts on runs, reviews and queued tasks. Another one, such as a dev server beside the installed app, refuses plans and run actions with a message, and takes over when the first one stops.
- If the user keeps outside commits and the plan has no reviewers, nobody reviews them. The question says so.
- With `autoFix`, the policy also takes the lead's recommended repair for a `data` finding. The agent is told to make what the reviewer expected true, and the recheck judges by that. Security findings, and whatever comes back after a finding of the security reviewer, always go to the user.
- A Claude session that seshmux starts with a chosen model gets `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` through `--settings`, so the CLI's advisor tool can't bring in a stronger model than the plan allows. A session on the CLI default keeps the user's advisor. Sessions opened before this change keep it until they are reopened.
- Claude Code cuts an MCP server's instructions at 4,096 characters. The lead's are kept under that by a test; before 2.1.296 the limit was 2,048, so an older CLI loses the second half.
- The lead can have at most 10 unfinished agents that it suggested (`MAX_WORKERS` in `lead-tools.ts`).

Tasks and sessions:

- The review loop of a task outside a run lives in memory, so a server restart ends it. Its reviewer is read-only, so a check such as "tests pass" usually stays unverified and needs the user's Merge.
- A session that ends with an error is reopened at the next server start, not at once. Any exit code other than 0 counts as a crash.
- Closing a tab, and the cleanup at shutdown (`server/index.ts`), forget sessions by terminal id alone. A crashed session that had the same id is forgotten too, and is not reopened.
- Windows can't delete a folder that a process works in. git then deletes the files, forgets the worktree and fails on the folder. `removeWorktree` in `workspaces.ts` finishes that, and says so when a program outside seshmux holds the folder for over 10 seconds; the same choice again completes it. **Finish** closes the workspace's own terminals first, only on Windows.
- Git for Windows deletes through a junction, so `removeWorktree` unlinks every link in the worktree first.
- Windows passes a paste on key by key, so Enter waits 1 ms per character there (`enterDelay` in `task-agents.ts`). A goal of 6,000 characters takes 6 seconds to send.
- Two Codex agents started in one folder can be swapped if the older one is prompted first.
- After `/clear`, a tab follows to the new conversation once that has its first message (`startedByClear`, `ledger-binding.ts`), unless another agent of the same provider runs in the folder. A `/clear` in a plain terminal in the same folder, while the tab's agent is the only one seshmux knows there, is mistaken for the tab's own. After a reload any newer session counts, if it began after the tab's own went quiet. Codex tabs only follow on reload.
- `createCodexLineParser` doesn't read the `item_completed` records Codex 0.174 writes.
- **Send goal** worked with a real Codex 0.167 on Windows on 2026-12-29. It refuses while Codex asks whether to trust the folder. A question that no pattern in `providers/manifests/` knows would still get the goal typed into it.
- The question layout of Claude's multiple-choice prompt is only tested with a hand-written screen. A Codex agent that quotes a question may show as waiting after a server restart.
- After a server restart or a page reload, idle agents can show as working for some seconds, until their screen was read.
- A page that is older than the server offers a reload, but only in the installed app, and only for tabs opened after this is installed. Not tried with a real update: do that in the release check, with a second tab open.

### Testing notes

- Run tests use real git repos and the real store, but fake agents and reviewers. Plan with agents is tested with fake terminals only. So green tests say nothing about how a real agent follows the prompts: the live run found many problems that they had not.
- A global install can be a separate copy, not a link to the repo. Then a repo build does not change it. Check with `ls -la "$(npm root -g)/seshmux"`. To try a branch, stop the installed app and run `npm run build && node bin/seshmux.js` from the repo.
- Every test file gets its own config dir and its own tmux server (`test/isolate-config-dir.ts`). Before #76, tests wrote to the real `~/.config/seshmux`.
- `routes-projects-live.test.ts` fails when the repo is in a temp folder, because the server hides projects there.
- Running tests from a terminal inside seshmux fails 3 cases in `bridge-registry.test.ts`, because `SESHMUX_BIN` is set there. Use `env -u SESHMUX_BIN npx vitest run …`.
- Known flake: `routes-env.test.ts` can time out under full load. macOS CI jobs also get cancelled when GitHub has no runner; rerun those.

---

### Shipped in 0.1.6 and 0.1.7

- `seshmux update` CLI updater.
- **Grid workspace** (PR #21) — multi-terminal grid view; handoff notes in `docs/local/handoffs/`.
- **Customizations authoring** (PR #23) — create/edit skills & agents from the modal, Polish + Make-it-for-me.
- **Marketplace** (PR #24) — browse/install community skills, agents, plugins; `claude plugin` CLI behind the `pluginCommands` provider seam; worktree folding (`.claude/worktrees/*` sessions fold into parent project).
- Dev server is `tsx watch` now — server edits hot-restart, no manual bounce.

Queued next: marketplace safety verification — spec at `docs/superpowers/specs/2026-07-15-marketplace-safety-design.md`.

Publishing is manual (`npm publish` from `main`) using the granular npm token in `~/.npmrc` (account has 2FA; the token bypasses it).

---

## Architecture (as built)

Three pieces, one npm package. `bin/seshmux.js` supervises everything.

```
bin/seshmux.js      supervisor: daemon lifecycle, port, login link, relaunch loop, self-update
  ├─ seshmuxd       daemon/ — owns every session. Plain Node, zero build. Protocol FROZEN at 1.
  │    ├─ holder    daemon/holder.js — one per non-tmux session; OWNS the PTY (see below)
  │    └─ tmux tier `tmux attach-session` as the PTY, rehydrated from `tmux ls`
  └─ server         server/ — Fastify + built Next UI. Stateless. Safe to kill/restart/update.
```

### The invariant everything else serves

**Nothing may kill a live agent session.** The server is disposable, the daemon is not, and the *sessions* are sacred.

- **Server** restart/update → sessions untouched (the daemon owns them).
- **Daemon** restart/crash/upgrade → sessions untouched, because the daemon **does not own the PTY**. A holder (or tmux) does.

That second half is new. Before it, a machine without tmux had sessions living *inside* the daemon that died with it — and a real user lost every running agent to exactly that.

### Holders (`daemon/holder.js`) — read before touching the daemon

```
  daemon  (restartable, owns nothing)
    │  unix socket
    └─ holder  (detached, setsid, SIGHUP ignored — survives everything)
         └─ pty (claude)   ← the session lives HERE
```

- The holder owns the PTY, keeps a byte-capped ring buffer, and accepts exactly one client.
- The daemon is a **client**. On startup, `rehydrateHolders()` scans `<configDir>/holders/*.json`, checks pid liveness, reconnects, and re-registers under the **original ptyId**. ID stability is load-bearing: the server and browser hold ptyIds.
- A second client on one holder is refused (`busy`) — no double-attach.
- The holder cleans up its socket + json on PTY exit (short grace once a client has learned the exit code, long grace otherwise so a reconnecting daemon can still get it).
- Verified by `kill -9` on the daemon: holder and PTY survive, a fresh daemon re-adopts them, and output produced while no daemon existed is replayed on reattach.

**What still does NOT survive:** a machine reboot, or `kill -9` on a holder itself. That's the same bar tmux sets.

### tmux is optional now

It buys `tmux attach` from a plain terminal and deep `capture-pane` scrollback (the `history` RPC). It is **not** what durability rests on. First run without tmux explains the consequence and offers to install it (`offerTmux()` in `bin/seshmux.js`); declining is remembered.

---

## Self-update (where the real bugs lived)

The button installs the package, the server exits 75, the supervisor relaunches it, and the **daemon upgrades itself** — but only when `canSafelyRestartDaemon()` proves nothing dies. If something would die, it **defers and retries every 60s** until it's safe (`scheduleDaemonUpgrade`). No command to type, nothing lost.

Five bugs lived in this path. **Every one was invisible to a green test suite** and only appeared when a real user ran a real install. Re-read these before touching it:

1. **The published tarball could ship an incomplete dependency closure.** `build-standalone.sh` built on top of a dirty `.next` and called itself idempotent. Two `npm pack` runs on the *same commit* produced 1,952 and 14,034 files. The lean one installs fine and then dies at boot on `MODULE_NOT_FOUND`. Fixed with `rm -rf .next` first. **Never publish from a dirty tree.**
2. **Version read as `0.0.0` for every real user.** It came from `$npm_package_version`, which npm sets only under `npm run …` — never for `npx seshmux` or the global bin.
3. **A global install classified as `local`**, which hides the update button entirely. `detectInstallMethod` realpath'd argv but not `npm prefix -g`, so any symlinked prefix (macOS `/tmp`, homebrew `/usr/local`) missed.
4. **The button announced releases it couldn't install.** `npm i -g seshmux@latest` re-resolves that tag through npm's **cached packument** → `ETARGET`. **Always pin the exact version the check resolved, with `--prefer-online`.**
5. **After updating, the app reported the old version forever.** `require('../package.json')` caches, and the supervisor deliberately outlives updates. Use `readFileSync`.

---

## Hard rules that actually bite

(`CLAUDE.md` has the full list.)

1. Daemon protocol **frozen at 1**. Holders are an *internal* daemon↔holder link; the daemon↔server wire never changed.
2. Nothing may kill daemon-owned PTYs during an update.
3. No `~/.claude` / `~/.codex` paths or agent binary names outside `server/lib/providers/`.
4. Text styled ONLY via `styles/typography.scss` `t-*` mixins (`npm run lint:styles` enforces).
5. **Workspace finish (`server/lib/workspaces.ts`) is a data-loss path.** `git worktree remove` deletes gitignored files even without `--force`. Preserve them to `.seshmux/leftovers/`; **never name-match which files "matter"** — that heuristic shipped four consecutive data-loss bugs (`.env`, `dev.sqlite`, `terraform.tfstate`, a Firebase service-account key).
6. Codex work: schema-discover against real `~/.codex/sessions` files. Never guess fields.
7. **Dev server runs on :4800.** 4700 belongs to the installed app, and `bin/seshmux.js` treats a healthy server on its port as "already running" and just opens a browser at it — so a dev server on 4700 **silently impersonates the real app**. This cost hours: a stale dev bundle was mistaken for a broken release.

---

## Known gaps (written down so they aren't rediscovered)

- **Flaky suite — events-hub part FIXED 2026-07-15.** The hook-timing flakes were write→sleep(300ms)→assert races (two stacked: a chunk written before the monitor attached was lost forever, and the async hook-read classify could outrun the sleep on loaded CI). Replaced with condition-based waiting + a re-writing probe (`writeUntil` in `test/server/events-hub.test.ts`); conditions key on `getStatusExplain` because attachPty's `'working'` seed makes bare status broadcasts a false signal. Still open: `EMFILE` from the file watcher under parallel load (fd exhaustion, likely). Not chased.
- **Daemon fan-out.** `attach` subscribes the *socket*, and the daemon writes **every** PTY's output to **every** subscribed client; the ptyId filter lives in the client. Correct but wasteful with many sessions. (An old test asserted otherwise — that guarantee never existed; it passed by winning a race.)
- **Pre-holder sessions.** Anyone on ≤0.1.4 with a running plain PTY still has a fragile session. The update defers rather than killing it, so it heals once that session ends.
- **`mockup.html` is retired** as a design reference — it holds four mutually exclusive variants and cannot be a spec. Source of truth is `styles/tokens.scss`: theme (dark|light) × accent (teal|iris), default **iris**.
- **No release automation.** Publishing is manual: bump on a branch, merge, `npm publish` from `main`.

---

## How to work on this

```bash
npm run dev          # :4800 (NOT 4700 — hard rule 7)
npm test             # lint:styles gate + vitest
npx tsc --noEmit     # run it; it has caught callers the tests missed
```

**Test against reality, not mocks.** Every serious bug here survived a green suite and died the moment something real touched it:

- The tmux-tier test raced its own pane teardown — deterministic on Linux, flaky on macOS. **CI on a second OS found it.**
- Concurrent workspace creates rejected under `git worktree add`'s locks: 4 concurrent creates, one rejection, every run **on Linux**, never on macOS.
- The entire self-update saga needed **two real published versions and a real button press** to surface.
- `tsc` caught a third caller of a changed function that 565 passing tests did not.

When a change's failure mode is *data loss* rather than degradation, attack it: `kill -9` it, restart it twice, check for orphans. A passing test is not proof.
