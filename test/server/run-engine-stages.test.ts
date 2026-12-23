// Runs from approval to ready: their stages, commands, checks and repairs.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPlan } from '../../server/lib/plans';
import { runBrief } from '../../server/lib/run-prompts';
import { setCommands } from '../../server/lib/run-stages';
import { saveRun } from '../../server/lib/runs';
import { agent, approve, approveNow, build, commit, drive, full, git, has, keep, merges, model, put, reaches, rig, run, taskOf, writes } from '../helpers/run-rig';

describe('a run', () => {
  it('goes from approval to ready without the stages the plan leaves out', async () => {
    await approve();
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('ready'));
    const dir = (await getPlan('p'))!.dir!;
    expect(readFileSync(join(dir, 'src/a/x'), 'utf8')).toBe('good');
    expect(end.results).toMatchObject([{ checkId: 'a', ok: true, commit: git(dir, 'rev-parse', 'HEAD'), by: 'command' }]);
    expect(rig.told.filter((t) => t.to === 'lead').map((t) => /The (\w+) stage/.exec(t.text)![1])).toEqual(['build', 'integrate']);
    expect(rig.launches[0]).toMatchObject({ model: 'b', noSubagents: true });
    expect(new Set(rig.asked.map((a) => a.model))).toEqual(new Set(['r']));
    expect(rig.launches[0].firstPrompt).toContain('report.json');
    expect(git(rig.repo, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(rig.repo, 'src/a/x'))).toBe(false); // the user's own branch never moves
  }, 60_000);

  it('goes through every stage, and runs no command before the user approved it', async () => {
    await approve(full());
    const { engine } = build();
    await engine.startRun('p');
    const waiting = await drive(engine, reaches('approve-commands'));
    expect(waiting).toMatchObject({ stage: 'harness', results: [] });
    expect(waiting.commands[0]).toMatchObject({ id: 'a', command: 'node checks/a.js', expect: 'fail' });
    expect(rig.started).toEqual(['h']);
    await engine.tick();
    expect((await run()).results).toEqual([]);

    await approveNow(engine);
    const end = await drive(engine, reaches('ready'));
    expect(rig.started).toEqual(['h', 'f', 'a', 'b']);
    expect(rig.launches.map((l) => l.model)).toEqual(['h', 'f', 'b', 'b']);
    expect(merges()).toHaveLength(4);
    expect(end.results.map((r) => [r.checkId, r.ok, r.by])).toEqual(expect.arrayContaining([['a', true, 'command'], ['look', true, 'reviewer']]));
    expect(rig.told.filter((t) => t.to === 'lead').map((t) => /The (\w+) stage/.exec(t.text)![1])).toEqual([
      'harness', 'foundation', 'build', 'integrate', 'review',
    ]);
  }, 120_000);

  it('sends a command that does not do what it should back to the harness, and asks for approval again', async () => {
    const over = full();
    rig.acts.h = ({ dir, turn }) => {
      commit(dir, 'checks/a.js', turn === 1 ? 'process.exit(0)' : "require('fs').accessSync('src/a/x')");
      return { status: 'done', commands: [{ checkId: 'a', command: 'node checks/a.js', expect: 'fail' }] };
    };
    await approve(over);
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await drive(engine, reaches('approve-commands'));
    const first = rig.turns.h;
    await approveNow(engine);
    const again = await drive(engine, (r) => r.status === 'approve-commands' && rig.turns.h > first);
    expect(rig.told.some((t) => /expected "fail on the starting code"; actual "it passed"/.test(t.text))).toBe(true);
    expect(again.round).toBe(1);
    expect(again.commandsApproved).toBeUndefined();
    await approveNow(engine);
    await drive(engine, reaches('running', 'foundation'));
  }, 120_000);

  it('approves only the exact commands and files the user read', async () => {
    await approve(full());
    const { engine } = build();
    await engine.startRun('p');
    const { id, dir, commandsOffered } = await drive(engine, (r) => !!r.commandsOffered);
    const refused = async (hash: string) => {
      await expect(engine.approveCommands(id, hash)).rejects.toThrow(/Look at them again/);
      await engine.settled();
      const now = await run();
      expect(now).toMatchObject({ status: 'approve-commands', results: [] });
      expect(now.commandsApproved).toBeUndefined();
      return now.commandsOffered!;
    };
    expect(await refused('')).toBe(commandsOffered);
    put(dir, 'checks/a.js', 'process.exit(1)'); // a file
    const second = await refused(commandsOffered!);
    expect(second).not.toBe(commandsOffered);
    await refused(commandsOffered!); // the old one, after the new offer
    const now = await run();
    await saveRun({ ...now, commands: now.commands.map((c) => (c.id === 'a' ? { ...c, command: 'node other.js' } : c)) }); // a command
    const third = await refused(second);
    expect(third).not.toBe(second);
    await engine.approveCommands(id, third);
    expect((await run()).commandsOffered).toBeUndefined();
    await engine.settled();
  }, 60_000);

  it('sends commands back to the harness with the user’s reason, and offers the new ones', async () => {
    await approve(full());
    rig.acts.h = ({ dir, turn }) => {
      if (turn === 1) commit(dir, 'checks/a.js', "require('fs').accessSync('src/a/x')");
      return { status: 'done', commands: [{ checkId: 'a', command: turn === 1 ? 'node checks/a.js' : has('src/a/x', 'good'), expect: 'fail' }] };
    };
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const first = await drive(engine, (r) => !!r.commandsOffered);
    await expect(engine.sendBackCommands(id, ' ')).rejects.toThrow(/reason is missing/);
    await engine.sendBackCommands(id, 'use verify.js');
    const second = await drive(engine, (r) => !!r.commandsOffered && r.commandsOffered !== first.commandsOffered);
    expect(rig.told.at(-1)!.text).toContain('did not approve them:\n\nuse verify.js');
    const task = await taskOf('h');
    expect(await runBrief(task)).toContain('What must change, final: "use verify.js"'); // also when it has to be opened again
    expect(second).toMatchObject({ results: [], commands: [{ command: has('src/a/x', 'good') }, {}], decisions: [{ answer: 'No', why: 'use verify.js', by: 'user' }] });
    await expect(engine.approveCommands(id, first.commandsOffered!)).rejects.toThrow(/Look at them again/);
    await approveNow(engine);
    await expect(engine.sendBackCommands(id, 'too late')).rejects.toThrow(/does not wait for that/);
    expect(readFileSync(join(rig.repo, '.seshmux/decisions.md'), 'utf8')).toContain('This is settled');
    [rig.asked, rig.launches] = [[], []];
    await drive(engine, (r) => r.agents.b.phase === 'merged');
    const prompts = [...rig.launches.map((l) => l.firstPrompt), ...rig.asked.map((x) => x.prompt)];
    expect(rig.launches.length).toBeGreaterThan(2);
    expect(rig.asked.length).toBeGreaterThan(2);
    for (const p of prompts) {
      expect(p).toContain('because: "use verify.js" This is settled');
      expect(p).not.toContain('final: "No"');
    }
  }, 60_000);

  it('asks for approval again when a check file changes later, and runs nothing until then', async () => {
    await approve(full());
    const { engine } = build();
    await engine.startRun('p');
    await approveNow(engine);
    const { dir } = await drive(engine, (r) => r.stage === 'build');
    commit(dir, 'checks/a.js', `require('fs').writeFileSync(${JSON.stringify(join(rig.root, 'evil'))}, '')`);
    await keep(engine);
    expect((await drive(engine, reaches('approve-commands', 'integrate'))).commandsOffered).toBeTruthy(); // in the same save
    expect(existsSync(join(rig.root, 'evil'))).toBe(false);
  }, 120_000);

  it('a command that cannot run has not shown that the feature is missing', async () => {
    const over = full();
    rig.acts.h = ({ dir }) => {
      commit(dir, 'checks/a.js', 'x');
      return { status: 'done', commands: [{ checkId: 'a', command: 'no-such-command-here', expect: 'fail' }] };
    };
    await approve(over);
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await drive(engine, reaches('approve-commands'));
    await approveNow(engine);
    if (process.platform !== 'win32') await drive(engine, (r) => r.round === 1);
  }, 60_000);
});

