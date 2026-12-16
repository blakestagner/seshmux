# seshmux — Development Handoff

Read this first. It replaces the pre-build handoff (which opened with "nothing has been coded yet" — true in July 2026, now badly out of date).

**Status: shipped.** `seshmux` is published on npm and installs clean on a fresh machine. CI runs ubuntu, macOS and Windows × node 20/22, about 1,700 tests.

---

## Where things are

| | |
| --- | --- |
| npm | `seshmux` — published; `npm view seshmux version` for the latest |
| `main` | version **0.9.2** as of 2026-12-16 |
| Tests | `npm test` = lint:styles gate, then vitest |
| CI | `.github/workflows/ci.yml` — ubuntu + macOS + Windows × node 20/22. Installs tmux, because the daemon's tmux-tier tests **silently SKIP** without it (a CI that gates on nothing looks green). |

## Current work: the Agents view (updated 2026-12-16)

Goal: a board per project, and a lead agent that can start other agents and see them all working.

| Step | State |
| --- | --- |
| 1. Board per project, with each agent's latest thoughts on its card | merged, #75 |
| 2. Each tab matched to its own session | merged, #76 |
| 3. Saved tasks | merged, #77 |
| 4. Lead agent | built on `feat/lead-agent` |
| 5. Review loop | built on `feat/lead-agent` |
| 6. Plans, shared branch, tasks that wait | built on `feat/lead-agent` |

**Lead agent.** A normal Claude session started with its own MCP config file (`server/lib/leads.ts`), so nothing goes into the user's global config. Its tools are `propose_plan`, `start_agent`, `list_agents`, `message_agent` and `review_agent` (`server/lib/bridge/lead-mcp.ts`, `server/lib/lead-tools.ts`). `start_agent` only saves a To do card; the user pressing Start is the approval. `message_agent` reaches only agents the lead suggested, and only while idle, because typing at a question would answer it. One lead per project, at most 10 unfinished suggestions.

**File ownership.** `Task.owns` lists the only paths an agent may change. The lead can't suggest two unfinished agents with overlapping paths, unless one waits for the other. Review compares the branch's changed files with the list using git, so it doesn't depend on the reviewer noticing. It is checked at review, not enforced while the agent works.

**Review loop** (`server/lib/review.ts`). A verdict is tied to a commit and goes stale when the code changes. Defects go back to the worker, at most 3 reviews, and the loop stops early if the worker answers without a new commit. Evidence is shown at merge. Loops live in memory, so a server restart ends them.

**Plans** (`server/lib/plans.ts`). The contract is `<repo>/.seshmux/contract.md`. Approval is a hash of its text in `plans.json`, so any edit, including one made straight in the file, needs approval again. The lead's agents can't start while the plan is unapproved.

**Shared branch.** It has its own worktree, so merges never touch the user's checkout. `Task.base` records it, and reviews compare against it. A review merges by itself only when every check is "met"; with an unverified check the user presses Merge. The exact reviewed commit is merged. A conflict is undone and sent back to the agent. The user finishes the branch through the normal workspace finish, and the plan notices because the worktree is gone.

**Tasks that wait** (`Task.after`, `server/lib/task-start.ts`). Start marks the task `queued`. It starts when everything it waits for is done: after a merge, an edit, a plan approval or a server start. A deleted dependency still blocks, because its work never arrived.

Rules: an idle agent means Review, never Done. A task is done when the user says so, or when its reviewed work is merged into the shared branch. Only the user merges into their own branch.

### How it fits together

- `lib/client/task-board.ts` `boardItems` pairs a task with its agent and picks the column: To do, Idle, Working, Waiting, Review, Done.
- The **server** owns the tab/session match and announces it with `session-bound`. New Claude sessions launch with an id seshmux chose. Codex and `claude --continue` can't take one, so they are matched by exact folder when their transcript first appears.
- A goal goes in the launch command when the provider has `freshPrompt` and, on Windows, the CLI is a real `.exe` and the prompt is under 16,000 characters. Otherwise nothing is typed, since that could answer a folder-trust question, and the card shows **Send goal**.

### Known limits

- Two Codex agents started in one folder can be swapped if the older one is prompted first.
- After `/clear`, a tab stays on the old session until reload. Reload doesn't fix it if another Claude agent shares the folder. A newer session is only followed if it began after the tab's own went quiet, so an agent in a plain terminal in the same folder is normally not mistaken for it.
- The reviewer sees only what is committed and is read-only, so a check such as "tests pass" usually stays unverified and needs the user's Merge.
- A lead agent is Claude only.
- A queued task whose goal can't go in the launch command waits for **Send goal**.
- `createCodexLineParser` doesn't read the `item_completed` records Codex 0.174 writes.
- On Windows, a restored tab with no known project shows its full path (`split('/')` in `app/page.tsx`).
- **Send goal** has only been tested with a fake agent.

### Testing notes

- A global install can be a separate copy, not a link to the repo. Then a repo build does not change it. Check with `ls -la "$(npm root -g)/seshmux"`. To try a branch, stop the installed app and run `npm run build && node bin/seshmux.js` from the repo.
- Every test file gets its own config dir (`test/isolate-config-dir.ts`). Before #76, tests wrote to the real `~/.config/seshmux`.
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
bin/seshmux.js      supervisor: daemon lifecycle, port, auth token, relaunch loop, self-update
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
