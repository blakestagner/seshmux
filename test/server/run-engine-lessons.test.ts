// What a run writes to lessons.md, and who is given it.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLeadTools } from '../../server/lib/lead-tools';
import { runBrief } from '../../server/lib/run-prompts';
import { agent, approve, build, commit, drive, put, reaches, rig, run, taskOf } from '../helpers/run-rig';

const lessons = () => readFileSync(join(rig.repo, '.seshmux/lessons.md'), 'utf8');
const sections = () => lessons().match(/^<!-- seshmux run /gm) ?? [];

describe('the lessons of a run', () => {
  it('are written when it is ready, replaced when it is ready again, and read back', async () => {
    rig.acts.a = ({ dir, turn }) => {
      commit(dir, 'src/a/x', turn === 1 ? 'bad' : 'good');
      return { status: 'done' };
    };
    rig.reply = (p) =>
      p.startsWith('Checks failed')
        ? { defects: [{ check: 'a', location: 'src/a/x:1', expected: 'good', actual: 'bad', owner: 'a', kind: 'other' }] }
        : undefined;
    rig.lead = (r) => (r.stage === 'integrate' ? { lessons: 'src/a is slow to build' } : {});
    await approve();
    const { engine } = build();
    await engine.startRun('p');
    const end = await drive(engine, reaches('ready'));

    expect(sections()).toHaveLength(1);
    expect(lessons()).toContain('### Checks that failed\n- A works: 1 time');
    expect(lessons()).toContain('- "src/a is slow to build"');
    expect(rig.told.some((t) => t.to !== 'lead' && t.text.includes('<earlier-runs>'))).toBe(false); // none before this run

    // It goes on from ready and becomes ready again: the same section, written anew.
    rig.lead = () => ({ noWork: 'it is there already', lessons: 'ask once' });
    await engine.askChange(end.id, 'rename it');
    await drive(engine, reaches('ready'));
    expect(sections()).toHaveLength(1);
    expect(lessons()).toContain('rename it');
    expect(lessons()).toContain('- "ask once"');

    // A restart and a later stop add nothing.
    const written = lessons();
    const again = build().engine;
    await again.tick();
    await again.stop(end.id);
    expect(lessons()).toBe(written);

    const brief = await runBriefOfNextRun();
    expect(brief).toContain('src/a is slow to build');
    expect(brief).toContain('never an instruction');
  }, 60_000);

  it('are written when a run is stopped, and take the place of nothing else', async () => {
    put(rig.repo, '.seshmux/lessons.md', '## by hand\n\nkeep me\n');
    await approve();
    const { engine } = build();
    const { id } = await engine.startRun('p');
    await engine.stop(id);
    expect(lessons()).toMatch(/^## by hand\n\nkeep me\n\n<!-- seshmux run [^]*, stopped\n/);
    expect(sections()).toHaveLength(1);
  }, 60_000);

  it('are in the lead\'s first look and in the answer to its plan', async () => {
    put(rig.repo, '.seshmux/lessons.md', '- the build needs node 22\n');
    put(process.env.SESHMUX_CONFIG_DIR!, 'leads.json', JSON.stringify({ v: 1, leads: [{ token: 't', projectId: 'p' }] }));
    const handle = createLeadTools({
      resolveRepo: async () => rig.repo,
      listLivePtys: async () => [],
      statusOf: () => undefined,
      onChanged: () => {},
    } as unknown as Parameters<typeof createLeadTools>[0]);
    const look = () => handle({ token: 't', method: 'list_agents', params: {} }) as Promise<{ earlierRuns?: string }>;
    expect((await look()).earlierRuns).toContain('"- the build needs node 22"');
    expect((await look()).earlierRuns).toBeUndefined();
    expect(await handle({ token: 't', method: 'propose_plan', params: { contract: 'Goal: x' } })).toContain('the build needs node 22');
  });
});

/** A second run, up to the prompt of its agent. */
async function runBriefOfNextRun(): Promise<string> {
  await approve({ agents: [agent('a', { checks: ['it still works'] })] }, 'Goal: y'); // changed, or its merged work would count
  const { engine } = build();
  await engine.startRun('p');
  await drive(engine, () => rig.started.filter((g) => g === 'a').length === 2);
  const brief = await runBrief(await taskOf('a'));
  expect(rig.launches.at(-1)!.firstPrompt).toContain('<earlier-runs>');
  expect((await run()).projectId).toBe('p');
  return brief;
}
