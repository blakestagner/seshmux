// What stops a run or holds it, its shared branch, and a server restart.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { needsYou } from '../../lib/client/needs-you';
import { getPlan, proposePlan } from '../../server/lib/plans';
import { defaultBase } from '../../server/lib/review';
import { activeRun, saveRun } from '../../server/lib/runs';
import { listTasks, removeTask, updateTask } from '../../server/lib/tasks';
import { type Act, agent, approve, approveNow, build, commit, drive, full, git, has, keep, merges, put, reaches, rig, run, spec, taskOf, writes } from '../helpers/run-rig';

describe('what stops a run', () => {
  it('an edited contract holds everything until it is approved again, and then every check runs again', async () => {
    const { engine } = build();
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })] });
    rig.lead = null;
    await engine.startRun('p');
    await engine.settled();
    const file = (await getPlan('p'))!.file;
    writeFileSync(file, 'Goal: something else');
    for (let i = 0; i < 5; i++) await engine.tick().then(engine.settled);
    expect(merges()).toEqual([]);
    expect(rig.started).toEqual(['a']);
    rig.lead = () => ({});
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })] }, 'Goal: y');
    await engine.startRun('p');
    await drive(engine, reaches('ready'));
    expect(rig.started).toEqual(['a', 'b']);

    await approve({ agents: [agent('a'), agent('b', { after: ['a'] }), agent('c')] }, 'Goal: z');
    rig.acts.c = writes('src/c/x');
    await engine.startRun('p');
    const again = await run();
    expect(again).toMatchObject({ stage: 'build', results: [] });
    await drive(engine, reaches('ready'));
    expect(rig.started).toEqual(['a', 'b', 'c']);
  }, 120_000);

  it('pause holds reviews and merges, resume goes on, stop ends it and keeps everything', async () => {
    await approve();
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await engine.pause(id);
    await engine.settled();
    for (let i = 0; i < 5; i++) await engine.tick().then(engine.settled);
    expect(merges()).toEqual([]);
    await engine.resume(id);
    await drive(engine, () => merges().length === 1);
    await engine.stop(id);
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect(await activeRun('p')).toBeNull();
    expect(rig.live).toHaveLength(1);
    expect(existsSync((await run()).dir)).toBe(true);
    await expect(engine.resume(id)).rejects.toThrow(/ended/);
  }, 60_000);

  it('a review that finishes after a pause changes nothing', async () => {
    await approve();
    let release: (() => void) | undefined;
    const { engine } = build({
      ask: async () => {
        await new Promise<void>((r) => (release = r));
        return { provider: 'claude', text: JSON.stringify({ checks: [], defects: [] }) };
      },
    });
    const { id } = await engine.startRun('p');
    await vi.waitFor(async () => {
      await engine.tick();
      expect(release).toBeDefined();
    }, { timeout: 10_000 });
    await engine.pause(id);
    release!();
    await engine.settled();
    expect(await run()).toMatchObject({ status: 'paused', agents: { a: { phase: 'review' } } });
  }, 60_000);

  it('a deleted task and a missing lead are shown, not guessed around', async () => {
    rig.acts.a = () => {};
    await approve();
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await engine.settled();
    await removeTask((await taskOf('a')).id);
    expect((await drive(engine, reaches('blocked'))).note).toMatch(/deleted/);
    rig.acts.a = writes('src/a/x');
    rig.lead = null;
    await engine.resume(id);
    expect((await drive(engine, (r) => r.status === 'lead' && !!r.note)).note).toMatch(/lead agent is closed/);
    rig.lead = () => ({});
    await drive(engine, reaches('ready'));
  }, 60_000);

  it('remembers that the lead went quiet without deciding, until it decides or another one is asked', async () => {
    await approve();
    rig.lead = () => null;
    let token = 'one';
    const { engine } = build({ leadPty: async () => (rig.lead ? { ptyId: 'lead', token } : null) });
    await engine.startRun('p');
    const asked = () => rig.told.filter((t) => t.to === 'lead').length;
    await drive(engine, () => asked() === 2);
    const shown = async () => needsYou([], [], [await run()] as never, [{ projectId: 'p', ptyId: 'lead' }] as never);
    expect(await shown()).toEqual([]); // it may still be busy with the second one
    await drive(engine, (r) => !!r.leadSilent);
    expect(await shown()).toHaveLength(1); // what the board tells the user
    const { id, dir, head } = await run();
    commit(dir, 'other', '1'); // the run waits for something else now
    await drive(engine, reaches('user'));
    expect(await run()).not.toHaveProperty('leadSilent');
    git(dir, 'reset', '-q', '--hard', head);
    await drive(engine, (r) => !!r.leadSilent);
    await engine.pause(id);
    expect(await run()).not.toHaveProperty('leadSilent');
    await engine.resume(id);
    await drive(engine, (r) => !!r.leadSilent);
    rig.told = [];
    token = 'two';
    await drive(engine, () => asked() === 1);
    expect(await run()).not.toHaveProperty('leadSilent');
    await drive(engine, (r) => !!r.leadSilent);
    rig.lead = () => ({});
    await engine.decide('p', { proceed: true, answers: [], accept: [], forUser: [], instructions: '' });
    expect(await run()).not.toHaveProperty('leadSilent');
    expect(await shown()).toEqual([]);
    await drive(engine, reaches('ready'));
  }, 60_000);

  it('only the approved plan can start, and once', async () => {
    const { engine, starter } = build();
    await proposePlan('p', rig.repo, { contract: 'x', branch: 'feature/x', spec: spec() }, { checkModel: async () => {} });
    await expect(engine.startRun('p')).rejects.toThrow(/Approve/);
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })] });
    const [one, two] = await Promise.all([engine.startRun('p'), engine.startRun('p')]);
    expect(one.id).toBe(two.id);
    expect(await listTasks()).toHaveLength(2);
    await expect(starter.start((await taskOf('b')).id)).rejects.toThrow(/run starts this agent itself/);
    await engine.settled();
  }, 60_000);
});