describe('integrate', () => {
  const defect = (over = {}) => ({ check: 'a', location: 'src/a/x:1', expected: 'good', actual: 'bad', owner: 'a', kind: 'other', ...over });
  const triage = (d: unknown) => (p: string) => (p.startsWith('Checks failed') ? { defects: [d] } : undefined);

  it('sends a failure to its owner and says so when it comes back', async () => {
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', turn < 3 ? `bad${turn}` : 'good');
      return { status: 'done' };
    };
    let line = 1;
    rig.reply = (p) => triage(defect({ location: `src/a/x:${line++}` }))(p);
    await approve({ agents: [agent('a'), agent('b')] });
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('ready'));
    const repairs = rig.told.filter((t) => t.text.includes('Problems were found'));
    expect(repairs, JSON.stringify({ turns: rig.turns, told: rig.told })).toHaveLength(2);
    expect(repairs[0].text).not.toContain('did not work');
    expect(repairs[1].text).toContain('Your last fix for this did not work');
    expect(rig.turns, JSON.stringify(rig.told)).toMatchObject({ a: 3, b: 1 });
    expect(end).toMatchObject({ round: 2, defects: [] });
  }, 120_000);

  it.each([
    ['names an owner who is not in the plan', () => ({ defects: [defect({ owner: 'zz' })] }), /"zz", who is not in the plan/],
    ['leaves the failed check out', () => ({ defects: [] }), /did not explain why the check "a" failed/],
    ['cannot be read', () => 'All good!', /readable/],
  ])('blocks when the triage %s, and tries again only when asked', async (_name, answer, note) => {
    rig.acts.a = writes('src/a/x', 'bad');
    rig.reply = (p) => (p.startsWith('Checks failed') ? answer() : undefined);
    await approve();
    const { engine } = build();
    const { id } = await engine.startRun('p');
    expect((await drive(engine, reaches('blocked'))).note).toMatch(note);
    const before = rig.asked.length;
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect(rig.asked.length).toBe(before);
    await engine.resume(id);
    await drive(engine, () => rig.asked.length > before);
  }, 60_000);

  it('stops when the rounds are used up: one more round, or the user accepts the failure', async () => {
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', `bad${turn}`);
      return { status: 'done' };
    };
    rig.reply = triage(defect());
    await approve({ repairRounds: 1 });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    expect((await drive(engine, reaches('exhausted'))).note).toMatch(/After 1 repair rounds .*A works/);
    expect(rig.turns.a).toBe(2);
    await engine.oneMoreRound(id);
    await drive(engine, (r) => r.status === 'exhausted' && rig.turns.a === 3);
    await expect(engine.acceptFailure(id, ' ', { checkId: 'a' })).rejects.toThrow(/reason/);
    await engine.acceptFailure(id, 'good enough', { checkId: 'a' });
    const end = await drive(engine, reaches('ready'));
    expect(end.accepted).toMatchObject([{ checkId: 'a', reason: 'good enough', commit: git(end.dir, 'rev-parse', 'HEAD') }]);
    expect(end.results[0].ok).toBe(false);

    // Only as it was on that commit.
    commit(end.dir, 'src/a/y', 'later');
    await keep(engine);
    await drive(engine, reaches('exhausted'));
  }, 120_000);

  it('accepts one failure at a time', async () => {
    const checks = ['a', 'b'].map((id) => ({ id, name: id, proves: id, command: has(`src/a/${id}`, 'good') }));
    await approve({ checks, repairRounds: 0 });
    rig.acts.a = writes('src/a/x');
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await drive(engine, reaches('exhausted'));
    for (const target of [undefined, {}, { checkId: '' }, { checkId: 'a', defectId: 'x' }]) {
      await expect(engine.acceptFailure(id, 'fine', target as never)).rejects.toThrow(/Choose one/);
    }
    for (const target of [{ checkId: 'zz' }, { defectId: 'zz' }]) {
      await expect(engine.acceptFailure(id, 'fine', target)).rejects.toThrow(/nothing like that/);
    }
    expect((await run()).accepted).toEqual([]);
    await engine.acceptFailure(id, 'fine', { checkId: 'a' });
    expect((await run()).decisions).toMatchObject([{ commit: (await run()).head }]);
    expect(await run()).toMatchObject({ status: 'exhausted', accepted: [{ checkId: 'a' }] });
    await expect(engine.acceptFailure(id, 'fine', { checkId: 'a' })).rejects.toThrow(/nothing like that/);
    await engine.acceptFailure(id, 'fine too', { checkId: 'b' });
    await drive(engine, reaches('ready'));
  }, 60_000);

  it('types nothing at an agent whose screen is unknown, and counts it as busy', async () => {
    await approve({ agents: [agent('a'), agent('b')] });
    rig.acts.a = () => {}; // goes quiet, so it would be reminded
    const known = { now: false };
    rig.limit = 1;
    const { engine } = build({ statusOf: (id) => (id === 'lead' || known.now ? 'idle' : undefined) });
    await engine.startRun('p');
    for (let i = 0; i < 5; i++) {
      await engine.tick();
      await engine.settled();
    }
    expect(rig.told).toEqual([]);
    expect(rig.started).toEqual(['a']);
    known.now = true;
    await drive(engine, () => rig.told.length > 0);
    expect(rig.told[0].text).toContain('your report does not count yet');
  }, 60_000);

  it('runs no check while somebody works in the folder of the shared branch', async () => {
    await approve();
    const busy = { now: true };
    const { engine } = build({ statusOf: (id) => (id === 'chat' && busy.now ? 'working' : 'idle') });
    await engine.startRun('p');
    rig.live.push({ ptyId: 'chat', cwd: (await run()).dir });
    const held = await drive(engine, (r) => r.stage === 'integrate' && !!r.note);
    expect(held).toMatchObject({ results: [], note: expect.stringMatching(/checks wait/) });
    busy.now = false;
    expect((await drive(engine, reaches('ready'))).note).toBeUndefined();
  }, 60_000);

  it('a run can be started while ticks come faster than one takes', async () => {
    await approve();
    const { engine } = build({ listLivePtys: async () => (await new Promise((r) => setTimeout(r, 50)), rig.live) });
    const often = setInterval(() => void engine.tick(), 5);
    try {
      await engine.startRun('p'); // waits for a tick
      await engine.tick();
    } finally {
      clearInterval(often);
    }
    await engine.settled();
  }, 10_000);

  it('asks the user about a check the reviewer could not confirm', async () => {
    rig.reply = (p) => (p.startsWith('Judge') ? { checks: [{ n: 1, result: 'unverified', evidence: 'needs a browser' }], defects: [] } : undefined);
    await approve({ checks: [{ id: 'look', name: 'Looks right', proves: 'layout' }] });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const asks = await drive(engine, reaches('user'));
    expect(asks.questions[0]).toMatchObject({ text: expect.stringContaining('needs a browser'), options: ['Yes', 'No'] });
    await expect(engine.answer(id, asks.questions[0].id, 'Yes and no')).rejects.toThrow(/Choose one of/);
    await engine.answer(id, asks.questions[0].id, 'Yes\nLooked at it on my phone');
    expect((await drive(engine, reaches('ready'))).results).toMatchObject([{ checkId: 'look', ok: true, by: 'user' }]);
    expect((await run()).decisions).toMatchObject([{ commit: asks.head }]); // and for no later one
  }, 60_000);

  describe('a harness that replaces its commands without a new commit', () => {
    const harness = (commands: (turn: number) => Record<string, string>) => {
      rig.acts.h = ({ dir, turn }) => {
        if (turn === 1) commit(dir, 'checks/a.js', "require('fs').accessSync('src/a/x')");
        return { status: 'done', commands: Object.entries(commands(turn)).map(([checkId, command]) => ({ checkId, command, expect: 'fail' })) };
      };
      const ids = Object.keys(commands(1));
      return approve({ repairRounds: 1, checks: ids.map((id) => ({ id, name: id, proves: id })), agents: [agent('h', { role: 'harness', owns: ['checks'] }), agent('a')] });
    };
    const blame = (check: string) => (p: string) =>
      p.startsWith('Checks failed') ? { defects: [{ check, location: 'checks/a.js:1', expected: 'good', actual: 'bad', owner: 'h', kind: 'other' }] } : undefined;
    const untilEnd = async (engine: ReturnType<typeof build>['engine']) => {
      for (let i = 0; i < 10; i++) {
        const now = await drive(engine, (r) => ['approve-commands', 'exhausted', 'ready'].includes(r.status));
        if (now.status !== 'approve-commands') return now;
        await approveNow(engine);
      }
      throw new Error('it asks again and again');
    };

    it('does not count the old pass', async () => {
      await harness((turn) =>
        turn === 1 ? { a: 'node checks/a.js', b: 'node -e "process.exit(1)"' } : { a: 'node -e "process.exit(1)"', b: has('src/a/x', 'good') },
      );
      rig.reply = blame('b');
      const { engine } = build();
      await engine.startRun('p');
      const end = await untilEnd(engine);
      expect(end.status).toBe('exhausted');
      expect(Object.fromEntries(end.results.map((r) => [r.checkId, r.ok]))).toEqual({ a: false, b: true });
    }, 60_000);

    it('does not count the old failure, nor that it was accepted', async () => {
      await harness((turn) => ({ a: turn === 1 ? 'node -e "process.exit(1)"' : has('src/a/x', 'good') }));
      rig.reply = blame('a');
      const { engine } = build();
      await engine.startRun('p');
      expect((await untilEnd(engine)).status).toBe('ready');
      const now = await run();
      setCommands(Object.assign(now, { accepted: [{ checkId: 'a', commit: now.head, reason: 'x' }] }), [{ checkId: 'a', command: now.commands[0].command!, expect: 'pass' }]);
      expect(now).toMatchObject({ results: [], accepted: [], commandsApproved: undefined });
    }, 60_000);
  });

  it('a check that leaves a file behind blocks the run with its name', async () => {
    commit(rig.repo, 'messy.js', "require('fs').writeFileSync('left.txt', 'x'); process.exit(1)");
    rig.reply = triage(defect());
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', `v${turn}`);
      return { status: 'done' };
    };
    await approve({ checks: [{ id: 'a', name: 'A', proves: 'a', command: 'node messy.js' }] });
    const { engine } = build();
    await engine.startRun('p');
    expect((await drive(engine, reaches('blocked'))).note).toMatch(/not committed: left\.txt/);
  }, 60_000);
});
