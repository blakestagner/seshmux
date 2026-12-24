// The review stage: findings, the user’s answers and the lead’s decisions after them.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createReviewer } from '../../server/lib/review';
import type { RunSpec } from '../../server/lib/run-spec';
import { activeRun, saveRun, type Run, type StageDecision } from '../../server/lib/runs';
import { addTask, listTasks, updateTask, type Task } from '../../server/lib/tasks';
import { agent, approve, build, commit, decision, drive, git, merges, model, reaches, rig, run, taskOf, writes } from '../helpers/run-rig';

describe('the review stage', () => {
  const finding = (kind = 'other') => ({ check: 'security', location: 'src/a/x:1', expected: 'safe', actual: 'unsafe', owner: 'a', kind });
  const always = (kind?: string) => (p: string) =>
    /^Review the combined|^Problems were found in this git/.test(p) ? { defects: [finding(kind)] } : undefined;

  it('sends findings to their owner and then reads only the fixes', async () => {
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', 'good');
      commit(dir, 'src/a/fix', String(turn));
      return { status: 'done' };
    };
    rig.reply = (p) => (p.startsWith('Review the combined') ? { defects: [finding()] } : p.startsWith('Problems were found in this git') ? { defects: [] } : undefined);
    await approve({ reviewers: ['security', 'correctness'] });
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('ready'));
    expect(rig.asked.filter((a) => a.prompt.startsWith('Review the combined'))).toHaveLength(2);
    expect(rig.asked.filter((a) => a.prompt.includes('Look only at the repairs'))).toHaveLength(1);
    expect(rig.turns.a).toBe(2);
    expect(end.results[0].commit).toBe(git(end.dir, 'rev-parse', 'HEAD')); // the checks ran again
  }, 120_000);

  async function leftover(kind?: string) {
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', 'good');
      commit(dir, 'src/a/fix', String(turn));
      return { status: 'done' };
    };
    rig.reply = always(kind);
    rig.lead = (r) => (r.stage === 'review' ? null : {});
    await approve({ reviewers: ['security'] });
    const built = build();
    await built.engine.startRun('p');
    const waits = await drive(built.engine, reaches('lead', 'review'));
    expect(rig.turns.a).toBe(3); // two rounds
    return { ...built, waits };
  }
  const FIX = { agent: 'a', location: 'src/a/x:1', problem: 'saves a wrong name', expected: 'rejects it' };
  const ASK = { forUser: [{ question: 'Fix src/a/x now?', options: ['Fix now', 'Leave for later'], recommendation: 'Fix now' }] };
  const toOwner = () => rig.told.filter((t) => t.text.includes('Problems were found in the combined work'));
  const rechecks = () => rig.asked.filter((x) => x.prompt.startsWith('Problems were found in this git'));
  /** The lead asked the user something after the last stage, and has not answered since. */
  const askedUser = async (over: Partial<RunSpec> = {}) => {
    rig.acts.a = ({ dir, turn }) => (commit(dir, 'src/a/x', 'good'), commit(dir, 'src/a/fix', String(turn)), { status: 'done' });
    const last = over.reviewers ? 'review' : 'integrate';
    rig.lead = (r) => (r.stage !== last ? {} : r.answered || r.decisions.length ? null : ASK);
    await approve({ agents: [agent('a'), agent('b')], ...over });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const { questions } = await drive(engine, reaches('user', last));
    return { engine, id, q: questions[0] };
  };

  it.each([
    ['review', { reviewers: ['security' as const] }],
    ['integrate', {}],
  ])('a yes from the user after the %s stage becomes work for the owner, then the checks and a recheck', async (stage, over) => {
    const { engine, id, q } = await askedUser(over);
    const before = await run();
    expect(before.decided).toBe('proceed');
    await engine.answer(id, q.id, 'Fix now\nwith a test');
    await drive(engine, (r) => r.status === 'lead' && rig.told.some((t) => t.to === 'lead' && /The user answered: "Fix now with a test"/.test(t.text)));
    expect(rig.told.at(-1)!.text).toMatch(/put each change in fix[^]*- a: builder, Agent a, owns src\/a/);

    await expect(engine.decide('p', decision())).rejects.toThrow(/The user answered: Fix now[^]*put it in fix[^]*noWork/);
    await expect(engine.decide('p', decision({ fix: [{ ...FIX, agent: 'b' }] }))).rejects.toThrow(/src\/a\/x belongs to a/);
    await expect(engine.decide('p', decision({ fix: [{ ...FIX, agent: 'z' }] }))).rejects.toThrow(/finished agent: a, b/);
    await expect(engine.decide('p', decision({ proceed: false, sendTo: 'a', instructions: 'x' }))).rejects.toThrow(/in fix/);
    await expect(engine.decide('p', decision({ fix: [{ ...FIX, answer: 2 }] }))).rejects.toThrow(/no answer 2/);
    await expect(engine.decide('p', decision({ fix: [FIX] }))).rejects.toThrow(/number of the answer/); // its own wish is not the user's
    expect((await run()).status).toBe('lead');
    rig.asked = [];
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    const later = await drive(engine, reaches('lead'));
    expect(toOwner()).toHaveLength(1);
    expect(toOwner()[0].text).toMatch(/src\/a\/x:1[^]*expected "rejects it"; actual "saves a wrong name"\. It follows from this answer of the user, which is final: "Fix now with a test"/);
    expect(rechecks()).toHaveLength(1);
    expect(rechecks()[0].prompt).toContain(`git diff ${before.head} ${later.head}`);
    expect(later).toMatchObject({ stage, defects: [] });
    expect(later.results.every((r) => r.commit === later.head && r.ok)).toBe(true);
    rig.lead = () => ({});
    await engine.decide('p', decision());
    await drive(engine, reaches('ready'));
    expect(rig.turns).toEqual({ a: 2, b: 1 });
  }, 120_000);

  it.each([
    ['review', { reviewers: ['security' as const] }],
    ['integrate', {}],
  ])('from ready, the user can ask for one more change (last stage %s)', async (_stage, over) => {
    const { engine, id, q } = await askedUser(over);
    await expect(engine.askChange(id, 'x')).rejects.toThrow(/does not wait for that/);
    await engine.answer(id, q.id, 'Leave for later');
    await drive(engine, reaches('lead'));
    await engine.decide('p', decision({ noWork: 'later' }));
    const ready = await drive(engine, reaches('ready'));
    rig.told = [];
    await engine.askChange(id, 'reject the second quantity');
    expect((await run()).status).toBe('lead');
    await drive(engine, () => rig.told.some((t) => /user answered: "reject the second quantity"/.test(t.text)));
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    rig.lead = () => ({});
    const end = await drive(engine, reaches('ready'));
    expect(toOwner()).toHaveLength(1);
    expect(end.head).not.toBe(ready.head);
    expect(end.results.every((r) => r.commit === end.head)).toBe(true);
    expect(rig.turns).toEqual({ a: 2, b: 1 });
  }, 120_000);

  it('a ready run that lost an answer says so, once, and the user can still have it done', async () => {
    const { engine, id, q } = await askedUser({ reviewers: ['security'] });
    await engine.answer(id, q.id, 'Fix now');
    await drive(engine, reaches('lead'));
    await engine.tick().then(engine.settled);
    const { decisions, ...rest } = await run();
    // What the engine made of this before: ready, with only the decision to show for it.
    const old: Run = { ...rest, status: 'ready', stage: 'ready', answered: undefined, decided: undefined, decisions: decisions.map(({ followed: _, ...d }) => d) };
    await saveRun(old);
    const asks = await drive(engine, reaches('user'));
    expect(asks.questions).toMatchObject([{ options: ['Do it now', 'Leave it as it is'], text: expect.stringMatching(/can't see that anyone acted[^]*You answered: Fix now/) }]);
    await engine.answer(id, asks.questions[0].id, 'Leave it as it is\nnot worth it');
    await drive(engine, reaches('ready'));
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect((await run()).status).toBe('ready');
    expect(rig.turns.a).toBe(1);

    // An agent the lead added later did it: nothing to ask.
    const later = await addTask({ projectId: 'p', goal: 'x', checks: [], provider: 'claude' });
    await saveRun({ ...old, taskIds: { ...old.taskIds, [later.id]: later.id }, agents: { ...old.agents, [later.id]: { phase: 'merged', attempts: 0 } } });
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect((await run()).status).toBe('ready');

    rig.told = [];
    await saveRun(old);
    const again = await drive(engine, reaches('user'));
    await engine.answer(id, again.questions[0].id, 'Do it now');
    await drive(engine, (r) => r.status === 'lead' && rig.told.some((t) => /You answered: Fix now" The user answered: "Do it now"/.test(t.text)));
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    rig.lead = () => ({});
    await drive(engine, reaches('ready'));
    expect(rig.turns.a).toBe(2);
  }, 120_000);

  it('what the user asked for is tried twice, and then only the user can leave it', async () => {
    const { engine, id, q } = await askedUser();
    rig.reply = always();
    await engine.answer(id, q.id, 'Fix now');
    await drive(engine, reaches('lead'));
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    const end = await drive(engine, reaches('exhausted'));
    expect(rig.turns.a).toBe(3);
    expect(end.note).toMatch(/an answer of yours: src\/a\/x:1, unsafe/);
    rig.lead = () => ({});
    await engine.acceptFailure(id, 'good enough', { defectId: end.defects[0].id });
    await drive(engine, reaches('ready'));
  }, 120_000);

  it('a no needs no work, and the lead must say so; its own wishes have a limit', async () => {
    const { engine, id, q } = await askedUser();
    await engine.answer(id, q.id, 'Leave for later');
    await drive(engine, reaches('lead'));
    await engine.decide('p', decision({ noWork: 'it can wait' }));
    const end = await drive(engine, reaches('ready'));
    expect(end.decisions.at(-1)).toMatchObject({ by: 'lead', answer: 'Nothing.', why: 'it can wait' });
    expect(toOwner()).toEqual([]);
    expect(rig.turns.a).toBe(1);
    await saveRun({ ...end, status: 'lead', stage: 'integrate', reviewRounds: 2 });
    await expect(engine.decide('p', decision({ fix: [FIX] }))).rejects.toThrow(/no rounds left[^]*forUser/);
  }, 120_000);

  it('the lead must cover every leftover finding, and may accept an ordinary one', async () => {
    const { engine, waits } = await leftover();
    const [d] = waits.defects;
    await expect(engine.decide('p', decision())).rejects.toThrow(new RegExp(`still open: ${d.id}`));
    await expect(engine.decide('p', decision({ accept: [{ defectId: 'nope', reason: 'x' }] }))).rejects.toThrow(/no open finding/);
    expect((await run()).status).toBe('lead');
    await engine.decide('p', decision({ accept: [{ defectId: d.id, reason: 'internal only' }] }));
    const end = await drive(engine, reaches('ready'));
    expect(end.defects).toMatchObject([{ accepted: { by: 'lead', reason: 'internal only' } }]);
    await expect(engine.decide('p', decision())).rejects.toThrow(/does not wait/);
  }, 120_000);

  describe('a question about an open finding, with no rounds left', () => {
    const askAbout = async (kind: string, over: Partial<StageDecision['forUser'][number]> = {}) => {
      const { engine, waits } = await leftover(kind);
      const [d] = waits.defects;
      const question = { question: `Finding ${d.id}: which rule?`, options: ['Rule A', 'Rule B'], recommendation: '' };
      await expect(engine.decide('p', decision({ forUser: [{ ...question, options: ['Rule A', 'Leave for later'] }] }))).rejects.toThrow(/seshmux adds "Leave it as it is"[^]*not "Leave for later"/);
      await expect(engine.decide('p', decision({ forUser: [{ ...question, finding: 'nope' }] }))).rejects.toThrow(/no open finding nope/);
      await engine.decide('p', decision({ proceed: false, instructions: 'Hold until the user answers', forUser: [{ ...question, ...over }] }));
      const { id, questions } = await drive(engine, reaches('user'));
      expect(questions).toMatchObject([{ finding: d.id, options: ['Rule A', 'Rule B', 'Leave it as it is'], text: expect.stringMatching(/^A reviewer found this \(data\) in src\/a\/x:1: unsafe\. Expected: safe\.\n\nThe lead asks: Finding [^]*Every other option starts the repair at once/) }]);
      [rig.told, rig.asked] = [[], []];
      return { engine, id, q: questions[0], d };
    };
    const statuses: string[] = [];
    const follow = (done: (r: Run) => boolean) => (r: Run) => (statuses.push(r.status), done(r));
    beforeEach(() => void (statuses.length = 0));

    it('a way to fix it is the extra round, without another question', async () => {
      const { engine, id, q } = await askAbout('data');
      await engine.answer(id, q.id, 'Rule B\nand a test');
      rig.reply = () => undefined;
      rig.lead = () => ({});
      await drive(engine, follow(reaches('ready')));
      expect(statuses).not.toContain('exhausted');
      expect(statuses).not.toContain('user');
      expect(rig.turns.a).toBe(4);
      expect(toOwner()[0].text).toMatch(/src\/a\/x:1[^]*this answer of the user, which is final: "Rule B and a test"/);
      expect(rechecks()).toHaveLength(1);
    }, 120_000);

    it('leaving it is accepted by the user, also for data, and starts no work', async () => {
      const { engine, id, q, d } = await askAbout('data');
      rig.lead = () => ({});
      await engine.answer(id, q.id, 'Leave it as it is\nnext month');
      const end = await drive(engine, follow(reaches('ready')));
      expect(statuses).not.toContain('exhausted');
      expect(end.defects).toMatchObject([{ id: d.id, accepted: { by: 'user', reason: 'next month' } }]);
      expect(rig.turns.a).toBe(3);
      expect(rig.told.find((t) => t.to === 'lead')!.text).toMatch(/Do not ask about them again:\n- "src\/a\/x:1/);
    }, 120_000);

    it.each(['accept', 'one more round'])('own words go to the lead, accept nothing, and are never lost (%s)', async (next) => {
      const { engine, id, q, d } = await askAbout('data');
      await engine.answer(id, q.id, 'Leave for later');
      const now = await drive(engine, reaches('lead'));
      expect(now.defects[0].accepted).toBeUndefined();
      await expect(engine.decide('p', decision({ noWork: 'later' }))).rejects.toThrow(new RegExp(`still open: ${d.id}`));
      // It does not go round for ever when the lead only says no again.
      const no = decision({ proceed: false, instructions: 'the user decides' });
      await engine.decide('p', no);
      expect((await run()).status).toBe('lead'); // told once that it left out the answer
      await engine.decide('p', no);
      await drive(engine, reaches('exhausted'));
      // Whatever the user chooses now, what they said comes up again, and the run can't pass it.
      const heard = () => rig.told.some((t) => t.to === 'lead' && /The user answered: "Leave for later"/.test(t.text));
      rig.told = [];
      if (next === 'accept') await engine.acceptFailure(id, 'fine', { defectId: d.id });
      else await engine.oneMoreRound(id);
      rig.reply = () => undefined;
      await drive(engine, (r) => r.status === 'lead' && heard());
      await expect(engine.decide('p', decision())).rejects.toThrow(/The user answered: Leave for later/);
      await engine.decide('p', decision({ noWork: 'it is settled' }));
      expect((await drive(engine, reaches('ready'))).decisions.at(-1)).toMatchObject({ by: 'lead', question: expect.stringContaining('Leave for later'), why: 'it is settled' });
    }, 120_000);
  });

  it('a no with nothing open is asked once more with the facts, and the second one stops the run', async () => {
    const { engine, id, q } = await askedUser({ reviewers: ['security'] });
    await engine.answer(id, q.id, 'Fix now');
    await drive(engine, reaches('lead'));
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    const asks = (text: RegExp) => (r: Run) => r.status === 'lead' && rig.told.some((t) => t.to === 'lead' && text.test(t.text));
    const done = await drive(engine, asks(/already carried out[^]*- "Fix now", done in/));
    expect(rig.told.at(-1)!.text).toContain(`done in ${done.head.slice(0, 12)}`);
    const extra = await addTask({ projectId: 'p', goal: 'fix it again', checks: [], provider: 'claude', runId: id, fromLead: true });
    const no = decision({ proceed: false, instructions: 'Hold until the new agent reports' });

    rig.told = [];
    await engine.decide('p', no);
    await drive(engine, asks(/You said not to go on: "Hold until/));
    expect(rig.told.at(-1)!.text).toMatch(/every check passed on [^]*Merged last: "[0-9a-f]+ Merge agent[^]*has not started them[^]*"fix it again"/);
    expect((await run()).status).toBe('lead'); // never on against its no
    await engine.decide('p', no);
    expect((await drive(engine, reaches('blocked'))).note).toMatch(/does not want to go on: Hold/);
    expect((await listTasks()).find((t) => t.id === extra.id)!.state).toBe('todo');

    await engine.resume(id);
    await drive(engine, reaches('lead'));
    await engine.decide('p', decision());
    await drive(engine, reaches('ready'));
    expect(rig.turns.a).toBe(2);
  }, 120_000);

  it('a no that leaves out what the user answered is refused once, and keeps the answer', async () => {
    const { engine, id, q } = await askedUser({ reviewers: ['security'] });
    await engine.answer(id, q.id, 'Yes, include plurals');
    await drive(engine, reaches('lead'));
    const no = decision({ proceed: false, instructions: 'Foundation: add the plurals' });
    rig.told = [];
    await engine.decide('p', no);
    await drive(engine, (r) => r.status === 'lead' && rig.told.some((t) => t.to === 'lead'));
    expect(rig.told.at(-1)!.text).toMatch(/"Foundation: add the plurals" That was not carried out[^]*Missing is fix[^]*The user answered: "Yes, include plurals"/);
    await engine.decide('p', no);
    await drive(engine, reaches('blocked'));

    rig.told = [];
    await engine.resume(id);
    await drive(engine, (r) => r.status === 'lead' && rig.told.some((t) => /The user answered: "Yes, include plurals"/.test(t.text)));
    await engine.decide('p', decision({ fix: [{ ...FIX, answer: 1 }] }));
    rig.lead = () => ({});
    const end = await drive(engine, reaches('ready'));
    expect([rig.turns.a, end.refused]).toEqual([2, undefined]);
  }, 120_000);

  it.each(['after a stage', 'about a blocked agent'])('a lead with old tools stops the run with what to do, and nothing is lost (%s)', async (when) => {
    const stuck = when !== 'after a stage';
    rig.acts.a = ({ dir, turn }) => (stuck && turn === 1 ? { status: 'blocked', questions: ['which colour?'] } : (commit(dir, 'src/a/x', 'good'), { status: 'done' }));
    rig.lead = () => null;
    await approve({ agents: [agent('a')] });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const at = await drive(engine, reaches('lead'));
    expect(at.asking).toEqual(stuck ? ['a'] : []);
    await engine.leadTooOld('p');
    const stopped = await run();
    expect([stopped.status, stopped.note]).toEqual(['blocked', expect.stringMatching(/before seshmux was updated[^]*Close the lead and reopen it/)]);
    await expect(engine.leadTooOld('p')).rejects.toThrow(/does not wait/);
    await engine.resume(id);
    const again = await drive(engine, reaches('lead'));
    expect([again.asking, again.stage, again.note]).toEqual([at.asking, at.stage, undefined]);
    rig.lead = () => ({ answers: stuck ? [{ question: 'which colour?', answer: 'red', why: '' }] : [] });
    await engine.decide('p', decision(rig.lead(again) as Partial<StageDecision>));
    await drive(engine, reaches('ready'));
  }, 120_000);

  it('tells the lead what was merged after an answer it has not settled', async () => {
    const { engine, id, q } = await askedUser({ reviewers: ['security'] });
    const { head } = await run();
    await engine.answer(id, q.id, 'Fix now');
    const text = () => [...rig.told].reverse().find((t) => t.to === 'lead' && /The user answered: "Fix now"/.test(t.text))?.text;
    await drive(engine, () => !!text());
    expect(text()).toMatch(/"Fix now" (Nothing was merged since then|Merged since then)/);
    // Saved before answers had a time, and long ago.
    const old = await run();
    rig.told = [];
    await saveRun({ ...old, leadTold: undefined, answered: old.answered!.map(({ at: _, ...a }) => a), decisions: old.decisions.map((d) => ({ ...d, at: 1 })) });
    await drive(engine, () => !!text());
    expect(text()).toContain(`Merged since then, so look whether this is already done: "${git(old.dir, 'rev-parse', '--short', head)} Merge agent`);
  }, 120_000);

  it('the lead cannot accept a security finding; only the user can', async () => {
    const { engine, waits } = await leftover('security');
    await expect(engine.decide('p', decision({ accept: [{ defectId: waits.defects[0].id, reason: 'x' }] }))).rejects.toThrow(/Only the user/);
    await expect(engine.decide('p', decision({ proceed: false }))).rejects.toThrow(/instructions/);
    await engine.decide('p', decision({ proceed: false, instructions: 'not safe' }));
    await drive(engine, reaches('exhausted'));
    rig.lead = () => ({});
    await engine.acceptFailure(waits.id, 'known', { defectId: waits.defects[0].id });
    expect((await drive(engine, reaches('ready'))).defects).toMatchObject([{ accepted: { by: 'user' } }]);
  }, 120_000);
});

describe('a task outside the run', () => {
  it('cannot merge into the run’s branch by itself or by hand, until the run ends', async () => {
    await approve();
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await engine.settled();
    const dir = join(rig.root, 'other');
    git(rig.repo, 'worktree', 'add', '-q', '-b', 'agent/other', dir, 'feature/x');
    commit(dir, 'other.txt', 'x');
    const task = await addTask({ projectId: 'p', goal: 'other', checks: [{ text: 'ok', done: false }], provider: 'claude' });
    await updateTask(task.id, { state: 'started', dir, branch: 'agent/other', base: 'feature/x', promptSent: true });
    rig.live.push({ ptyId: 'o', cwd: dir });
    const reviewer = createReviewer({
      listLivePtys: async () => rig.live, statusOf: () => 'idle', onChanged: () => {}, write: async () => {}, activeRun, pollMs: 1,
      ask: async () => ({ provider: 'codex', text: JSON.stringify({ checks: [{ n: 1, result: 'met', evidence: '' }], defects: [] }) }),
    });
    const get = async () => (await listTasks()).find((t) => t.id === task.id)!;
    await reviewer.start(await get());
    await vi.waitFor(async () => expect((await get()).reviewNote).toMatch(/Not merged: a run is using feature\/x/), { timeout: 10_000 });
    await expect(reviewer.merge(await get())).rejects.toThrow(/after the run ends/);
    await expect(reviewer.start(await taskOf('a'))).rejects.toThrow(/part of the run/);
    await engine.stop(id);
    await reviewer.merge(await get());
    expect(await get()).toMatchObject({ state: 'done', merged: true });
  }, 60_000);

  it('an agent the lead added joins the run once the user started it', async () => {
    rig.acts.extra = writes('src/extra/x');
    await approve();
    const { engine, starter } = build();
    const { id } = await engine.startRun('p');
    const extra = await addTask({
      projectId: 'p', goal: 'extra', checks: [], provider: 'claude', model: 'b', runId: id, role: 'builder', fromLead: true, owns: ['src/extra'],
    } as Omit<Task, 'id' | 'state' | 'createdAt'>);
    await drive(engine, reaches('ready')); // it waits for the user, and holds nothing up
    await starter.start(extra.id);
    await drive(engine, (r) => r.status === 'ready' && r.agents[extra.id]?.phase === 'merged');
    expect(git(rig.repo, 'show', 'feature/x:src/extra/x')).toBe('good');
  }, 60_000);

  it('one that owns no files may only read, and is finished without a commit', async () => {
    rig.acts.look = () => ({ status: 'done' });
    await approve();
    const { engine, starter } = build();
    const { id } = await engine.startRun('p');
    const { id: look } = await addTask({ projectId: 'p', goal: 'look', checks: [], provider: 'claude', model: 'b', runId: id, role: 'builder', fromLead: true });
    await starter.start(look);
    await drive(engine, (r) => r.status === 'ready' && r.agents[look]?.phase === 'merged');
    expect(merges()).toHaveLength(1);
  }, 60_000);

  it('its work is not merged while the checks run in the folder it would change', async () => {
    rig.acts.extra = writes('src/extra/x');
    writeFileSync(join(rig.root, 'wait.js'), `const go = () => require('fs').existsSync(${JSON.stringify(join(rig.root, 'go'))}) || setTimeout(go, 20); go();`);
    await approve({ checks: [{ id: 'a', name: 'A works', proves: 'a', command: `node "${join(rig.root, 'wait.js')}"` }] });
    const { engine, starter } = build();
    const { id } = await engine.startRun('p');
    const { id: extra } = await addTask({ projectId: 'p', goal: 'extra', checks: [], provider: 'claude', model: 'b', runId: id, role: 'builder', fromLead: true, owns: ['src/extra'] });
    const tickUntil = async (done: (r: Run) => boolean) => {
      for (let i = 0; i < 200 && !done(await run()); i++) {
        await engine.tick();
        await Promise.all(rig.pending);
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(done(await run())).toBe(true);
    };
    await tickUntil((r) => r.stage === 'integrate' && r.status === 'running');
    for (let i = 0; i < 3; i++) await engine.tick(); // the checks have started
    await starter.start(extra);
    await tickUntil((r) => r.agents[extra]?.phase === 'merging');
    for (let i = 0; i < 5; i++) await engine.tick();
    const held = await run();
    writeFileSync(join(rig.root, 'go'), '');
    expect(held.agents[extra].phase).toBe('merging');
    expect(merges()).toHaveLength(1);
    await drive(engine, (r) => r.status === 'ready' && r.agents[extra].phase === 'merged');
    expect(merges()).toHaveLength(2);
  }, 60_000);
});