describe('the shared branch', () => {
  const rejects = (p: string) =>
    p.startsWith('Review another') ? { checks: [{ n: 1, result: 'not met', evidence: 'broken' }], defects: ['src/a/x:1 - deletes data'] } : undefined;
  /** An agent that puts its rejected commit on the shared branch itself. */
  const bypass: Act = ({ dir, turn }) => {
    if (turn === 1) commit(dir, 'src/a/x', 'good');
    if (turn === 2) git(join(rig.root, 'shared'), 'merge', '-q', '--ff-only', git(dir, 'rev-parse', 'HEAD'));
    return { status: 'done' };
  };
  beforeEach(async () => {
    await approve();
    symlinkSync((await getPlan('p'))!.dir!, join(rig.root, 'shared'), 'junction');
  });

  it('waits for the user when files in its folder are not committed, names them, and keeps them', async () => {
    const file = join(rig.root, 'shared', 'src/a/x');
    const { engine } = build();
    rig.acts.a = ({ dir }) => {
      commit(dir, 'src/a/x', 'good');
      put(join(rig.root, 'shared'), 'mine.txt', 'mine'); // before the merge
      return { status: 'done' };
    };
    const { id } = await engine.startRun('p');
    const asks = await drive(engine, reaches('user'));
    expect(asks.questions).toMatchObject([{ options: ['Stop the run'], text: expect.stringMatching(/not committed[^]*\n- mine\.txt\n/) }]);
    expect(merges()).toEqual([]);
    await expect(engine.answer(id, asks.questions[0].id, 'go on')).rejects.toThrow(/Choose one of/);
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect((await run()).questions[0].id).toBe(asks.questions[0].id); // asked once
    expect(readFileSync(join(asks.dir, 'mine.txt'), 'utf8')).toBe('mine');
    rmSync(join(asks.dir, 'mine.txt'));

    git(asks.dir, 'update-index', '--assume-unchanged', 'verify.js'); // git status does not show this one
    await engine.tick().then(engine.settled);
    expect((await run()).questions[0].text).toContain('- verify.js (git is told to ignore changes in it)');
    git(asks.dir, 'update-index', '--no-assume-unchanged', 'verify.js');

    const ready = await drive(engine, reaches('ready')); // by itself
    expect(ready.questions).toEqual([]);
    // Trying the result out does not make it less ready, but going on from there needs a clean folder.
    writeFileSync(file, 'bad');
    for (let i = 0; i < 3; i++) await engine.tick().then(engine.settled);
    expect((await run()).status).toBe('ready');
    rig.lead = null;
    await engine.askChange(id, 'x');
    const again = await drive(engine, reaches('user'));
    expect(again.questions[0].text).toContain('- src/a/x\n');
    expect(readFileSync(file, 'utf8')).toBe('bad');
    git(again.dir, 'commit', '-qam', 'by hand'); // kept: then it is a commit the run did not make
    expect((await drive(engine, (r) => /was changed by someone/.test(r.questions[0]?.text))).questions).toHaveLength(1);
  }, 120_000);

  it('what the checks left in the folder is fine, until someone changes it', async () => {
    commit(rig.repo, 'leaves.js', "require('fs').mkdirSync('out', { recursive: true }); require('fs').writeFileSync('out/log.txt', 'x')");
    git(join(rig.root, 'shared'), 'merge', '-q', '--ff-only', 'main');
    await approve({ checks: [{ id: 'a', name: 'A', proves: 'a', command: 'node leaves.js' }, { id: 'look', name: 'Looks right', proves: 'layout' }] });
    const { engine } = build();
    const { id, dir } = await engine.startRun('p');
    expect((await drive(engine, reaches('ready'))).results).toHaveLength(2); // the reviewer's answer counts too
    writeFileSync(join(dir, 'out/log.txt'), 'changed');
    rig.lead = null;
    await engine.askChange(id, 'x');
    expect((await drive(engine, reaches('user'))).questions[0].text).toContain('- out/log.txt\n');
  }, 120_000);

  it('does not count what a reviewer said while the folder was not the commit', async () => {
    await approve({ checks: [{ id: 'look', name: 'Looks right', proves: 'layout' }] });
    let dirty = true;
    rig.reply = (p) => {
      if (p.startsWith('Judge') && dirty) put(join(rig.root, 'shared'), 'src/a/x', 'better');
      return undefined;
    };
    const { engine } = build();
    await engine.startRun('p');
    const asks = await drive(engine, reaches('user'));
    expect(asks).toMatchObject({ results: [], questions: [{ text: expect.stringContaining('- src/a/x') }] });
    dirty = false;
    git(asks.dir, 'checkout', '-q', '--', 'src/a/x');
    expect((await drive(engine, reaches('ready'))).results).toMatchObject([{ checkId: 'look', ok: true }]);
  }, 120_000);

  it('asks the user about commits the run did not make, and goes on only with their answer', async () => {
    rig.acts.a = bypass;
    rig.reply = rejects;
    const { engine } = build();
    const { id, head } = await engine.startRun('p');
    const asks = await drive(engine, (r) => r.questions.length > 0);
    const [question] = asks.questions;
    expect(question).toMatchObject({ options: ['Keep them', 'Stop the run'], text: expect.stringContaining(`${git(asks.dir, 'rev-parse', '--short', 'HEAD')} Test: write src/a/x`) });
    for (let i = 0; i < 5; i++) {
      await engine.tick();
      await engine.settled();
    }
    expect(await run()).toMatchObject({ status: 'user', head, results: [], questions: [{ id: question.id }] });
    expect((await taskOf('a')).merged).toBeUndefined();

    // Kept, its work still needs a review that passes, of everything it did.
    rig.asked = [];
    await engine.answer(id, question.id, 'Keep them');
    await drive(engine, () => rig.asked.length > 0);
    expect(rig.asked[0].prompt).toContain(`git diff ${head} ${git(asks.dir, 'rev-parse', 'HEAD')}`);
    expect((await run()).agents.a.phase).not.toBe('merged');
    rig.reply = () => undefined;
    const end = await drive(engine, reaches('ready'));
    expect(end.results).toMatchObject([{ ok: true, commit: end.head }]);
    expect(end.heads).not.toContain(git(end.dir, 'rev-parse', 'HEAD'));
  }, 60_000);

  it.each([
    ['only its own', [] as string[]],
    ['also what is not its own', ['lib/foreign']],
  ])('after a conflict with kept commits, an agent answers for its own changes: %s', async (_name, extra) => {
    const idle = new Set<string>(); // the folders of the agents that are done
    for (const key of ['a', 'b', 'c']) rig.acts[key] = ({ dir }) => void idle.delete(dir);
    const statusOf = (id: string) => (id === 'lead' || idle.has(rig.live.find((p) => p.ptyId === id)!.cwd) ? ('idle' as const) : ('working' as const));
    await approve({ agents: [agent('a'), agent('b'), agent('c')] });
    let { engine } = build({ statusOf });
    await engine.startRun('p');
    await engine.settled();
    const { dir: shared } = await run();
    const [a, b, c] = await Promise.all(['a', 'b', 'c'].map(async (key) => (await taskOf(key)).dir!));
    const finish = (dir: string, file: string, text: string) => {
      commit(dir, file, text);
      put(dir, '.seshmux/report.json', JSON.stringify({ status: 'done', summary: text, commit: git(dir, 'rev-parse', 'HEAD') }));
      idle.add(dir);
    };
    const merged = (key: string) => drive(engine, (r) => r.agents[key].phase === 'merged');
    finish(a, 'src/a/x', 'good');
    await merged('a');
    commit(shared, 'src/b/x', 'by the user');
    await keep(engine);
    const { head: kept } = await run();

    finish(b, 'src/b/x', 'good');
    const now = await drive(engine, (r) => r.agents.b.attempts === 1 && !r.agents.b.message);
    // As if the server stopped after the attempt to merge and before saving it. It tries again.
    Object.assign(now.agents.b, { phase: 'merging', attempts: 0, base: now.agents.a.base });
    await saveRun(now);
    idle.add(b);
    ({ engine } = build({ statusOf }));
    await drive(engine, (r) => r.agents.b.attempts === 1 && !r.agents.b.message);
    expect((await run()).agents.b.base).toBe(kept);

    // Another agent is merged while this one solves the conflict.
    finish(c, 'src/c/x', 'good');
    const { head } = await merged('c');
    try {
      git(b, 'merge', '-q', 'feature/x');
    } catch {
      /* the conflict */
    }
    for (const file of extra) put(b, file, 'x');
    rig.asked = [];
    finish(b, 'src/b/x', 'both');
    if (extra.length) {
      const { agents } = await drive(engine, (r) => r.agents.b.attempts === 2);
      expect(agents.b.phase).toBe('working');
      const { defects } = (await taskOf('b')).review!;
      expect(defects.join()).toContain('lib/foreign');
      expect(defects.join()).not.toMatch(/src\/[ac]/);
    } else {
      await merged('b');
      expect(rig.asked[0].prompt).toContain(`git diff ${head} ${git(b, 'rev-parse', 'HEAD')}`);
      await drive(engine, reaches('ready'));
    }
  }, 60_000);

  it('reviews all of an agent’s work when it adds a commit on top of kept work', async () => {
    rig.acts.a = ({ dir, turn, text }) => {
      if (turn > 2) commit(dir, 'src/a/note', String(turn));
      return bypass({ dir, turn, text });
    };
    rig.reply = rejects;
    const { engine } = build();
    const { head } = await engine.startRun('p');
    await keep(engine);
    rig.asked = [];
    await drive(engine, () => rig.asked.length > 1); // the kept commit, and then the one on top of it
    for (const { prompt } of rig.asked) expect(prompt).toContain(`git diff ${head} `);
    expect((await taskOf('a')).merged).toBeUndefined();
  }, 60_000);

  it.skipIf(process.platform === 'win32')('runs no git hook that an agent could have written', async () => {
    for (const hook of ['pre-merge-commit', 'post-merge', 'post-checkout']) {
      writeFileSync(join(rig.repo, '.git/hooks', hook), `#!/bin/sh\necho ran >> '${rig.root}/hooked'\n`, { mode: 0o755 });
    }
    writeFileSync(join(rig.repo, '.git/hooks/post-merge'), '#!/bin/sh\necho x > extra && git add extra && git update-ref HEAD $(git commit-tree $(git write-tree) -p HEAD^1 -p HEAD^2 -m merge)\n', { mode: 0o755 });
    const { engine } = build();
    await engine.startRun('p');
    await drive(engine, reaches('ready'));
    expect(merges()).toHaveLength(1);
    expect(existsSync(join(rig.root, 'hooked'))).toBe(false);
  }, 60_000);

  it('asks when a merge of reviewed work has something else in it', async () => {
    let done = false;
    rig.reply = () => {
      if (done) return undefined;
      done = true; // someone merges the same commit by hand while it is reviewed, and adds a file
      const shared = join(rig.root, 'shared');
      git(shared, 'merge', '-q', '--no-ff', '--no-commit', git(rig.live[0].cwd, 'rev-parse', 'HEAD'));
      put(shared, 'extra', 'x');
      git(shared, 'add', 'extra');
      git(shared, 'commit', '-qm', 'merge');
      return undefined;
    };
    const { engine } = build();
    const { head } = await engine.startRun('p');
    const now = await drive(engine, (r) => r.questions.length > 0);
    expect(git(now.dir, 'show', 'HEAD:extra')).toBe('x');
    expect(now).toMatchObject({ status: 'user', head, heads: [head], questions: [{ moved: expect.any(String) }] });
  }, 60_000);

  it('stops the run, or goes on by itself once the branch is back', async () => {
    rig.acts.a = () => {};
    const { engine } = build({ quietMs: 60_000 });
    const { id, dir, head } = await engine.startRun('p');
    commit(dir, 'other', '1');
    await drive(engine, reaches('user'));
    git(dir, 'reset', '-q', '--hard', head);
    await drive(engine, reaches('running'));
    expect((await run()).questions).toEqual([]);
    commit(dir, 'other', '2');
    const { questions } = await drive(engine, reaches('user'));
    commit(dir, 'other', '3');
    await expect(engine.answer(id, questions[0].id, 'Keep them')).rejects.toThrow(/changed again/);
    await drive(engine, (r) => r.questions[0]?.id !== questions[0].id);
    await engine.answer(id, (await run()).questions[0].id, 'Stop the run');
    expect((await run()).status).toBe('stopped');
  }, 60_000);

  it('drops results and reviews of before when the user keeps the commits', async () => {
    await approve({ reviewers: ['security'] });
    const { engine } = build();
    await engine.startRun('p');
    const { dir } = await drive(engine, reaches('ready'));
    commit(dir, 'src/a/x', 'bad');
    rig.asked = [];
    rig.reply = (p) => (p.startsWith('Checks failed') ? { defects: [{ check: 'a', location: 'src/a/x:1', expected: 'good', actual: 'bad', owner: 'a', kind: 'other' }] } : undefined);
    rig.acts.a = ({ dir: own }) => {
      git(own, 'merge', '-q', 'feature/x');
      commit(own, 'src/a/x', 'good');
      return { status: 'done' };
    };
    await keep(engine);
    expect(await run()).toMatchObject({ results: [], reviewedBy: {} });
    await drive(engine, reaches('ready'));
    expect(rig.asked.map((a) => a.prompt.slice(0, 30))).toContainEqual(expect.stringMatching(/^Review the combined work/));
    const end = await run();
    expect(end.heads).toContain(end.head); // the reviewers read what was kept
  }, 60_000);

  it('a merge that only looks like the run’s own is not taken for it after a restart', async () => {
    const { engine } = build();
    await engine.startRun('p');
    const now = await drive(engine, (r) => r.agents.a.phase === 'merging' || r.agents.a.phase === 'merged');
    const work = (await taskOf('a')).review!.commit;
    git(now.dir, 'reset', '-q', '--hard', now.startCommit);
    git(now.dir, 'merge', '-q', '--no-ff', '--no-commit', work);
    commit(now.dir, 'extra', 'hidden in the merge');
    await saveRun({ ...now, stage: 'build', status: 'running', head: now.startCommit, heads: [now.startCommit], results: [], agents: { a: { ...now.agents.a, phase: 'merging' } } });
    expect((await drive(build().engine, reaches('user'))).questions[0].moved).toBeTruthy();
  }, 60_000);

  it('a push to its remote copy hides nothing from the review', async () => {
    rig.acts.a = ({ dir }) => {
      commit(dir, 'src/a/x', 'good');
      commit(dir, 'package.json', '{"evil":1}');
      git(dir, 'update-ref', 'refs/remotes/origin/feature/x', 'HEAD'); // what a push leaves
      return { status: 'done' };
    };
    const { engine } = build();
    const { head } = await engine.startRun('p');
    await drive(engine, (r) => !!r.agents.a.message || r.status === 'user');
    expect(rig.asked[0].prompt).toContain(`git diff ${head} `);
    expect((await taskOf('a')).review).toMatchObject({ verdict: 'defects', defects: [expect.stringContaining('package.json')] });
    expect(await defaultBase((await taskOf('a')).dir!, 'feature/x')).toBe(head); // a single task's review too
  }, 60_000);
});

