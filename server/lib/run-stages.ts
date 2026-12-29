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
import { isOwned, type Task } from './tasks';
import { git } from './workspaces';

const REVIEW_ROUNDS = 2;
const SEND_BACKS = 3; // of one stage by the lead, before the user is asked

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

const autoLeft = (run: Run): boolean => (run.autoUsed ?? 0) < (run.spec.policy?.autoRounds ?? 0);

function byPolicy(run: Run, question: string, answer: string, why: string): void {
  const used = `Automatic round ${run.autoUsed} of ${run.spec.policy!.autoRounds}.`;
  run.decisions.push({ from: run.stage, question, answer, why: `${why} ${used}`, by: 'policy', at: Date.now() });
}

/** Out of rounds. True when the run stops for the user; false when the policy gave it one more. */
function exhausted(run: Run, note: string): boolean {
  if (autoLeft(run)) {
    run.autoUsed = (run.autoUsed ?? 0) + 1;
    run.extraRounds += 1;
    byPolicy(run, note, 'One more round.', "The plan's policy allows rounds without asking.");
    return false;
  }
  run.status = 'exhausted';
  run.note = note;
  return true;
}

/** Gives an agent whose work was merged something to do again. */
export function reopen(run: Run, key: string, message: string): void {
  Object.assign(run.agents[key], { phase: 'working', message, base: run.head, attempts: 0, reminded: undefined, retried: undefined });
}

