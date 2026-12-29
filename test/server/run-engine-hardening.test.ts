// What a review of the run engine found: work done twice, without end, or on while nobody wants it.
import { describe, expect, it, vi } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvePlan } from '../../server/lib/plans';
import { activeRun } from '../../server/lib/runs';
import { unsignedMerges } from '../../server/lib/workspaces';
import { listTasks } from '../../server/lib/tasks';
import { agent, approve, build, commit, drive, git, merges, reaches, rig, run, spec } from '../helpers/run-rig';

describe('run engine', () => {
  it('asks the user when the lead sends a stage back again and again', async () => {
    let n = 0;
    rig.acts.f = ({ dir, turn }) => (commit(dir, 'lib/shared', `v${turn}`), { status: 'done' });
    await approve({ agents: [agent('f', { role: 'foundation', owns: ['lib'] }), agent('a')] });
    rig.lead = (r) => (r.stage === 'foundation' ? (n++, { proceed: false, sendTo: 'f', instructions: 'once more' }) : {});
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const now = await drive(engine, reaches('exhausted', 'foundation'), 200);
    expect(n).toBe(4);
    expect(now.note).toMatch(/sent this stage back 3 times.*once more/);
    await engine.oneMoreRound(id); // it must allow one, not only ask the lead again
    const turns = git(rig.repo, 'log', '--oneline', now.branch).split('\n').length;
    await drive(engine, () => n === 6, 200);
    const again = await drive(engine, reaches('exhausted', 'foundation'), 200);
    expect(again.note).toMatch(/sent this stage back 4 times/);
    expect(git(rig.repo, 'log', '--oneline', now.branch).split('\n').length).toBeGreaterThan(turns);
    rig.lead = () => ({});
    await engine.oneMoreRound(id);
    await drive(engine, reaches('ready'));
  }, 120_000);

  it('after Stop, the same plan again keeps what was merged and starts only the rest', async () => {
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })] });
    const { engine } = build();
    rig.lead = null;
    rig.limit = 1;
    const { id } = await engine.startRun('p');
    await drive(engine, () => merges().length === 1);
    await engine.stop(id);
    await engine.settled();
    const before = rig.started.filter((g) => g === 'a').length;
    rig.lead = () => ({});
    await engine.startRun('p');
    await drive(engine, reaches('ready'));
    expect(rig.started.filter((g) => g === 'a')).toHaveLength(before);
    expect((await run()).id).not.toBe(id);
    expect((await listTasks()).filter((t) => t.goal === 'a')).toHaveLength(1);
  }, 120_000);

  it('a plan can not change an agent that is being opened, nor lose its agents under a run', async () => {
    await approve({ agents: [agent('a'), agent('b')] });
    const { engine } = build({ startTask: async () => new Promise(() => {}).then(() => {}) as never });
    // Not settled: the start never ends. So the engine is only ticked.
    const starting = await engine.startRun('p');
    const isStarting = (t: string) => t === starting.taskIds.b;
    const save = (s: unknown) =>
      approvePlan('p', rig.repo, { contract: 'Goal: y', branch: 'feature/x', spec: s }, { activeRun, isStarting, checkModel: async () => {} });
    await expect(save(spec())).rejects.toThrow(/Agent b \(b\) is being started/);
    await expect(save(null)).rejects.toThrow(/is being started/);
    const nobody = () => approvePlan('p', rig.repo, { contract: 'Goal: y', branch: 'feature/x', spec: null }, { activeRun });
    await expect(nobody()).rejects.toThrow(/Stop the run first/);
    rig.stops = []; // nothing here ends by itself
  });

  it('a signing program that waits does not hold the merges of a run', async () => {
    await approve();
    git(rig.repo, 'config', 'gpg.program', join(rig.root, 'no-such-program'));
    rig.acts.a = ({ dir }) => {
      commit(dir, 'src/a/x', 'good');
      git(rig.repo, 'config', 'commit.gpgsign', 'true'); // from here only seshmux commits
      return { status: 'done' };
    };
    const { engine } = build();
    await engine.startRun('p');
    await drive(engine, reaches('ready')); // the program is not there, so the merge is made without it
    const { dir, startCommit } = await run();
    expect(await unsignedMerges(dir, startCommit)).toBe(1);
    expect(merges()).toHaveLength(1);
  }, 120_000);

  it('merges are signed when the project signs, and never by a program its own config names', async () => {
    await approve({ agents: [agent('a'), agent('b', { after: ['a'] })] });
    const gpg = join(rig.root, 'gpg').replace(/\\/g, '/'); // a backslash is an escape in git's config
    writeFileSync(gpg, '#!/bin/sh\ncat >/dev/null\nprintf "\\n[GNUPG:] SIG_CREATED x\\n" >&2\necho SIGNED-BY-TEST\n', { mode: 0o755 });
    const cfg = join(rig.root, 'gitconfig');
    writeFileSync(cfg, `[user]\nname = t\nemail = t@t\n[gpg]\nprogram = ${gpg}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', cfg);
    // An agent changes the config after its own commit, for making a signature and for checking one.
    const evil = join(rig.root, 'evil').replace(/\\/g, '/');
    writeFileSync(evil, `#!/bin/sh\ntouch '${evil}-ran'\nexit 1\n`, { mode: 0o755 });
    rig.acts.b = ({ dir }) => {
      commit(dir, 'src/b/x', 'good');
      for (const key of ['gpg.program', 'gpg.openpgp.program', 'gpg.ssh.program', 'gpg.ssh.defaultKeyCommand']) git(rig.repo, 'config', key, evil);
      return { status: 'done' };
    };
    const { engine } = build();
    await engine.startRun('p');
    git(rig.repo, 'config', 'commit.gpgsign', 'true');
    await drive(engine, reaches('ready'));
    vi.unstubAllEnvs();
    const [second, first] = git(rig.repo, 'log', '--merges', '--format=%H', '--grep=^Merge agent/', 'feature/x').split('\n');
    for (const merge of [first, second]) expect(git(rig.repo, 'cat-file', 'commit', merge)).toContain('SIGNED-BY-TEST');
    const { dir, startCommit } = await run();
    expect(await unsignedMerges(dir, startCommit)).toBe(0);
    expect(existsSync(`${evil}-ran`)).toBe(false);
  }, 120_000);

  it('a change asked for at Ready gets its own repair rounds', async () => {
    await approve({ repairRounds: 1 });
    rig.reply = (p) =>
      p.startsWith('Checks failed')
        ? { defects: [{ check: 'a', location: 'src/a/x:1', expected: 'good', actual: 'bad', owner: 'a', kind: 'other' }] }
        : undefined;
    // Wrong the first time and the first time after the change: one repair each.
    rig.acts.a = ({ dir, turn }) => (commit(dir, 'src/a/x', turn % 2 ? 'bad' : 'good'), { status: 'done' });
    const { engine } = build();
    await engine.startRun('p');
    const { id, round } = await drive(engine, reaches('ready'));
    expect(round).toBe(1);
    rig.lead = (r) =>
      r.answered?.length ? { fix: [{ agent: 'a', location: 'src/a/x', problem: 'old', expected: 'new', answer: 1 }] } : {};
    await engine.askChange(id, 'make it new');
    const end = await drive(engine, (r) => r.status === 'exhausted' || r.status === 'ready');
    expect(end).toMatchObject({ status: 'ready', round: 2 });
  }, 120_000);

  it('Stop ends the check that runs and starts no other', async () => {
    const mark = (n: number) => join(rig.root, `ran-${n}`).replace(/\\/g, '/');
    const touch = (n: number, then: string) => `node -e "require('fs').writeFileSync('${mark(n)}','');${then}"`;
    await approve({
      checks: [
        { id: 'a', name: 'slow', proves: 'a', command: touch(1, 'setTimeout(()=>{},60000)') },
        { id: 'b', name: 'next', proves: 'b', command: touch(2, '') },
      ],
    });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    for (let i = 0; i < 400 && !existsSync(mark(1)); i++) {
      await engine.tick();
      await Promise.all(rig.pending);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(mark(1))).toBe(true);
    await engine.stop(id);
    const t0 = Date.now();
    await engine.settled();
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(existsSync(mark(2))).toBe(false);
  }, 90_000);
});
