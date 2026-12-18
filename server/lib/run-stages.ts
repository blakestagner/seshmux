// The gates between the stages of a run: what must be true before it moves on, and what happens
// when it is not. Called by run-engine.ts while no agent of the run has work open.
//
// A result only counts for the commit the shared branch is on now. So after every merge all
// checks run again, without anything having to remember to reset them.

import { randomUUID } from 'node:crypto';
import { parseReview } from './review';
import type { CheckResult } from './run-checks';
import type { AgentReport } from './run-report';
import { commandsBackPrompt, judgePrompt, nameOf, parseDefects, recheckPrompt, repairPrompt, sendBackPrompt, stageReviewPrompt, triagePrompt } from './run-prompts';
import type { Apply } from './run-agents';
import { settleHead } from './run-head';
import { SEND_BACK, STAGES, type Defect, type Run, type RunQuestion, type StageDecision } from './runs';
import { git } from './workspaces';

const REVIEW_ROUNDS = 2;

/** What the stages may ask for. Each job has an id, so that it never runs twice at once. */
export interface Asks {
  headless(id: string, job: (ask: (prompt: string) => Promise<string>) => Promise<Apply>): void; // waits for a free place
  checks(): void;
}

export const headOf = async (run: Run): Promise<string> => (await git(run.dir, ['rev-parse', 'HEAD'])).trim();

/** The reviewers' findings nobody accepted. Failed checks are not findings: they have results. */
export const findings = (run: Run): Defect[] => run.defects.filter((d) => !d.failedCheck && !d.accepted);

const keyOf = (run: Run, role: 'harness' | 'foundation') => run.spec.agents.find((a) => a.role === role)?.key;

export function askLead(run: Run, asking: string[] = []): void {
  Object.assign(run, { status: 'lead', asking, leadTold: undefined, leadSilent: undefined, note: undefined });
}

function exhausted(run: Run, note: string): void {
  run.status = 'exhausted';
  run.note = note;
}

/** Gives an agent whose work was merged something to do again. */
export function reopen(run: Run, key: string, message: string): void {
  Object.assign(run.agents[key], { phase: 'working', message, base: run.head, attempts: 0, reminded: undefined, retried: undefined });
}

function nextStage(run: Run): void {
  const used = {
    harness: !!keyOf(run, 'harness'),
    foundation: !!keyOf(run, 'foundation'),
    build: true,
    integrate: true,
    review: run.spec.reviewers.length > 0,
    ready: true,
  };
  if (run.stage === 'harness') Object.assign(run, { round: 0, extraRounds: 0 });
  do run.stage = STAGES[STAGES.indexOf(run.stage) + 1];
  while (!used[run.stage]);
}

/** The harness's commands take the place of the plan's, and need the user's approval. */
export function setCommands(run: Run, commands: NonNullable<AgentReport['commands']>): void {
  const next = run.commands.map((c) => {
    const given = commands.find((x) => x.checkId === c.id);
    return given ? { ...c, command: given.command, expect: given.expect } : c;
  });
  const replaced = next.filter((c, i) => c.command !== run.commands[i].command || c.expect !== run.commands[i].expect).map((c) => c.id);
  if (replaced.length) run.commandsApproved = undefined;
  // What another command did says nothing about this one, not even on the same commit.
  run.results = run.results.filter((r) => !replaced.includes(r.checkId));
  run.accepted = run.accepted.filter((a) => !replaced.includes(a.checkId));
  run.defects = run.defects.filter((d) => !d.failedCheck || !replaced.includes(d.check));
  run.commands = next;
}

// ---- repairs

function sendDefects(run: Run, defects: Defect[]): void {
  for (const d of defects) {
    // Without the line number, which moves when the file changes.
    const seen = `${d.owner}|${d.check}|${d.location.replace(/(:\d+)+$/, '')}`;
    if (run.seen.includes(seen)) d.repeat = true;
    else run.seen.push(seen);
  }
  for (const owner of new Set(defects.map((d) => d.owner))) {
    reopen(run, owner, repairPrompt(run, defects.filter((d) => d.owner === owner)));
  }
}

const resultAt = (run: Run, id: string, commit: string): CheckResult | undefined =>
  run.results.find((r) => r.checkId === id && r.commit === commit);
const isAccepted = (run: Run, id: string, commit: string) =>
  run.accepted.some((a) => a.checkId === id && a.commit === commit);

/** Every check passed, or the user accepted its failure, on this commit. */
export const isProven = (run: Run, head: string): boolean =>
  run.commands.every((c) => resultAt(run, c.id, head)?.ok || isAccepted(run, c.id, head));

