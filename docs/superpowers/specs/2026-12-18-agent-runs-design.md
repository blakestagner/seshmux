# Agent runs: design

Status: approved by the user on 2026-12-18. Build order: board, Needs you and model choice first, then the staged runs.
Branch: `feat/lead-agent`. Ships as one PR together with the lead agent work already there.

## Why

The user wants to run many agents on several projects at the same time and follow all of them on one board, filtered by project when needed. A large change should need them only to approve a plan and answer the few questions that are truly theirs. A one-line change should cost one agent and no ceremony.

Source material: the user's own playbook and walkthrough of a multi-agent run built at work (harness, foundation, parallel builders, integration, review, chief of staff).

## Goals

1. Two sizes of work: a **single task** (one agent) and a **run** (a staged plan).
2. Model choice is part of the approved plan, per role, and seshmux enforces it.
3. After plan approval a run proceeds by itself through gates that are code, not prompt text.
4. Nothing counts as done until a separate check confirms it on the current commit.
5. Runs in several projects at once, on one board, with one list of everything that needs the user.

## Not goals

- A dollar cap. Limits are models, agent count and repair rounds.
- Built-in database cloning, page rendering or other project-specific tools. A run's harness agent builds what its project needs.
- Replay, token charts or a timeline.
- Opening or merging pull requests.
- A Codex lead, and live proof of Codex in a run. Both come in the next PR.

## What would make this a failure

- A small change being pushed through stages.
- A gate that an agent can talk its way past.
- The user having to watch terminals to find out which agent is stuck.
- Any agent merging into the user's own branch.

## Approaches considered

| Approach | Trade-off |
|---|---|
| **seshmux runs the stages (chosen by the user)** | Gates are code. Agents stay live terminals and Codex can take part. Most code of the three. |
| The lead agent runs the stages | Less code, but gates are instructions a cheap model can skip. |
| Claude's Workflow tool | Closest to the walkthrough's script, but Claude only and without live terminals. |

## 1. Two sizes of work

**Single task.** What exists today: goal, optional checks, one agent, its own worktree. New: a model choice and a **Start now** button in the New task dialog, so a small change is one dialog and one click. No plan, shared branch or stages are created. Review stays optional.

**Starting from a chat.** The normal way in is an ordinary Claude chat in the Tabs view. The user describes a feature and works out the scope there, then presses **Plan with agents** in that tab. The chat becomes the project's lead and keeps its whole conversation. Tools can only be given to a session at launch, so seshmux closes and resumes the same session with the lead tools. It does this only while the chat is idle, and says so first. If the resume fails, the chat is reopened as it was. The chat keeps its model unless the user picks another. A project has one lead: if a run is active, the button is off and says why. Start lead agent on the board stays, for starting from nothing.

**Codex as lead** is the next PR, not this one. The lead setup goes through the provider interface so that PR only adds the Codex side. Until then Plan with agents is not offered in Codex chats. Codex stays available as a worker and reviewer.

**Run.** Started through the project's lead agent, for work that needs several agents. The lead is told to suggest a single task when one agent can do the work, and a run only when the work splits into parts with separate files. Within a run, Harness, Foundation and the extra reviewers are optional, and the plan says which are used.

The user's own New task is always a single task. seshmux never turns one into a run. It starts from the project's default branch and stays outside an active run: it does not join the shared branch or make the run's results stale. An extra agent the lead suggests during a run does join it, uses the builder model, and may not own files of an unfinished agent. Plans without agents keep today's behaviour, where new tasks start from the shared branch.

## 2. The plan

The lead proposes it with `propose_plan`. The user can edit it. It holds:

