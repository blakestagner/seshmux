import { describe, it, expect } from 'vitest';
import { answerText, blockReasons, checkRows, closeWarning, currentRuns, heldByRun, inRun, isManaged, mustChoose, reviewLeftovers, stuckReviews, userAnswers, notTested, openFailures, runAgents, stagesOf, type Run } from '../../lib/client/runs';
import type { PlanAgent } from '../../lib/client/run-plan';
import type { Plan, Task } from '../../lib/client/api';

const agent = (key: string, role: PlanAgent['role'] = 'builder'): PlanAgent => ({
  key, role, name: 'Agent ' + key, goal: 'g', checks: [], owns: [key], after: [],
});
const haiku = { provider: 'claude' as const, model: 'haiku' };
const run = (over: Partial<Run> = {}): Run => ({
  id: 'r', projectId: 'p', branch: 'f', stage: 'build', status: 'running', round: 0, reviewRounds: 0,
  spec: {
    why: '', models: { builder: haiku, reviewer: haiku }, checks: [], reviewers: ['security'], atOnce: 2, repairRounds: 2,
    agents: [agent('h', 'harness'), agent('f', 'foundation'), agent('a'), agent('b')],
  },
  taskIds: { h: 'th', f: 'tf', a: 'ta', b: 'tb' },
  agents: { h: { phase: 'merged', attempts: 0 }, f: { phase: 'merged', attempts: 1 }, a: { phase: 'merged', attempts: 0 }, b: { phase: 'working', attempts: 0 } },
  commands: [], results: [], accepted: [], defects: [], questions: [], startedAt: 1, ...over,
});
const strip = (r: Run) => stagesOf(r).map((s) => [s.label, s.state, s.detail].filter(Boolean).join(' '));

describe('stagesOf', () => {
  it('shows what is done, what is running and how far', () => {
    expect(strip(run())).toEqual(['Harness done', 'Foundation done (1 repair)', 'Build now 1/2', 'Integrate later', 'Review later']);
    expect(strip(run({ stage: 'integrate', round: 2 }))[3]).toBe('Integrate now (2 repairs)');
    expect(strip(run({ stage: 'ready', status: 'ready' })).every((s) => s.includes('done'))).toBe(true);
  });
  it('leaves out stages the plan does not use, and counts agents added later', () => {
    const r = run();
    const spec = { ...r.spec, reviewers: [], agents: [agent('a')] };
    const added = run({ spec, taskIds: { a: 'ta', tx: 'tx' }, agents: { a: { phase: 'merged', attempts: 0 }, tx: { phase: 'working', attempts: 0 } } });
    expect(strip(added)).toEqual(['Build now 1/2', 'Integrate later']);
    expect(runAgents(added, [{ id: 'tx', goal: 'Fix the footer\nmore' } as Task])[1]).toMatchObject({ key: 'tx', name: 'Fix the footer', role: 'builder' });
  });
});

it('says what the builders that are not finished are doing', () => {
  const build = (a: object, b: object) =>
    strip(run({ agents: { a: { phase: 'working', attempts: 0, ...a }, b: { phase: 'working', attempts: 0, ...b } } }))[2];
  expect(build({}, {})).toBe('Build now 0/2');
  expect(build({ phase: 'review' }, { phase: 'review' })).toBe('Build now 0/2, 2 in review');
  expect(build({ phase: 'merged' }, { phase: 'merging' })).toBe('Build now 1/2, 1 being merged');
  expect(build({ phase: 'review', stuck: 'x' }, { phase: 'blocked' })).toBe('Build now 0/2, 2 blocked');
});

it('takes why a run is blocked from its agents, and from its note only what they do not say', () => {
  const agents = { a: { phase: 'working' as const, attempts: 0, stuck: 'closed' }, late: { phase: 'working' as const, attempts: 0, stuck: 'no report' } };
  const taskIds = { a: 'ta', late: 'tl' };
  const tasks = [{ id: 'tl', name: 'Docs', goal: 'x' }] as Task[];
  const a = `${run().spec.agents.find((x) => x.key === 'a')?.name ?? 'a'}: closed`;
  const why = (note?: string) => blockReasons(run({ agents, taskIds, note }), tasks);
  expect(why(a)).toEqual([a, 'Docs: no report']);
  expect(why('late: no report')).toEqual([a, 'Docs: no report']);
  expect(why('Setup failed')).toEqual(['Setup failed', a, 'Docs: no report']);
  expect(blockReasons(run({ agents: {}, note: 'Setup failed' }), [])).toEqual(['Setup failed']);
  expect(blockReasons(run({ agents: {}, note: undefined }), [])).toEqual(['The run stopped and needs you']);
});