/** True when every check passed, or its failure was accepted, on exactly this commit. Otherwise acts on it. */
async function checksPass(run: Run, head: string, asks: Asks, contract: string): Promise<boolean> {
  const withCommand = run.commands.filter((c) => c.command);
  if (withCommand.length && !run.commandsApproved) {
    run.status = 'approve-commands';
    return false;
  }
  if (withCommand.some((c) => !resultAt(run, c.id, head))) {
    asks.checks();
    return false;
  }
  const toJudge = run.commands.filter((c) => !c.command && !resultAt(run, c.id, head));
  if (toJudge.length) {
    asks.headless('judge', async (ask) => {
      const reply = parseReview(await ask(judgePrompt(run, contract, toJudge, head)), {
        checks: toJudge.map((c) => ({ text: c.name, done: false })),
      });
      return (now) => {
        for (const [i, check] of toJudge.entries()) {
          const { result, evidence } = reply.checks[i];
          if (result === 'unverified') {
            now.questions.push({
              id: randomUUID(),
              text: `The reviewer could not confirm "${check.name}" (${check.proves}). ${evidence} Is it true?`,
              options: ['Yes', 'No'],
              recommendation: '',
              check: { id: check.id, commit: head },
            });
          } else setResult(now, { checkId: check.id, commit: head, ok: result === 'met', output: evidence, at: Date.now(), by: 'reviewer' });
        }
      };
    });
    return false;
  }
  const failed = run.results.filter((r) => r.commit === head && !r.ok && !isAccepted(run, r.checkId, head));
  if (!failed.length) {
    run.defects = run.defects.filter((d) => !d.failedCheck || d.accepted);
    return true;
  }
  if (run.round >= run.spec.repairRounds + run.extraRounds) {
    const names = failed.map((r) => run.commands.find((c) => c.id === r.checkId)?.name ?? r.checkId);
    exhausted(run, `After ${run.round} repair rounds these checks still fail: ${names.join(', ')}`);
    return false;
  }
  asks.headless('triage', async (ask) => {
    const defects = parseDefects(await ask(triagePrompt(run, contract, failed)), run, failed.map((r) => r.checkId));
    return (now) => {
      now.defects = [...now.defects.filter((d) => !d.failedCheck || d.accepted), ...defects];
      now.round += 1;
      sendDefects(now, defects);
    };
  });
  return false;
}

function setResult(run: Run, result: CheckResult): void {
  run.results = [...run.results.filter((r) => r.checkId !== result.checkId), result];
}

/** The approved commands must do on the starting code what the harness said they would. */
async function harnessStage(run: Run, asks: Asks): Promise<void> {
  const commands = run.commands.filter((c) => c.command);
  if (!commands.length || run.baseline) return askLead(run);
  if (!run.commandsApproved) {
    run.status = 'approve-commands';
    return;
  }
  const head = await headOf(run);
  if (commands.some((c) => !resultAt(run, c.id, head))) return asks.checks();
  const wrong = commands.flatMap((c): Defect[] => {
    const r = resultAt(run, c.id, head)!;
    // A command that never ran has not shown that the feature is missing.
    if (!c.expect || (!r.broken && r.ok === (c.expect === 'pass'))) return [];
    return [
      {
        id: randomUUID().slice(0, 8),
        check: c.id,
        location: c.command!,
        expected: `${c.expect} on the starting code`,
        actual: r.broken ? `it could not run: ${r.output.slice(-600)}` : r.ok ? 'it passed' : `it failed: ${r.output.slice(-600)}`,
        owner: keyOf(run, 'harness')!,
        kind: 'other',
        failedCheck: true,
      },
    ];
  });
  if (!wrong.length) {
    run.baseline = true;
    run.defects = [];
    return;
  }
  run.defects = wrong;
  if (run.round >= run.spec.repairRounds + run.extraRounds) {
    exhausted(run, 'The check commands still do not do what they should on the starting code');
    return;
  }
  run.round += 1;
  run.results = []; // they say nothing about the repaired commands
  run.commandsApproved = undefined;
  sendDefects(run, wrong);
}

async function reviewStage(run: Run, head: string, asks: Asks, contract: string): Promise<void> {
  const open = findings(run);
  if (!run.reviewed) {
    const left = run.spec.reviewers.filter((kind) => run.reviewedBy[kind] !== head);
    for (const kind of left) {
      asks.headless(`review-${kind}`, async (ask) => {
        const found = parseDefects(await ask(stageReviewPrompt(run, contract, kind, head)), run);
        return (now) => {
          now.reviewedBy[kind] = head;
          // Also drops what it found on an older commit, or before a restart.
          now.defects = [...now.defects.filter((d) => d.accepted || d.check !== kind), ...found.map((d) => ({ ...d, check: kind }))];
        };
      });
    }
    if (!left.length) run.reviewed = head;
    return;
  }
  if (run.reviewed !== head) {
    const from = run.reviewed;
    asks.headless('recheck', async (ask) => {
      const found = parseDefects(await ask(recheckPrompt(run, contract, open, from, head)), run);
      return (now) => {
        now.reviewed = head;
        now.defects = [...now.defects.filter((d) => d.accepted || d.failedCheck), ...found];
      };
    });
    return;
  }
  if (!open.length && !run.heads.includes(head)) run.heads.push(head); // also what the user had kept was read
  if (!open.length || run.reviewRounds >= REVIEW_ROUNDS + run.extraRounds) return askLead(run);
  run.reviewRounds += 1;
  sendDefects(run, open);
}

