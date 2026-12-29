// The files the hook reads while an agent works: written with the run, so a grant counts at once.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeScopeFor } from '../../server/lib/file-scope';
import { runBrief } from '../../server/lib/run-prompts';
import { agent, approve, build, commit, drive, rig, spec, taskOf } from '../helpers/run-rig';

const scopeOfTask = (id: string) => join(rig.root, 'cfg', 'scopes', `${id}.json`);
const read = async (key: string) => JSON.parse(readFileSync(scopeOfTask((await taskOf(key)).id), 'utf8'));

describe('the file scope of a run agent', () => {
  it('has its files and the frozen ones, gets a grant at once, and goes when the run is stopped', async () => {
    rig.acts.f = ({ dir }) => (commit(dir, 'lib/shared', 'v1'), { status: 'done' });
    rig.acts.a = () => ({ status: 'blocked', questions: ['May I change lib/shared?'] });
    await approve({ agents: [agent('f', { role: 'foundation', owns: ['lib'] }), agent('a')], checks: spec().checks });
    const { engine } = build();
    const { id } = await engine.startRun('p');
    const { questions } = await drive(engine, (r) => r.status === 'user' && r.questions.length > 0);

    const task = await taskOf('a');
    expect(await read('a')).toEqual({ dir: task.dir, owns: ['src/a'], frozen: ['lib'], granted: [] });
    expect((await read('f')).frozen).toEqual([]);
    expect(await runBrief(task)).toContain('your editing tools refuse changes to files that are not yours');
    expect(await runBrief({ ...task, provider: 'codex' })).not.toContain('editing tools refuse');

    await engine.answer(id, questions[0].id, questions[0].options[0]);
    expect((await read('a')).granted).toEqual(['lib/shared']);

    // One the lead adds is launched before the run has it.
    const added = { ...task, id: 'added', owns: ['src/new'] };
    const file = await writeScopeFor(added);
    expect(JSON.parse(readFileSync(file!, 'utf8'))).toMatchObject({ owns: ['src/new'], frozen: ['lib'] });

    await engine.stop(id);
    expect(existsSync(scopeOfTask(task.id))).toBe(false);
  }, 60_000);
});
