// The plan's policy: what a run may decide without the user, and what it never does.
import { describe, expect, it } from 'vitest';
import { getPlan } from '../../server/lib/plans';
import type { RunPolicy } from '../../server/lib/run-spec';
import { parseSpec, specProblem } from '../../server/lib/run-spec';
import type { Run } from '../../server/lib/runs';
import { agent, approve, approveNow, build, commit, drive, full, put, reaches, rig, run, spec, writes } from '../helpers/run-rig';

const allow = (autoRounds = 2, autoFix = true): RunPolicy => ({ autoFix, autoRounds });
const byPolicy = (r: Run) => r.decisions.filter((d) => d.by === 'policy');

describe('the policy in a plan', () => {
  it('is left out unless it allows something, and is 0 to 5', () => {
    expect(parseSpec(spec())).not.toHaveProperty('policy');
    expect(parseSpec(spec({ policy: allow(0, false) }))).not.toHaveProperty('policy');
    expect(parseSpec({ ...spec(), policy: { autoRounds: 3 } }).policy).toEqual({ autoFix: false, autoRounds: 3 });
    expect(parseSpec({ ...spec(), policy: { autoFix: true } }).policy).toEqual({ autoFix: true, autoRounds: 0 });
    for (const bad of [{ autoFix: 'yes' }, { autoRounds: '1' }, 5]) expect(() => parseSpec({ ...spec(), policy: bad })).toThrow();
    for (const n of [-1, 6, 1.5]) expect(specProblem(parseSpec(spec({ policy: allow(n) })), 'b')).toMatch(/0 to 5/);
  });

  it('is part of what the user approves', async () => {
    await approve({ policy: allow() });
    expect((await getPlan('p'))!.spec!.policy).toEqual(allow());
  });
});

