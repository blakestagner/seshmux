import { describe, it, expect } from 'vitest';
import { chipStatus, stageChips, toLayout } from '../../lib/client/board-stages';
import { stageColumns, type Run } from '../../lib/client/runs';
import type { PlanAgent } from '../../lib/client/run-plan';
import type { BoardItem } from '../../lib/client/task-board';

const agent = (key: string, role: PlanAgent['role'] = 'builder'): PlanAgent => ({
  key, role, name: key, goal: 'g', checks: [], owns: [key], after: [],
});
const haiku = { provider: 'claude' as const, model: 'haiku' };
const run: Run = {
  id: 'r', projectId: 'p', branch: 'f', stage: 'build', status: 'running', round: 0, reviewRounds: 0,
  spec: { why: '', models: { builder: haiku, reviewer: haiku }, checks: [], reviewers: ['security'], atOnce: 2, repairRounds: 2, agents: [agent('h', 'harness'), agent('a'), agent('b')] },
  taskIds: { h: 'th', a: 'ta', b: 'tb' },
  agents: { h: { phase: 'merged', attempts: 0 }, a: { phase: 'merged', attempts: 0 }, b: { phase: 'working', attempts: 0 } },
  commands: [], results: [], accepted: [], defects: [], questions: [], startedAt: 1,
};
const item = (id: string, column: BoardItem['column'] = 'done', lead = false): BoardItem =>
  lead ? { id, column: 'lead' } : { id, column, task: { id, goal: id } as BoardItem['task'] };

describe('stageChips', () => {
  it('puts agents by role, merged builders in Integrate, and leaves other tasks out', () => {
    const chips = stageChips([item('l', 'lead', true), item('th'), item('ta'), item('tb', 'working'), item('other', 'todo')], run);
    expect(chips.map((c) => c.stage)).toEqual(['plan', 'harness', 'integrate', 'build', undefined]);
  });
  it('puts nothing in a column without a run', () => {
    expect(stageChips([item('l', 'lead', true), item('ta')], undefined).map((c) => c.stage)).toEqual([undefined, undefined]);
  });
});

describe('chipStatus', () => {
  it('says what the dot shows', () => {
    expect(chipStatus({ item: item('t', 'working') }, false)).toBe('working');
    expect(chipStatus({ item: item('t', 'working') }, true)).toBe('needs');
    expect(chipStatus({ item: item('t', 'working'), state: { phase: 'review', attempts: 0 } }, false)).toBe('checking');
    expect(chipStatus({ item: item('t', 'review') }, false)).toBe('checking');
    expect(chipStatus({ item: item('t') }, false)).toBe('quiet');
  });
});

describe('layout and columns', () => {
  it('defaults to the board', () => {
    expect([toLayout(null), toLayout('x'), toLayout('stages')]).toEqual(['board', 'board', 'stages']);
  });
  it('has Plan, the stages of the plan, and Ready', () => {
    expect(stageColumns(run).map((c) => c.label)).toEqual(['Plan', 'Harness', 'Build', 'Integrate', 'Review', 'Ready']);
  });
});