/** One step of the current stage. All its agents are finished. */
export async function step(run: Run, asks: Asks, contract: string): Promise<void> {
  if (run.stage === 'harness' || run.stage === 'foundation') {
    if (!keyOf(run, run.stage)) return nextStage(run);
    return run.stage === 'harness' ? harnessStage(run, asks) : askLead(run);
  }
  if (run.stage === 'build') return askLead(run);
  const head = await headOf(run);
  if (run.stage === 'ready') {
    if (isProven(run, head)) run.status = 'ready';
    else run.stage = 'integrate';
    return;
  }
  if (!(await checksPass(run, head, asks, contract))) return;
  if (run.stage === 'review') return reviewStage(run, head, asks, contract);
  askLead(run);
}

// ---- decisions

/** Who gets the lead's instructions when work goes back: the agent it names, or else the foundation. */
function ownerFor(run: Run, named: string | undefined): string | undefined {
  const finished = Object.keys(run.agents).filter((k) => run.agents[k].phase === 'merged');
  if (!named) {
    const foundation = keyOf(run, 'foundation');
    return foundation && finished.includes(foundation) && (run.stage === 'foundation' || run.stage === 'build') ? foundation : undefined;
  }
  const key = finished.find((k) => [k, run.taskIds[k], nameOf(run, k)].includes(named));
  if (!key) throw new Error(`sendTo must be the key of a finished agent: ${finished.join(', ') || 'there is none now'}. You gave ${named}.`);
  if (!run.asking.length && (run.stage === 'integrate' || run.stage === 'review')) {
    throw new Error('In this stage, sendTo only works while an agent is blocked. seshmux sends failed checks and findings to their owners itself.');
  }
  return key;
}

/** Throws a message for the lead when it decides something that is not its to decide. */
export function applyDecision(run: Run, d: StageDecision): void {
  const accept = d.accept.map(({ defectId, reason }) => {
    const defect = run.defects.find((x) => x.id === defectId && !x.accepted);
    if (!defect) throw new Error(`There is no open finding ${defectId}`);
    if (defect.failedCheck) throw new Error(`${defectId} is a failed check. Only the user can accept it.`);
    if (defect.kind !== 'other') throw new Error(`${defectId} is about ${defect.kind}. Only the user can accept it.`);
    if (!reason.trim()) throw new Error(`Give a reason for accepting ${defectId}`);
    return { defect, reason };
  });
  const open = findings(run).filter((x) => !accept.some((a) => a.defect === x));
  const back = !d.proceed || !!d.sendTo;
  if (!back && !run.asking.length && open.length) {
    throw new Error(`These findings are still open: ${open.map((x) => x.id).join(', ')}. Accept each one with a reason, or use proceed false.`);
  }
  if (back && !d.instructions.trim()) throw new Error('Say in instructions what must change');
  const sendTo = back ? ownerFor(run, d.sendTo) : undefined;

  const at = Date.now();
  for (const { defect, reason } of accept) {
    defect.accepted = { by: 'lead', reason };
    run.decisions.push({ from: run.stage, question: `Accepted: ${defect.location}, ${defect.actual}`, answer: 'Left as it is.', why: reason, by: 'lead', at });
  }
  for (const a of d.answers) run.decisions.push({ from: run.stage, ...a, by: 'lead', at });
  run.questions.push(
    ...d.forUser.map((q) => ({ id: randomUUID(), text: q.question, options: q.options, recommendation: q.recommendation })),
  );
  run.instructions = d.instructions;
  run.sendTo = sendTo;
  run.decided = back ? 'back' : 'proceed';
  run.status = run.questions.length ? 'user' : 'running';
  run.note = undefined;
}