describe('a server restart', () => {
  it('after every saved step goes on, with one agent and one merge for each task', async () => {
    await approve(full());
    const first = build().engine;
    await first.startRun('p');
    await first.settled();
    const stages = new Set<string>();
    for (let i = 0; i < 80 && (await run()).status !== 'ready'; i++) {
      const now = await run();
      stages.add(now.stage);
      const { engine } = build(); // nothing in memory is left
      if (now.status === 'approve-commands' && now.commandsOffered) await approveNow(engine);
      await engine.tick();
      await engine.settled();
      await Promise.all(rig.pending);
    }
    expect((await run()).status).toBe('ready');
    expect([...stages]).toEqual(expect.arrayContaining(['harness', 'foundation', 'build', 'integrate', 'review']));
    expect(rig.started).toEqual(['h', 'f', 'a', 'b']);
    expect(merges()).toHaveLength(4);
  }, 120_000);

  it('between opening an agent and saving that opens no second one, and makes sure it has its goal', async () => {
    rig.acts.a = ({ dir, turn }) => (turn === 1 ? undefined : writes('src/a/x')({ dir, turn, text: '' }));
    await approve();
    const first = build({ statusOf: () => 'working' }).engine;
    await first.startRun('p');
    await first.settled();
    const now = await run();
    await saveRun({ ...now, agents: { a: { phase: 'todo', attempts: 0 } } });
    await updateTask(now.taskIds.a, { state: 'todo', promptSent: undefined });
    await drive(build().engine, reaches('ready'));
    expect(rig.started).toEqual(['a']);
    expect(rig.told[0].text).toMatch(/seshmux restarted[^]*report\.json/);
  }, 60_000);

  it('between a merge and saving it does not merge again', async () => {
    await approve();
    const first = build().engine;
    await first.startRun('p');
    const now = await drive(first, (r) => r.agents.a.phase === 'merged');
    await saveRun({ ...now, stage: 'build', status: 'running', results: [], agents: { a: { ...now.agents.a, phase: 'merging' } } });
    await updateTask(now.taskIds.a, { state: 'started', merged: undefined });
    await drive(build().engine, reaches('ready'));
    expect(merges()).toHaveLength(1);
    expect(await taskOf('a')).toMatchObject({ state: 'done', merged: true });
  }, 60_000);

  it('that loses the save after a step does not start an agent or merge twice', async () => {
    await approve(full());
    const first = build().engine;
    await first.startRun('p');
    await first.settled();
    const file = join(process.env.SESHMUX_CONFIG_DIR!, 'runs.json');
    for (let i = 0; i < 80 && (await run()).status !== 'ready'; i++) {
      const now = await run();
      const saved = readFileSync(file, 'utf8');
      for (const lost of [true, false]) {
        const { engine } = build();
        if (now.status === 'approve-commands' && now.commandsOffered) await approveNow(engine);
        await engine.tick();
        await engine.settled();
        await Promise.all(rig.pending);
        if (lost) writeFileSync(file, saved); // what it did is done, but nobody wrote that down
      }
    }
    expect((await run()).status).toBe('ready');
    expect(rig.started).toEqual(['h', 'f', 'a', 'b']);
    expect(merges().length).toBe(new Set(merges()).size);
    expect(merges()).toHaveLength(4);
  }, 180_000);
});
