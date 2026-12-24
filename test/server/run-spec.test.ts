import { describe, it, expect } from 'vitest';
import { parseSpec, specProblem, type PlanAgent, type RunSpec } from '../../server/lib/run-spec';

const model = { provider: 'claude' as const, model: 'haiku' };
const agent = (key: string, owns: string[], over: Partial<PlanAgent> = {}): PlanAgent => ({
  key, role: 'builder', name: `Agent ${key}`, goal: 'build it', checks: ['it works'], owns, after: [], ...over,
});
const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
  why: 'two separate parts',
  models: { harness: model, foundation: model, builder: model, reviewer: model },
  checks: [{ id: 'unit', name: 'Unit tests', proves: 'it works', command: 'npm test', expect: 'pass' }],
  agents: [agent('a', ['src/a']), agent('b', ['src/b'])],
  reviewers: ['security'],
  atOnce: 2,
  repairRounds: 2,
  ...over,
});
const problem = (over: Partial<RunSpec>) => specProblem(spec(over), 'feat/x');

describe('specProblem', () => {
  it('accepts a sound plan', () => {
    expect(problem({})).toBeNull();
    expect(
      problem({
        agents: [
          agent('h', ['checks'], { role: 'harness' }),
          agent('f', ['lib'], { role: 'foundation', after: ['h'] }),
          agent('a', ['src/a'], { after: ['f'] }),
        ],
      }),
    ).toBeNull();
  });

  it('refuses a shared path unless one waits for the other, also through a third', () => {
    const overlap = (after: string[]) =>
      problem({ agents: [agent('a', ['src']), agent('b', ['src/b'], { after }), agent('c', ['docs'], { after: ['a'] })] });
    expect(overlap([])).toMatch(/Agent a and Agent b .*src\/b/);
    expect(overlap(['a'])).toBeNull();
    expect(overlap(['c'])).toBeNull();
    expect(problem({ agents: [agent('a', ['Src']), agent('b', ['src/b'])] })).toMatch(/Agent a and Agent b/);
  });

  it.each<[string, Partial<RunSpec>, RegExp]>([
    ['an unknown wait', { agents: [agent('a', ['a'], { after: ['zz'] })] }, /Agent a.*zz/],
    ['a cycle', { agents: [agent('a', ['a'], { after: ['b'] }), agent('b', ['b'], { after: ['a'] })] }, /Agent a.*itself/],
    ['a builder without paths', { agents: [agent('a', [])] }, /Agent a needs/],
    ['a harness without paths', { agents: [agent('h', [], { role: 'harness' }), agent('a', ['a'])] }, /Agent h needs/],
    ['two harnesses', { agents: [agent('h', ['h'], { role: 'harness' }), agent('i', ['i'], { role: 'harness' }), agent('a', ['a'])] }, /Agent h and Agent i/],
    ['two foundations', { agents: [agent('f', ['f'], { role: 'foundation' }), agent('g', ['g'], { role: 'foundation' }), agent('a', ['a'])] }, /Agent f and Agent g/],
    ['a builder in harness files', { agents: [agent('h', ['checks'], { role: 'harness' }), agent('a', ['checks/x'], { after: ['h'] })] }, /Agent a may not own checks\/x/],
    ['a builder in foundation files', { agents: [agent('a', ['lib'], { after: ['f'] }), agent('f', ['lib/ui'], { role: 'foundation' })] }, /Agent a may not own lib\/ui/],
    ['a harness that waits for a builder', { agents: [agent('h', ['h'], { role: 'harness', after: ['a'] }), agent('a', ['a'])] }, /Agent h/],
    ['a role without a model', { models: { builder: model, reviewer: model }, agents: [agent('h', ['h'], { role: 'harness' }), agent('a', ['a'])] }, /Agent h has no model/],
    ['a repeated key', { agents: [agent('a', ['a']), agent('a', ['b'])] }, /key a/],
    ['no builder', { agents: [] }, /no builder/],
    ['no checks', { checks: [] }, /at least one check/],
    ['a repeated check id', { checks: [...spec().checks, ...spec().checks] }, /id unit/],
    ['atOnce 0', { atOnce: 0 }, /1 to 10/],
    ['atOnce 11', { atOnce: 11 }, /1 to 10/],
    ['atOnce 1.5', { atOnce: 1.5 }, /1 to 10/],
    ['repairRounds -1', { repairRounds: -1 }, /0 to 5/],
    ['repairRounds 6', { repairRounds: 6 }, /0 to 5/],
  ])('refuses %s', (_name, over, message) => {
    expect(problem(over)).toMatch(message);
  });

  it('refuses a plan without a shared branch', () => {
    expect(specProblem(spec(), undefined)).toMatch(/shared branch/);
  });
});

describe('parseSpec', () => {
  it('keeps a valid spec as it is and drops unknown fields', () => {
    expect(parseSpec({ ...spec(), setup: ' npm ci ', extra: 1 })).toEqual({ ...spec(), setup: 'npm ci' });
    expect(parseSpec({ ...spec(), repairRounds: undefined }).repairRounds).toBe(2);
  });

  it('gives the same text whatever the order of the input, for hashing', () => {
    const reversed = Object.fromEntries(Object.entries(spec()).reverse());
    expect(JSON.stringify(parseSpec(reversed))).toBe(JSON.stringify(parseSpec(spec())));
  });

  it('normalizes owned paths and refuses ones outside the project', () => {
    const owns = (p: string) => parseSpec(spec({ agents: [agent('a', [p])] })).agents[0].owns;
    expect(owns('.\\src\\a/')).toEqual(['src/a']);
    expect(owns('src//a/./b')).toEqual(['src/a/b']);
    for (const bad of ['/etc', 'C:\\x', '../x', 'a/../../x', 'src/*', '.', './', '', '.git/hooks']) {
      expect(() => owns(bad), bad).toThrow(/Agent a/);
    }
  });

  it('refuses commands that would not show exactly as they run', () => {
    const command = (c: string) => () => parseSpec(spec({ checks: [{ ...spec().checks[0], command: c }] }));
    expect(command('npm test && echo ok')).not.toThrow();
    for (const bad of ['', 'a\nb', 'a\rb', 'a\u001b[2Kb', 'a\u202eb', 'a\u200bb', 'a\u2028b', 'a\u3164b', 'a\ufe0fb', 'a\u2800b', 'a\u00a0b', 'x'.repeat(1001)]) {
      expect(command(bad), JSON.stringify(bad.slice(0, 9))).toThrow(/command of check unit/);
    }
    expect(() => parseSpec(spec({ setup: 'a\nb' }))).toThrow(/setup/);
  });

  it('refuses a missing or flag-like model, a wrong role and wrong shapes', () => {
    const bad: unknown[] = [
      null,
      [],
      { ...spec(), models: { builder: model } },
      { ...spec(), models: { ...spec().models, builder: { provider: 'claude', model: '--x' } } },
      { ...spec(), agents: [{ ...agent('a', ['a']), role: 'boss' }] },
      { ...spec(), agents: 'a' },
      { ...spec(), reviewers: ['style'] },
      { ...spec(), atOnce: '2' },
      { ...spec(), why: '' },
    ];
    for (const b of bad) expect(() => parseSpec(b)).toThrow();
  });
});

it('refuses an agent key that is a property of every object', () => {
  for (const key of ['__proto__', 'constructor', 'toString']) {
    expect(() => parseSpec(spec({ agents: [agent(key, ['src'])] }))).toThrow(/agent key/);
  }
});