/** Does what the lead decided, once the user answered what it passed on. `blocked` = the agents it was asked about. */
export function carryOut(run: Run, blocked: string[], answer: (run: Run, key: string) => string): void {
  const { decided, asking, stage } = run;
  const owner = decided === 'back' ? (run.sendTo ?? ownerFor(run, undefined)) : undefined;
  const now = owner ? run.agents[owner] : undefined;
  // The user sent it something too, and that is being reviewed or merged: first finish that.
  if (now && !now.stuck && (now.phase === 'review' || now.phase === 'merging')) return;
  Object.assign(run, { decided: undefined, sendTo: undefined, asking: [] });
  for (const key of blocked) {
    const state = run.agents[key];
    if (owner && key !== owner) {
      state.waitsFor ??= { agent: owner, told: '' };
      if (state.waitsFor.agent === owner) state.waitsFor.told = [state.waitsFor.told, run.instructions].filter(Boolean).join('\n\n');
    }
    Object.assign(state, { phase: 'working', message: answer(run, key), retried: true });
  }
  if (decided === 'proceed') {
    if (!asking.length) nextStage(run);
    return;
  }
  if (stage === 'harness' && !asking.length) {
    run.baseline = undefined;
    run.commandsApproved = undefined;
    reopen(run, keyOf(run, 'harness')!, sendBackPrompt(run));
  } else if (owner && now) {
    // Already working on what the user sent: then it gets both.
    if (now.phase === 'merged') reopen(run, owner, sendBackPrompt(run, undefined, owner));
    else Object.assign(now, { phase: 'working', message: [now.message, sendBackPrompt(run, undefined, owner)].filter(Boolean).join('\n\n') });
  } else if (stage === 'review' && findings(run).length) {
    exhausted(run, `The reviewers' findings are not solved. The lead says: ${run.instructions}`);
  } else if (!asking.length) {
    run.status = 'blocked';
    run.note = `The lead does not want to go on: ${run.instructions}`;
  }
}

/** The user does not want these commands. The harness has to report new ones, which are offered again. */
export function sendBackCommands(run: Run, reason: string): void {
  const harness = keyOf(run, 'harness');
  if (!harness) throw new Error('These commands are from the plan. Change them there.');
  reopen(run, harness, commandsBackPrompt(run, reason));
  run.decisions.push({ from: run.stage, question: SEND_BACK, answer: 'No', why: reason, by: 'user', at: Date.now() });
  Object.assign(run, { status: 'running', commandsApproved: undefined, note: undefined });
}

export async function useAnswer(run: Run, question: RunQuestion, answer: string, text: (run: Run, key: string) => string): Promise<void> {
  // The chosen option is the first line; a note may follow.
  const choice = answer.split('\n')[0].trim();
  if ((question.check || question.moved) && !question.options.includes(choice)) {
    throw new Error(`Choose one of: ${question.options.join(', ')}`);
  }
  if (question.moved) await settleHead(run, question, choice);
  if (question.check) {
    const ok = choice === 'Yes';
    setResult(run, { checkId: question.check.id, commit: question.check.commit, ok, output: answer, at: Date.now(), by: 'user' });
  }
  const agent = question.agent && run.agents[question.agent];
  if (agent && agent.phase === 'blocked') Object.assign(agent, { phase: 'working', message: text(run, question.agent!), attempts: 0 });
}

export type AcceptTarget = { checkId: string; defectId?: undefined } | { defectId: string; checkId?: undefined };

/** The user accepts one failed check or finding as it is on this commit. True when nothing is open any more. */
export async function accept(run: Run, reason: string, target: AcceptTarget): Promise<boolean> {
  // Also checked here, because an empty target must never be read as "everything".
  if (!!target?.checkId === !!target?.defectId) throw new Error('Choose one failed check or one finding to accept');
  const commit = await headOf(run);
  const harness = run.stage === 'harness'; // there a "failure" is a command that does not do what it said
  const failed = harness ? [] : run.results.filter((r) => r.commit === commit && !r.ok && !isAccepted(run, r.checkId, commit));
  const open = harness ? run.defects.filter((d) => !d.accepted) : findings(run);
  const checks = failed.filter((r) => r.checkId === target.checkId);
  const defects = open.filter((d) => d.id === target.defectId || (harness && d.check === target.checkId));
  if (!checks.length && !defects.length) throw new Error('There is nothing like that to accept. Look at the run again.');

  for (const r of checks) {
    run.accepted.push({ checkId: r.checkId, commit, reason });
    for (const d of run.defects) if (d.failedCheck && d.check === r.checkId) d.accepted ??= { by: 'user', reason };
  }
  for (const d of defects) d.accepted = { by: 'user', reason };
  const names = [
    ...checks.map((r) => run.commands.find((c) => c.id === r.checkId)?.name ?? r.checkId),
    ...defects.map((d) => `${d.location}, ${d.actual}`),
  ];
  run.decisions.push({ from: run.stage, question: `Accepted: ${names.join('; ')}`, answer: 'Left as it is.', why: reason, by: 'user', at: Date.now(), ...(checks.length && { commit }) });
  const done = checks.length === failed.length && defects.length === open.length;
  if (done && harness) run.baseline = true;
  return done;
}