/** New work gets all rounds again. The counters stay, because the lessons and the board tell them. */
export function freshRounds(run: Run): void {
  run.extraRounds = Math.max(run.extraRounds, run.round, run.reviewRounds);
  run.sentBack = undefined;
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
  run.sentBack = undefined;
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

const pathOf = (d: { location: string }) => d.location.replace(/(:\d+(-\d+)?)+$/, '');
// Without the line number, which moves when the file changes.
const seenKey = (d: Defect) => `${d.owner}|${d.check}|${pathOf(d)}`;

function sendDefects(run: Run, defects: Defect[]): void {
  for (const d of defects) {
    const seen = seenKey(d);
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
    if (exhausted(run, `After ${run.round} repair rounds these checks still fail: ${names.join(', ')}`)) return false;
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
    if (exhausted(run, 'The check commands still do not do what they should on the starting code')) return;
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
    return recheck(run, run.reviewed, head, asks, contract, (now) => (now.reviewed = head));
  }
  if (!open.length && !run.heads.includes(head)) run.heads.push(head); // also what the user had kept was read
  sendFindings(run);
}

/** Another agent reads only what was repaired since `from`, and says what is still open. */
function recheck(run: Run, from: string, head: string, asks: Asks, contract: string, done: (now: Run) => void): void {
  const open = findings(run);
  asks.headless('recheck', async (ask) => {
    const found = parseDefects(await ask(recheckPrompt(run, contract, open, from, head)), run);
    // Its words may differ, so it can't be told which of these the user asked for. Then all of them count.
    const answers = [...new Set(open.flatMap((d) => d.wanted ?? []))];
    const said = [...new Set(open.flatMap((d) => (d.byPolicy ? [] : (d.wanted ?? []))))]; // by the user
    // The user's answers alone when there are any: a repair the policy chose must not pass for theirs.
    const wanted = said.length ? { wanted: said.join('; ') } : answers.length ? { wanted: answers.join('; '), byPolicy: true as const } : undefined;
    const guard = open.some((d) => d.kind === 'security' || d.userOnly); // the reviewer's new labels can't lift that
    const noPolicy = open.some(isSecurity); // wider: also after an ordinary note of the security reviewer
    return (now) => {
      done(now);
      if (!found.length) now.carried = [...(now.carried ?? []), ...said.map((answer) => ({ answer, commit: head }))];
      now.defects = [...now.defects.filter((d) => d.accepted || d.failedCheck), ...found.map((d) => {
          const held = noPolicy || isSecurity(d);
          // The policy's words never go on to one of these. That it tried still counts: then only the user can leave it.
          const carry = wanted?.byPolicy && held ? { userOnly: true as const } : wanted;
          return { ...d, ...carry, ...(held && { noPolicy: true as const }), ...(guard && { userOnly: true as const }) };
        })];
    };
  });
}

/** Open findings go to their owners, for a limited number of rounds. */
function sendFindings(run: Run): void {
  const open = findings(run);
  if (!open.length) return askLead(run);
  if (run.reviewRounds < REVIEW_ROUNDS + run.extraRounds) {
    run.reviewRounds += 1;
    return sendDefects(run, open);
  }
  const wanted = open.filter((d) => d.wanted);
  if (!wanted.length) return askLead(run);
  const from = wanted.every((d) => d.byPolicy) ? "was to be repaired by the plan's policy" : 'follows from an answer of yours';
  const what = wanted.map((d) => `${d.location}, ${d.actual}`).join('; ');
  if (!exhausted(run, `After ${run.reviewRounds} rounds this is still not right, and it ${from}: ${what}`)) sendFindings(run);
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
  if (run.fixFrom && run.fixFrom !== head) return recheck(run, run.fixFrom, head, asks, contract, (now) => (now.fixFrom = head));
  if (run.fixFrom) return sendFindings(run);
  askLead(run);
}

// ---- decisions

/** After the checks, a change is a finding: it is repaired, checked and read again. */
export const canFix = (run: Run): boolean => run.stage === 'integrate' || run.stage === 'review';

function finishedAgent(run: Run, field: string, named: string): string {
  const finished = Object.keys(run.agents).filter((k) => run.agents[k].phase === 'merged');
  const key = finished.find((k) => [k, run.taskIds[k], nameOf(run, k)].includes(named));
  if (!key) throw new Error(`${field} must be the key of a finished agent: ${finished.join(', ') || 'there is none now'}. You gave ${named}.`);
  return key;
}

/** What the lead wants changed after the checks, as findings. */
function fixesOf(run: Run, fix: NonNullable<StageDecision['fix']>): Defect[] {
  if (!fix.length) return [];
  if (!canFix(run) || run.asking.length) throw new Error('fix works after the checks, when no agent is blocked. Now use proceed false, with sendTo and instructions.');
  if (fix.some((f) => !f.answer) && run.reviewRounds >= REVIEW_ROUNDS + run.extraRounds) {
    throw new Error('There are no rounds left for changes of your own. Ask the user in forUser whether it should be fixed now.');
  }
  return fix.map(({ agent, location, problem, expected, answer }) => {
    const wanted = answer ? run.answered?.[answer - 1]?.answer : undefined;
    if (answer && !wanted) throw new Error(`The user gave no answer ${answer}. Use the number from the list, or leave answer out.`);
    const owner = finishedAgent(run, 'fix.agent', agent);
    const path = pathOf({ location });
    const real = run.spec.agents.find((a) => isOwned(path, a.owns))?.key;
    if (real && real !== owner && !run.agents[owner].granted?.includes(path)) {
      throw new Error(`${path} belongs to ${real}, so give that fix to ${real}.`);
    }
    return {
      id: randomUUID().slice(0, 8), check: wanted ? 'asked by the user' : 'asked by the lead',
      location, expected, actual: problem, owner, kind: 'other', ...(wanted && { wanted }),
    };
  });
}

/** Who gets the lead's instructions when work goes back: the agent it names, or else the foundation. */
function ownerFor(run: Run, named: string | undefined): string | undefined {
  if (!named) {
    const foundation = keyOf(run, 'foundation');
    return foundation && run.agents[foundation].phase === 'merged' && (run.stage === 'foundation' || run.stage === 'build') ? foundation : undefined;
  }
  const key = finishedAgent(run, 'sendTo', named);
  if (!run.asking.length && canFix(run)) {
    throw new Error('In this stage, sendTo only works while an agent is blocked. Put what must change in fix.');
  }
  return key;
}

const LEAVE = 'Leave it as it is';
// The lead must not write such an option itself: it would count as a way to fix it.
const LEAVES = /^(no\b|leave|later|ignore|skip|not now|do nothing|postpone|defer|(accept|keep) (it|this|that|the finding)\b)|\b(for|until) later\b/i;

/** What the lead asks the user. About an open finding, the choice itself decides, and not what the lead makes of it. */
function questionsOf(run: Run, asked: StageDecision['forUser'], open: Defect[]): RunQuestion[] {
  return asked.map(({ question, options, recommendation, finding }) => {
    const plain = { id: randomUUID(), text: question, options, recommendation };
    const about = run.asking.length || !canFix(run) ? [] : open.filter((d) => (finding ? d.id === finding : question.includes(d.id)));
    if (finding && !about.length) throw new Error(`There is no open finding ${finding}`);
    if (!about.length) return plain;
    if (about.length > 1) throw new Error(`Ask about one finding in each question. This one names ${about.map((d) => d.id).join(', ')}.`);
    const no = options.find((o) => LEAVES.test(o.trim()));
    if (no) throw new Error(`seshmux adds "${LEAVE}" to a question about a finding. Give only ways to fix it as options, so not "${no}".`);
    const [d] = about;
    return {
      ...plain,
      finding: d.id,
      options: [...(options.length ? options : ['Fix it now']), LEAVE],
      // First what the reviewer found: the user must not accept more than the lead tells them.
      text: `A reviewer found this (${d.kind}) in ${d.location}: ${d.actual.replace(/\.$/, '')}. Expected: ${d.expected.replace(/\.$/, '')}.\n\nThe lead asks: ${question}\n\n"${LEAVE}" accepts this finding. Every other option starts the repair at once. Your own words go to the lead first.`,
    };
  });
}

const said = (s: string) => s.trim().replace(/\.$/, '').toLowerCase();

/** By its label, by the reviewer that found it, or because it came back after one. */
const isSecurity = (d: Defect): boolean => d.kind === 'security' || d.check === 'security' || !!d.noPolicy || !!d.userOnly;

/** The repair the lead recommends, when the policy may take it without the user. Never "leave it". */
function policyChoice(run: Run, q: RunQuestion): string | undefined {
  if (!run.spec.policy?.autoFix || !autoLeft(run) || !q.finding) return;
  const d = findings(run).find((x) => x.id === q.finding);
  if (!d || (d.wanted && !d.byPolicy)) return; // what the user chose stays theirs
  if (isSecurity(d)) return; // the lead's words must never settle one of these
  return q.options.find((o) => o !== LEAVE && said(o) === said(q.recommendation));
}

/** A finding is to be repaired in the way of `answer`: one more round, then checked and read again. */
function repair(run: Run, finding: Defect, answer: string, policy?: true): void {
  Object.assign(finding, { wanted: answer, byPolicy: policy });
  // The answer is the extra round. The user's gets all of them anew, the policy's exactly one: that is what it counts.
  run.reviewRounds = policy ? Math.min(run.reviewRounds, REVIEW_ROUNDS + run.extraRounds - 1) : 0;
  if (run.stage === 'integrate') run.fixFrom = run.head;
}

/** Throws a message for the lead when it decides something that is not its to decide. */
export function applyDecision(run: Run, d: StageDecision): void {
  const accept = d.accept.map(({ defectId, reason }) => {
    const defect = run.defects.find((x) => x.id === defectId && !x.accepted);
    if (!defect) throw new Error(`There is no open finding ${defectId}`);
    if (defect.failedCheck) throw new Error(`${defectId} is a failed check. Only the user can accept it.`);
    // An ordinary note of the security reviewer is the lead's to accept. Not one that came back after a security finding.
    if (defect.kind !== 'other' || defect.userOnly) throw new Error(`${defectId} is about ${defect.userOnly ? 'security' : defect.kind}. Only the user can accept it.`);
    if (defect.byPolicy) throw new Error(`${defectId} is being repaired by the plan's policy, so only the user can leave it.`);
    if (defect.wanted) throw new Error(`${defectId} follows from an answer of the user, so only the user can leave it.`);
    if (!reason.trim()) throw new Error(`Give a reason for accepting ${defectId}`);
    return { defect, reason };
  });
  const open = findings(run).filter((x) => !accept.some((a) => a.defect === x));
  const back = !d.proceed || !!d.sendTo;
  const fixes = fixesOf(run, d.fix ?? []);
  if (fixes.length && back) throw new Error('With fix, use proceed true and no sendTo.');
  const questions = questionsOf(run, d.forUser, open);
  const uncovered = open.filter((x) => !questions.some((q) => q.finding === x.id));
  if (!back && !run.asking.length && uncovered.length && !fixes.length) {
    throw new Error(`These findings are still open: ${uncovered.map((x) => x.id).join(', ')}. Accept each one with a reason, ask the user about it in forUser, or use proceed false.`);
  }
  if (back && !d.instructions.trim()) throw new Error('Say in instructions what must change');
  const sendTo = back ? ownerFor(run, d.sendTo) : undefined;
  // An answer by the user does nothing by itself, so it must not get lost here.
  const unused = (run.answered ?? []).filter((_, i) => !d.fix?.some((f) => f.answer === i + 1));
  if (unused.length && !back && !d.forUser.length && !d.noWork) {
    throw new Error(
      `The user answered: ${unused.map((a) => a.answer).join('; ')}. ${
        canFix(run) ? 'If something must change for that, put it in fix, with the number of the answer.' : 'If something must change for that, use proceed false, with sendTo and instructions.'
      } If nothing has to change, say why in noWork. If decide_stage does not have these fields, tell the user to close this lead and open it again.`,
    );
  }

  const at = Date.now();
  for (const { defect, reason } of accept) {
    defect.accepted = { by: 'lead', reason };
    run.decisions.push({ from: run.stage, question: `Accepted: ${defect.location}, ${defect.actual}`, answer: 'Left as it is.', why: reason, by: 'lead', at });
  }
  for (const a of d.answers) run.decisions.push({ from: run.stage, ...a, by: 'lead', at });
  const taken = questions.flatMap((q) => {
    const option = policyChoice(run, q);
    return option ? [{ q, option }] : [];
  });
  run.questions.push(...questions.filter((q) => !taken.some((t) => t.q === q)));
  if (unused.length && d.noWork) {
    run.decisions.push({ from: run.stage, question: `What has to change after the user's answer: ${unused.map((a) => a.answer).join('; ')}`, answer: 'Nothing.', why: d.noWork, by: 'lead', at });
  }
  if (fixes.length) {
    if (fixes.some((f) => f.wanted)) run.reviewRounds = 0; // each time needs a new answer by the user
    if (run.stage === 'integrate') run.fixFrom = run.head;
    const keys = fixes.map(seenKey);
    run.seen = run.seen.filter((s) => !keys.includes(s)); // not a repair that failed
    run.defects.push(...fixes);
    run.decisions.push(...fixes.map((f) => ({ from: run.stage, question: `What to change in ${f.location}: ${f.actual}`, answer: f.expected, why: '', by: 'lead' as const, at })));
  }
  run.note = undefined;
  // It may wait for something that is done, or that nobody started. Its no still counts: the second one stops the run.
  // The same when it leaves out what follows from the user's answer.
  const forgot = unused.length > 0 && !d.noWork;
  const forNothing = back && !sendTo && !run.asking.length && run.stage !== 'harness' && !questions.length && (!open.length || forgot);
  if (forNothing && run.refused?.head !== run.head) {
    run.refused = { head: run.head, why: d.instructions };
    return askLead(run);
  }
  if (!forNothing) run.refused = undefined;
  run.answered = forgot && !sendTo && (d.forUser.length || forNothing) ? unused : undefined; // kept for after Try again
  run.instructions = d.instructions;
  run.sendTo = sendTo;
  run.decided = back ? 'back' : fixes.length ? undefined : 'proceed'; // with a fix the stage goes on, and the lead is asked again after it
  if (taken.length) {
    run.autoUsed = (run.autoUsed ?? 0) + 1; // one round repairs all of them
    for (const { q, option } of taken) {
      const d = findings(run).find((x) => x.id === q.finding)!;
      // What the reviewer expected leads, so that an option which only documents the problem repairs nothing.
      repair(run, d, `Make this true: ${d.expected.replace(/\.$/, '')}. The lead suggests: ${option}`, true);
      byPolicy(run, q.text, option, "The lead recommended it, and the plan's policy repairs findings without asking.");
    }
    run.decided = undefined; // as after the user's choice
  }
  run.status = run.questions.length ? 'user' : 'running';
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
  // What it decided was before it knew the answer. Unless it has been told, and said no again.
  if (!asking.length && !run.refused && run.answered?.length && (decided === 'proceed' || canFix(run))) return askLead(run);
  if (decided === 'proceed') {
    if (!asking.length) nextStage(run);
    return;
  }
  if (!asking.length) {
    const note = `The lead sent this stage back ${SEND_BACKS + run.extraRounds} times and wants more changes: ${run.instructions}`;
    if ((run.sentBack ?? 0) >= SEND_BACKS + run.extraRounds && exhausted(run, note)) return;
    run.sentBack = (run.sentBack ?? 0) + 1; // only what is carried out, or another round would allow nothing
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

/** The user wants something after the last stage. The lead must turn it into a fix, or say why not. */
export function wish(run: Run, question: string, answer: string): void {
  run.stage = run.spec.reviewers.length ? 'review' : 'integrate';
  freshRounds(run);
  run.answered = [...(run.answered ?? []), { question, answer, at: Date.now() }];
  askLead(run);
}

/** A run from before answers were followed up can be ready without what the user asked for. Asks once. */
export function askLost(run: Run, tasks: Task[]): void {
  // Or an agent was added for it, after the run was ready.
  const added = tasks.filter((t) => Object.hasOwn(run.agents, t.id)).map((t) => t.createdAt);
  const lost = run.decisions.filter(
    (d, i) =>
      d.by === 'user' && !d.followed && !d.commit && (d.from === 'integrate' || d.from === 'review') &&
      !/^Accepted|^The shared branch|is still blocked: /.test(d.question) &&
      !run.decisions.slice(i + 1).some((x) => x.by === 'lead' || x.from === 'ready') &&
      !added.some((at) => at > d.at),
  );
  if (!lost.length) return;
  run.questions.push({
    id: randomUUID(), lost: true, options: ['Do it now', LEAVE], recommendation: '',
    text: `The run went on to Ready, but I can't see that anyone acted on this answer of yours. Should it be done now?\n\n${lost.map((d) => `Asked: ${d.question}\nYou answered: ${d.answer}`).join('\n\n')}`,
  });
  run.status = 'user';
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
  if (question.lost) {
    if (choice !== LEAVE) wish(run, question.text, answer);
    return;
  }
  const finding = question.finding && findings(run).find((d) => d.id === question.finding);
  if (finding && question.options.includes(choice)) {
    if (choice === LEAVE) finding.accepted = { by: 'user', reason: answer.split('\n').slice(1).join(' ').trim() || LEAVE };
    else repair(run, finding, answer);
    run.decided = undefined; // the stage goes on with what is open now, and the lead is asked again after it
    return;
  }
  if (!question.agent && !question.check && !question.moved && !run.asking.length) {
    run.answered = [...(run.answered ?? []), { question: question.text, answer, at: Date.now() }];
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
