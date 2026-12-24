import { describe, it, expect } from 'vitest';
import { buildSteps, cleanSpec, missingModel, removeAgent, rolesInUse, type PlanAgent, type RunSpec } from '../../lib/client/run-plan';

const agent = (key: string, over: Partial<PlanAgent> = {}): PlanAgent => ({
  key, role: 'builder', name: key.toUpperCase(), goal: 'g', checks: [], owns: [key], after: [], ...over,
});
const haiku = { provider: 'claude' as const, model: 'haiku' };
const spec = (agents: PlanAgent[], over: Partial<RunSpec> = {}): RunSpec => ({
  why: 'w', models: { builder: haiku, reviewer: haiku }, checks: [], agents, reviewers: [], atOnce: 3, repairRounds: 2, ...over,
});
const steps = (s: RunSpec) => buildSteps(s).map((x) => [x.title, x.agents.map((a) => a.key)]);

describe('buildSteps', () => {
  it('puts harness and foundation first, then builders by what they wait for', () => {
    const s = spec([
      agent('c', { after: ['a', 'f'] }), agent('a'), agent('b'), agent('d', { after: ['c'] }),
      agent('f', { role: 'foundation' }), agent('h', { role: 'harness' }),
    ]);
    expect(steps(s)).toEqual([
      ['Harness, alone', ['h']],
      ['Foundation, alone', ['f']],
      ['Builders, side by side (up to 3 at once)', ['a', 'b']],
      ['Then', ['c']],
      ['Then', ['d']],
    ]);
  });
  it('lists every agent once even when the waits go in a circle', () => {
    const s = spec([agent('a', { after: ['b'] }), agent('b', { after: ['a'] }), agent('c')]);
    expect(buildSteps(s).flatMap((x) => x.agents.map((a) => a.key)).sort()).toEqual(['a', 'b', 'c']);
    expect(steps(spec([agent('a')]))).toEqual([['One builder', ['a']]]);
  });
});

it('removing an agent removes the waits for it and a model nobody uses any more', () => {
  const s = spec([agent('f', { role: 'foundation' }), agent('a', { after: ['f'] })], {
    models: { foundation: haiku, builder: haiku, reviewer: haiku },
  });
  const out = removeAgent(s, 'f');
  expect(out.agents).toEqual([agent('a')]);
  expect(out.models).toEqual({ builder: haiku, reviewer: haiku });
  expect(rolesInUse(out)).toEqual(['builder', 'reviewer']);
  expect(s.agents).toHaveLength(2);
});

it('sends lists without empty lines, and leaves out empty commands', () => {
  const out = cleanSpec(
    spec([agent('a', { owns: [' src/a ', ''], checks: ['', 'works '] })], {
      setup: ' ',
      checks: [{ id: 'x', name: 'n', proves: 'p', command: '', expect: 'pass' }, { id: 'y', name: 'n', proves: 'p', command: ' npm test ', expect: 'fail' }],
    }),
  );
  expect(out.agents[0]).toMatchObject({ owns: ['src/a'], checks: ['works'] });
  expect(out).not.toHaveProperty('setup');
  expect(out.checks).toEqual([{ id: 'x', name: 'n', proves: 'p' }, { id: 'y', name: 'n', proves: 'p', command: 'npm test', expect: 'fail' }]);
});

it('names a role in use that has no model', () => {
  expect(missingModel(spec([agent('a')]))).toBeNull();
  expect(missingModel(spec([agent('h', { role: 'harness' }), agent('a')]))).toBe('harness');
  expect(missingModel(spec([agent('a')], { models: { builder: { provider: 'claude', model: '' }, reviewer: haiku } }))).toBe('builder');
});
