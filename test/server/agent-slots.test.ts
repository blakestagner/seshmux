import { describe, expect, it } from 'vitest';
import { agentLimit, pickNext } from '../../server/lib/agent-slots';

const w = (projectId: string, taskId: string, since: number) => ({ projectId, taskId, since });

describe('pickNext', () => {
  it('never goes over the limit, whatever is working already', () => {
    const waiting = [w('a', '1', 1), w('a', '2', 2), w('a', '3', 3)];
    expect(pickNext(waiting, [], 2)).toEqual(['1', '2']);
    expect(pickNext(waiting, [{ projectId: 'x' }], 2)).toEqual(['1']);
    expect(pickNext(waiting, [{ projectId: 'x' }, { projectId: 'x' }, { projectId: 'x' }], 2)).toEqual([]);
  });
  it('takes turns between projects, then the one that waited longest', () => {
    const waiting = [w('a', 'a1', 1), w('a', 'a2', 2), w('b', 'b2', 9), w('b', 'b1', 8)];
    expect(pickNext(waiting, [], 4)).toEqual(['a1', 'b1', 'a2', 'b2']);
    expect(pickNext(waiting, [{ projectId: 'a' }], 2)).toEqual(['b1']);
  });
});

it('agentLimit falls back to 8 for anything that is not a whole number from 1 to 30', () => {
  expect(agentLimit({ agentLimit: 3 })).toBe(3);
  for (const bad of [undefined, 0, 31, 2.5, '4', NaN]) expect(agentLimit({ agentLimit: bad })).toBe(8);
  expect(agentLimit(undefined)).toBe(8);
});