describe('findings of an agent that is out of reviews', () => {
  const review = { commit: 'c1', provider: 'claude' as const, at: 1, attempt: 3, verdict: 'defects' as const, checks: [{ text: 'x', result: 'met' as const, evidence: '' }], defects: ['bad'] };
  const task = (over: object = {}, acceptReview?: Task['acceptReview']) => [{ id: 'ta', goal: 'A', acceptReview, review: { ...review, ...over } }] as Task[];
  const blocked = run({ status: 'blocked', taskIds: { a: 'ta' } });

  it('can be accepted when the server says so, and say why not otherwise', () => {
    expect(stuckReviews(blocked, task({}, { ok: true }))).toMatchObject([{ agent: { key: 'a' }, review: { commit: 'c1' }, refused: undefined }]);
    expect(stuckReviews(blocked, task({}, { ok: false, why: 'It changed' }))).toMatchObject([{ refused: 'It changed' }]);
    expect(stuckReviews(blocked, task({}, { ok: false }))[0].refused).toBeTruthy();
    expect(stuckReviews(blocked, task())).toEqual([]); // stuck for another reason
    expect(stuckReviews(blocked, [])).toEqual([]);
  });

  it('stay listed at the end, apart from the minor ones', () => {
    const left = reviewLeftovers(blocked, task({ verdict: 'pass', defects: [], minor: ['typo'], accepted: [{ text: 'bad', reason: 'rare', at: 1 }] }));
    expect(left.accepted).toMatchObject([{ text: 'bad', reason: 'rare' }]);
    expect(left.minor).toMatchObject([{ text: 'typo', commit: 'c1', at: 1 }]);
    expect(reviewLeftovers(blocked, task())).toEqual({ accepted: [], minor: [] }); // saved before these fields
  });
});

it('lists the answers of the user, apart from what the results show anyway', () => {
  const d = (at: number, from: Run['stage'], question: string, over: object = {}) => ({ at, from, question, answer: 'x', by: 'user' as const, ...over });
  const { unsure, others } = userAnswers(
    run({
      decisions: [
        d(1, 'harness', 'Approve the check commands?'),
        d(2, 'build', 'Allow it?'),
        d(3, 'build', 'Lead asks', { by: 'lead' }),
        d(4, 'integrate', 'Did it pass?', { commit: 'c' }),
        d(5, 'integrate', 'Which format?'),
        d(6, 'review', 'Fix now?'),
        d(9, 'ready', 'What else?', { followed: true }),
        d(7, 'review', 'Accepted: a check'),
        d(8, 'build', 'Accepted in the review of Form: x'),
      ],
    }),
  );
  expect(unsure.map((a) => a.question)).toEqual(['Fix now?', 'Which format?']);
  expect(others.map((a) => a.question)).toEqual(['What else?', 'Allow it?']);
  expect(userAnswers(run())).toEqual({ unsure: [], others: [] }); // saved before this was kept
});

it('asks before closing a terminal only when a run still needs it', () => {
  const plans: Plan[] = [{ projectId: 'p', contract: '', approved: true, branch: 'f', dir: '/wt' }];
  const tasks = [{ id: 'ta', ptyId: 'a', goal: 'A' }, { id: 'tb', ptyId: 'b', goal: 'Scale it' }, { id: 'x', ptyId: 'mine', goal: 'x' }] as Task[];
  const leads = [{ projectId: 'p', ptyId: 'lead' }, { projectId: 'q', ptyId: 'other' }];
  const asked = (over: Partial<Run> = {}) =>
    ['a', 'b', 'mine', 'lead', 'other', 'chat'].filter((id) => closeWarning(id, { runs: [run(over)], plans, tasks, leads }));
  expect(asked()).toEqual(['b', 'lead']); // a is merged
  expect(asked({ status: 'paused' })).toEqual(['b', 'lead']);
  expect(asked({ status: 'stopped' })).toEqual([]);
  expect(asked({ status: 'ready' })).toEqual([]);
  expect(closeWarning('b', { runs: [run()], plans, tasks, leads })!.text).toMatch(/"Scale it" is part of a run.*Try again.*commits are kept/);
});

describe('checkRows', () => {
  const check = (id: string) => ({ id, name: id, proves: 'p' });
  const result = (checkId: string, ok: boolean, at: number, commit = 'c2') => ({ checkId, ok, at, commit, output: '', by: 'command' as const });
  it('uses the newest result, and an acceptance only for the commit it was given on', () => {
    const r = run({
      stage: 'integrate',
      commands: ['a', 'b', 'c', 'd', 'e'].map(check),
      results: [result('a', false, 1, 'c1'), result('a', true, 2), result('b', false, 3), result('c', false, 3), result('e', false, 3)],
      accepted: [{ checkId: 'b', commit: 'c2', reason: 'known' }, { checkId: 'c', commit: 'c1', reason: 'old' }],
    });
    expect(checkRows(r).map((x) => [x.check.id, x.state, x.reason])).toEqual([
      ['a', 'passed', undefined], ['b', 'accepted', 'known'], ['c', 'failed', undefined], ['d', 'not run', undefined], ['e', 'failed', undefined],
    ]);
  });
  it('does not show the trial on the starting code as a result', () => {
    expect(checkRows(run({ commands: [check('a')], results: [result('a', false, 1)] }))[0].state).toBe('not run');
  });
});