- The contract text, as today: goal, decisions, what must not change, out of scope.
- The shared branch name. Required for a run.
- **Models per role:** harness, foundation, builder, reviewer. Each is a provider and a model.
- **Checks:** a name, what it proves, and, when known, the command that runs it.
- **Setup command** (optional): prepares a fresh worktree, such as `npm ci` (section 5).
- **Agents:** for each, its role, name, goal, checks, owned files and which agents it waits for.
- **Limits:** agents working at once and repair rounds (default 2).
- **Why this many agents:** one or two sentences. The lead chooses the number from the work: one builder per part that has its own files and can be checked alone, and no more. Parts that share files or wait for each other do not get faster with more agents. It also chooses which checkers the risk calls for. The plan shows which agents run side by side and which wait, and the user can change it before approving. The machine-wide limit (section 8) is the ceiling.

Approval covers all of this, by hash, as the contract does now. Any change needs approval again. Approval creates the agents' tasks and starts the run; the user does not press Start on each. An agent the lead suggests later, outside the plan, still waits for Start.

**Changing the plan during a run.** Agents already working finish their turn, but nothing new starts, merges or moves on until the user approves again. Merged work stays. Agents that have not started can be changed or removed; started ones cannot be removed or given other files. After approval every check runs again.

A plan without agents keeps today's behaviour exactly.

Validation before the plan can be proposed: no two agents that can run at the same time own overlapping paths, every wait exists and there are no cycles, every builder owns at least one path, and every model is one the provider accepts.

## 3. Model limits

- Each provider exposes the models it offers and how to put one in a launch command. This stays inside `server/lib/providers/`.
- Every launch seshmux makes for a run uses the model of its role, including reviewers, resumes, restores and repairs. A run agent without a model in the plan is refused, never launched on the CLI default.
- The lead starts before there is a plan, so the user picks its model when starting it.
- Run agents are launched without the tools that spawn subagents, because a subagent could use another model. The lead too. Codex has a feature switch for this (`multi_agent`); confirming it in a live session is part of the next PR.
- Known limit: a user who types `/model` in an agent's terminal changes that agent's model.

A Haiku-only run is a plan where every role is Claude Haiku and the lead is started on Haiku.

## 4. Stages

```
Harness -> Foundation -> Build -> Integrate -> Review -> Ready
```

Run state is saved to disk after every step. After a seshmux restart the run continues from the last saved step; a step that was running without a terminal, such as a review, is run again. A run can be paused, resumed and stopped by the user. Stopping closes no terminals and deletes nothing.

**Harness** (optional, alone). Builds the check scripts and writes no product code. It reports a command for each check and the expected result on unchanged code: passes, or fails because the feature does not exist yet. The user approves the commands (section 5). Only then does seshmux run each one on the shared branch, where nothing but the harness has changed, and compare. A difference goes back to the harness agent as a defect, and its fix needs approval again.

**Foundation** (optional, alone). Builds the shared layer and an interface document, committed to the shared branch. A separate reviewer checks it. After it is merged, its files and the document are frozen: no builder may own them. A builder that needs a change asks; the lead can send the foundation agent back, and then work merged before the change is checked again.

**Build.** Builders run in parallel on separate files, up to the limit. A builder that reports it is blocked is retried once, with the lead's answer. Each is reviewed as tasks are today, then merged into the shared branch.

**Integrate.** seshmux, not an agent, runs every check command on the shared branch's head. A check without a command, such as "the layout matches the old site", is judged by a read-only reviewer on that same commit. If the reviewer cannot confirm it, it goes to Needs you; it never passes silently. In a run, an unconfirmed check on a single agent's work does not hold up its merge, because it is judged again here. For failures, a read-only agent turns the output into defects, each with check, location, expected, actual and owner, where the owner must be an agent in the plan. Each owner gets its own defects. After repairs are merged, every check runs again. At most the plan's number of repair rounds.

**Review** (optional extras). Read-only reviewers look at the whole shared branch, one each for security, correctness and performance. The plan says which. Confirmed findings go to the owners as defects; then one reviewer looks only at the fixes. At most two rounds.

**Ready.** Every check passed on the current head, or the user accepted its failure. The user sees the result of each check, accepted deviations, what was not tested and any open risk, then presses Finish branch, which works as today.