describe('a finding question', () => {
  /** A finding of the reviewer that no repair solves, until the lead is asked about it. */
  async function leftover(policy: RunPolicy | undefined, over: Record<string, unknown> = {}, check = 'correctness', kind = 'data') {
    rig.acts.a = ({ dir, turn }) => (commit(dir, 'src/a/x', 'good'), commit(dir, 'src/a/fix', String(turn)), { status: 'done' });
    rig.reply = (p) =>
      /^Review the combined|^Problems were found in this git/.test(p)
        ? { defects: [{ check, location: 'src/a/x:1', expected: 'safe', actual: 'unsafe', owner: 'a', kind }] }
        : undefined;
    rig.lead = (r) => (r.stage === 'review' ? null : {});
    await approve({ reviewers: [check as 'security' | 'correctness'], ...(policy && { policy }), ...over });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const waits = await drive(engine, reaches('lead', 'review'));
    const finding = waits.defects[0].id;
    const ask = (recommendation: string) =>
      engine.decide('p', {
        proceed: true, answers: [], accept: [], instructions: '',
        forUser: [{ question: 'Fix it?', options: ['Rule A', 'Rule B'], recommendation, finding }],
      });
    return { engine, id, ask, finding };
  }

  it('takes the recommended repair, records why, and asks once the budget is used', async () => {
    const { engine, ask, finding } = await leftover(allow(1));
    await drive(engine, () => rig.told.some((t) => t.to === 'lead' && /1 of 1 automatic rounds left[^]*word for word/.test(t.text)));
    await ask('rule b.');
    const after = await run();
    expect(after).toMatchObject({ status: 'running', autoUsed: 1, questions: [] });
    expect(after.defects[0]).toMatchObject({ wanted: 'Rule B', byPolicy: true });
    expect(byPolicy(after)).toMatchObject([{ answer: 'Rule B', question: expect.stringContaining('Fix it?'), why: expect.stringMatching(/Automatic round 1 of 1/) }]);
    // It never gets solved: the run is out of rounds and of budget, so the user is asked.
    const stopped = await drive(engine, reaches('exhausted'));
    expect(stopped.note).toMatch(/repaired by the plan's policy/);
    expect(rig.told.some((t) => /The plan's policy chose this way to fix it: "Rule B"/.test(t.text))).toBe(true);
    expect(rig.asked.some((a) => /the lead suggested this repair and nobody else confirmed it/.test(a.prompt))).toBe(true);
    expect(stopped.carried).toBeUndefined();
    expect(stopped.defects[0]).toMatchObject({ id: expect.not.stringMatching(finding), byPolicy: true });
  }, 120_000);

  it.each([
    ['there is no policy', undefined, 'Rule A'],
    ['autoFix is off', allow(2, false), 'Rule A'],
    ['there is no budget', allow(0), 'Rule A'],
    ['the recommendation is to leave it', allow(), 'Leave it as it is'],
    ['the recommendation is not an option word for word', allow(), 'I would take Rule A'],
    ['it is labelled security', allow(), 'Rule A', 'correctness', 'security'],
    ['the security reviewer found it, under another label', allow(), 'Rule A', 'security', 'data'],
  ])('goes to the user when %s', async (_why, policy, recommendation, check = 'correctness', kind = 'data') => {
    const { ask } = await leftover(policy, {}, check, kind);
    await ask(recommendation);
    const after = await run();
    expect(after.status).toBe('user');
    expect(after.questions).toHaveLength(1);
    expect(after.defects[0]).not.toHaveProperty('wanted');
    expect(byPolicy(after)).toEqual([]);
  }, 120_000);

  it('leaves a question that is not about a finding to the user', async () => {
    const { engine, finding } = await leftover(allow());
    await engine.decide('p', {
      proceed: true, answers: [], accept: [], instructions: '',
      forUser: [
        { question: 'Fix it?', options: ['Rule A'], recommendation: 'Rule A', finding },
        { question: 'Which name?', options: ['x', 'y'], recommendation: 'x' },
      ],
    });
    const after = await run();
    expect(after.status).toBe('user');
    expect(after.questions.map((q) => q.text)).toEqual(['Which name?']);
    expect(byPolicy(after)).toHaveLength(1);
  }, 120_000);

  it('of the security reviewer can not be accepted by the lead, under any label', async () => {
    const { engine, finding } = await leftover(undefined, {}, 'security', 'other');
    const accept = [{ defectId: finding, reason: 'fine' }];
    await expect(engine.decide('p', { proceed: true, answers: [], accept, instructions: '', forUser: [] })).rejects.toThrow(/about security. Only the user/);
  }, 120_000);
});

describe('out of repair rounds', () => {
  const failing = () => {
    rig.acts.a = ({ dir, turn }) => (commit(dir, 'src/a/x', `bad${turn}`), { status: 'done' });
    rig.reply = (p) =>
      p.startsWith('Checks failed')
        ? { defects: [{ check: 'a', location: 'src/a/x:1', expected: 'good', actual: 'bad', owner: 'a', kind: 'other' }] }
        : undefined;
  };

  it('takes as many rounds as the policy has, then stops for the user, who must accept the failure', async () => {
    failing();
    await approve({ repairRounds: 0, policy: allow(2, false) });
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('exhausted'));
    expect(end).toMatchObject({ autoUsed: 2, extraRounds: 2, round: 2, accepted: [] });
    expect(rig.turns.a).toBe(3);
    expect(byPolicy(end).map((d) => d.answer)).toEqual(['One more round.', 'One more round.']);
  }, 120_000);

  it('asks at once without a policy', async () => {
    failing();
    await approve({ repairRounds: 0 });
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('exhausted'));
    expect(end.decisions).toEqual([]);
    expect(rig.turns.a).toBe(1);
  }, 120_000);
});

describe('what the policy never decides', () => {
  const policy = allow(5);

  it('the check commands', async () => {
    const over = full();
    await approve({ ...over, policy });
    const { engine } = build();
    await engine.startRun('p');
    const waits = await drive(engine, reaches('approve-commands'));
    await engine.tick().then(engine.settled);
    expect((await run()).status).toBe('approve-commands');
    expect(byPolicy(waits)).toEqual([]);
    await approveNow(engine);
  }, 120_000);

  it.each([
    ['outside commits', (dir: string) => commit(dir, 'other', 'x')],
    ['uncommitted files', (dir: string) => put(dir, 'other', 'x')],
  ])('%s on the shared branch', async (_what, change) => {
    await approve({ policy });
    rig.lead = null;
    const { engine } = build();
    await engine.startRun('p');
    const waits = await drive(engine, reaches('lead'));
    change(waits.dir);
    const asked = await drive(engine, reaches('user'));
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect(await run()).toMatchObject({ status: 'user', questions: [{ moved: asked.questions[0].moved }] });
    expect(byPolicy(await run())).toEqual([]);
  }, 120_000);

  it('files of another agent, and a blocked agent', async () => {
    rig.acts.a = writes('src/a/x');
    rig.acts.b = () => ({ status: 'blocked', questions: ['I need src/a/x changed'] });
    rig.lead = (r) => (r.asking.length ? { answers: [{ question: 'q', answer: 'use it', why: 'w' }] } : {});
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })], policy });
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('user'));
    expect(end.questions[0].options).toContain('Let Agent b change src/a/x');
    expect(end.agents.b.granted).toBeUndefined();
    expect(byPolicy(end)).toEqual([]);
  }, 120_000);
});