describe('openFailures', () => {
  const defect = (id: string, over: object = {}) => ({ id, check: 'security', location: '', expected: '', actual: '', owner: 'a', kind: 'other' as const, ...over });
  const commands = [{ id: 'a', name: 'a', proves: 'p' }];
  const results = [{ checkId: 'a', ok: false, at: 1, commit: 'c', output: '', by: 'command' as const }];
  const targets = (over: Partial<Run>) => openFailures(run({ commands, results, ...over })).map((f) => f.target);

  it('lists each failed check, with its defects, and each finding nobody accepted', () => {
    const defects = [
      defect('d1', { check: 'a', failedCheck: true }), defect('d2'), defect('d3', { accepted: { by: 'user', reason: 'ok' } }),
    ];
    expect(targets({ stage: 'review', defects })).toEqual([{ checkId: 'a' }, { defectId: 'd2' }]);
    expect(openFailures(run({ stage: 'review', commands, results, defects }))[0].defects.map((d) => d.id)).toEqual(['d1']);
    expect(targets({ stage: 'review', defects, accepted: [{ checkId: 'a', commit: 'c', reason: 'known' }] })).toEqual([{ defectId: 'd2' }]);
  });

  it('in the harness stage, lists the commands that do not do what they should', () => {
    expect(targets({ stage: 'harness', defects: [defect('d1', { check: 'a', failedCheck: true })] })).toEqual([{ defectId: 'd1' }]);
  });
});

it('a run is over once it is stopped or its branch is finished', () => {
  const plan = (over: Partial<Plan>): Plan => ({ projectId: 'p', contract: '', approved: true, branch: 'f', dir: '/wt', ...over });
  expect(currentRuns([run()], [plan({})])).toHaveLength(1);
  expect(currentRuns([run({ status: 'ready' })], [plan({ dir: undefined, branch: undefined })])).toEqual([]);
  expect(currentRuns([run({ status: 'ready' })], [plan({ branch: 'other' })])).toEqual([]);
  expect(currentRuns([run({ status: 'stopped' })], [plan({})])).toEqual([]);
});

it('keeps hold of its finished tasks until it is over', () => {
  const plans: Plan[] = [{ projectId: 'p', contract: '', approved: true, branch: 'f', dir: '/wt' }];
  const held = (over: Partial<Run>) => isManaged(currentRuns([run(over)], plans), { id: 'ta' }); // 'a' is merged
  expect(['running', 'paused', 'ready'].map((status) => held({ status: status as Run['status'] }))).toEqual([true, true, true]);
  expect(held({ status: 'stopped' })).toBe(false);
});

it('holds its worktrees, its own and its agents\', until it is ready or stopped', () => {
  const plans: Plan[] = [{ projectId: 'p', contract: '', approved: true, branch: 'f', dir: '/shared' }];
  const tasks = [{ id: 'ta', dir: '/a' }, { id: 'mine', dir: '/mine' }] as Task[];
  const held = (status: Run['status']) =>
    ['/shared', '/a', '/mine', '/other'].filter((dir) => heldByRun(dir, { runs: [run({ status })], plans, tasks }));
  expect(held('running')).toEqual(['/shared', '/a']);
  expect(held('paused')).toEqual(['/shared', '/a']);
  expect(held('ready')).toEqual([]);
  expect(held('stopped')).toEqual([]);
});

it('collects what agents did not test, knows its own tasks, and puts the chosen option on the first line', () => {
  const r = run();
  r.agents.a.report = { status: 'done', commit: 'c', summary: '', notTested: ['Safari'], questions: [] };
  expect(notTested(r, [])).toEqual([{ name: 'Agent a', text: 'Safari' }]);
  expect(isManaged([r], { id: 'ta' })).toBe(true);
  expect(isManaged([r], { id: 'zz' })).toBe(false);
  expect([{ runId: 'r' }, { runId: 'old' }, {}].map((t) => inRun([r], t))).toEqual([true, false, false]);
  expect(answerText('Confirm', ' looked at it ')).toBe('Confirm\nlooked at it');
  expect(answerText('', 'free')).toBe('free');
  const q = { id: '1', text: '', options: ['Yes'], recommendation: '' };
  expect([q, { ...q, moved: 'c' }, { ...q, check: { id: 'a', commit: 'c' } }].map(mustChoose)).toEqual([false, true, true]);
});