**Repeat defects.** A defect with the same owner, check and location that returns after a repair is marked. The next repair message says the last fix did not work, and that the agent must reproduce the failure first and change approach, or say so.

**Stop states.** Accepted, blocked (needs the user) or exhausted (repair rounds used up). Blocked and exhausted appear under Needs you. An exhausted run offers one more round, accept the failure, or stop. Only the user can accept a failed check.

## 5. Check commands

seshmux runs these itself, outside any agent's permission prompts, so they need the user's approval.

- The user sees each command, what it proves and what it should do on the starting code, and approves them once. Nothing runs before that. Without a harness stage, commands come from the plan and are covered by its approval.
- Approval covers the command text and the content of the harness's files. If either changes, checks stop and approval is asked for again.
- A new worktree has no installed packages. The setup command runs there before the checks, and again when a lockfile changes. It is approved with the check commands. If it fails, the run is blocked; that is never a defect sent to a builder. Secrets such as `.env` are not copied.
- Commands run in the shared branch's worktree, or in the task's worktree before its review, with a time limit of 15 minutes. Output is saved, shortened, with the commit it ran on. A result for an older commit does not count.
- What approval does not cover: a check such as `npm test` also runs code the agents wrote. The approval screen says so.
- Reviewers are given the results, so a check like "tests pass" no longer ends as unverified.

## 6. Reports and questions

Each run agent writes `.seshmux/report.json` in its own worktree when it finishes or is stuck: status (done or blocked), commit, summary, what it did not test, and questions. A file works for both providers. seshmux validates it, and a report for another commit does not count. An agent that goes idle without a valid report is reminded once, then appears under Needs you.

## 7. The lead as chief of staff

After Harness, Foundation, Build, Integrate and Review, seshmux sends the lead the stage's reports, open defects and questions, and waits for its decision through a new tool. The decision holds: proceed or not, answers with reasons, accepted deviations, questions for the user with options and a recommendation, and instructions for the next stage.

- It decides anything inside the approved plan. It may not change scope, models, limits or the user's decisions.
- It may accept a leftover reviewer finding with a reason, never a failed check. Every finding has a kind, and seshmux refuses to let the lead accept one whose kind is data or security. It also refuses to proceed while a leftover finding is not covered.
- Decisions are given to every later agent. The lead's decisions only fill gaps: where one differs from the contract, the contract wins. Answers the user gives in seshmux win over both. seshmux keeps the real copy; `.seshmux/decisions.md` is a readable copy, so an agent editing it changes nothing.
- At the end it adds lessons to `.seshmux/lessons.md`, which the project's next lead is given.
- If the lead is closed or does not answer, the run waits and Needs you offers to reopen it.

## 8. Several projects at once

- One run per project, any number of projects.
- One limit for the whole machine on agents working at the same time, default 8, in Settings. Single tasks the user starts by hand are never held back by it, but they count. Waiting run agents start oldest first, taking turns between projects.

## 9. The board

```
[New task] [Start lead agent]                        Project: [All projects v]

NEEDS YOU (3)
 recipe-box   Approve 4 check commands                             [Review]
 sleep-site   Question: keep the old URLs?                         [Answer]
 seshmux      Builder "admin" is waiting in its terminal           [Open]

recipe-box    Harness ✓  Foundation ✓ (1 repair)  Build 2/4  Integrate  Review
              Haiku · 3 working                           [Plan] [Pause]
 TO DO | IDLE | WORKING | WAITING | REVIEW
```

- **Project filter:** All projects, or one. It is remembered. It filters boards and Needs you; when filtered, a count shows how many items need the user in other projects.
- **Needs you:** plan approvals, command approvals, the lead's questions for the user, agents waiting in their terminal, blocked and exhausted runs, and finished runs. Each has one action that resolves it or opens the right place.
- **Stage strip:** one per project with a run. Selecting a stage shows its agents, check results and defects.
- **Everything running is on the board.** A chat started in the Tabs view, however small, has a card under its project from the moment it starts, with no task or plan needed. Its card moves with its status like any other, and clicking it opens the chat. This covers every agent terminal seshmux is running, including ones whose tab is closed or was opened in another browser window. Agents started outside seshmux are not covered.
- Cards show the role and model.
- The empty board offers New task and Start lead agent, as now.

## Rules that stay

- Only the user merges into their own branch.
- Nothing types into an agent that is not idle at an empty prompt.
- Finishing a workspace stays a data-loss path: gitignored files are preserved, and worktrees are never removed without the user.
- Nothing may kill a daemon-owned terminal during an update. The daemon protocol is not touched.
- Agents keep the user's normal permission mode, so one may stop to ask. It then shows under Needs you.

## Done means

- Typecheck, style lint and tests pass on macOS, and CI passes on Linux and Windows.
- Tests cover: every gate refusing to proceed, model enforcement on each kind of launch, stale results, approval reset after a changed command or harness file, repeat defects, restart in each stage, and the limits across projects.
- A live run on a small recipe site with every Claude role on Haiku and Codex off, while a single task runs in another project. The user watches it on the board.
- README and `docs/HANDOFF.md` describe it.

## Left to the builder

Module layout, storage format, the exact words in prompts and the interface, how models are listed for each provider (checked against the real CLIs, never guessed), and where Needs you sits on a narrow screen.

Two calls differ from the user's walkthrough, to keep the gates out of an agent's reach: the lead cannot accept a failed check, and its decisions do not win over the approved contract.

Other calls made while writing this, for the user to check: single tasks stay outside an active run, no subagents inside runs, the report file, the machine-wide limit of 8, the 15 minute limit, decisions and lessons kept in `.seshmux/` outside git, and worktrees kept until the user removes them.

## Addendum, 2026-12-23: fewer questions, a lead that stays small, lessons, live file scope

Decided after the first live run. Four parts, each on its own, all in this PR.

### A. Run policy: fewer questions

The plan gets `policy`, shown in the plan dialog and covered by the approval hash like the rest of the spec.

- `autoFix` (boolean, default false). When the lead asks the user about an open finding (`RunQuestion.finding`) and recommends an option that repairs it, the run takes that option itself. It never takes "Leave it as it is".
- `autoRounds` (0 to 5, default 0). How many extra repair rounds a run may take by itself when it is out of rounds, before it asks.
- Both count against one budget of `autoRounds` per run. When it is used up, the run asks as today.
- Never decided by policy: approving commands, accepting a failed check, files of another agent, outside commits, uncommitted files, a question that is not tied to a finding, stopping.
- Every decision the policy took is recorded in `decisions` with `by: 'policy'`, and the Ready screen lists them first.

### B. A lead that stays small

Before the engine asks the lead for a decision, it looks at the size of the lead's conversation. Over `LEAD_COMPACT_AT` (100,000 tokens) and idle: it sends the provider's compact command first, waits until the lead is idle again, then asks. The provider interface gets `compactCommand?: string`; a provider without one is asked as today. It never compacts a lead that is not idle, and tries once per question. The prompt that follows already carries the run's facts, so nothing the run needs depends on what the summary keeps.

### C. Lessons from the run's own records

When a run becomes ready or is stopped, seshmux itself writes a section to `.seshmux/lessons.md`, from data and without a model: findings that came back in more than one round, checks that failed and how often, project scripts no check ran, what the user was asked and answered, what the policy decided, rounds used, and the lead's own lessons as before. The newest lessons are then put into the lead's planning answer (`propose_plan`) and into the prompts of agents whose files they name, as quoted data with a size limit. Nobody has to remember to read the file.

### D. File scope while an agent works

A run agent that the provider supports it for is launched with a hook that refuses an edit outside the files it owns or was granted, and tells it to report blocked with a question instead. Through the provider interface (`withFileScope?`); the allowed paths are read from a file seshmux keeps up to date, so a grant by the user counts at once. The review stays the gate: the hook fails open, covers editing tools only (not the shell), and a provider without it works as today.
