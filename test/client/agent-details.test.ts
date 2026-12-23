import { describe, expect, it } from 'vitest';
import {
  boardTotals,
  filesLabel,
  summaryParts,
  formatCount,
  formatSpan,
  openQuestions,
  reviewTimeline,
  toolCallsLabel,
  toolsLine,
  wayTimeline,
} from '../../lib/client/agent-details';
import type { AgentDetails } from '../../lib/client/api';
import type { Need } from '../../lib/client/needs-you';
import type { Run } from '../../lib/client/runs';

describe('agent details helpers', () => {
  it('formats a span', () => {
    expect(formatSpan(0, 30_000)).toBe('30s');
    expect(formatSpan(0, 4 * 60_000)).toBe('4m');
    expect(formatSpan(0, 65 * 60_000)).toBe('1h 05m');
    expect(formatSpan(0, 51 * 3600_000)).toBe('2d 3h');
    expect(formatSpan(null, 5)).toBeNull();
    expect(formatSpan(10, 5)).toBeNull();
  });
  it('formats counts', () => {
    expect(formatCount(950)).toBe('950');
    expect(formatCount(12_400)).toBe('12.4k');
    expect(formatCount(2_000_000)).toBe('2M');
  });
  it('joins tools', () => {
    expect(toolsLine([{ name: 'Bash', count: 12 }, { name: 'Read', count: 9 }])).toBe('Bash 12 · Read 9');
  });
  it('labels reviews oldest first', () => {
    const t = reviewTimeline([
      { attempt: 2, verdict: 'pass', problems: [] },
      { attempt: 1, verdict: 'defects', problems: ['no tests'] },
    ]);
    expect(t).toEqual([
      { label: 'Review 1: sent back', problems: ['no tests'] },
      { label: 'Review 2: passed', problems: [] },
    ]);
  });
  it('keeps a short summary whole and splits a long run-on', () => {
    expect(summaryParts('Added a check; it passes.')).toEqual(['Added a check; it passes.']);
    const long = `Added scripts/check.mjs; ${'x'.repeat(240)}. Then wired it up.`;
    expect(summaryParts(long)).toEqual(['Added scripts/check.mjs', `${'x'.repeat(240)}.`, 'Then wired it up.']);
    expect(filesLabel(1)).toBe('1 file');
    expect(filesLabel(3)).toBe('3 files');
  });
  it('pluralizes tool calls', () => {
    expect(toolCallsLabel(1)).toBe('1 tool call');
    expect(toolCallsLabel(42)).toBe('42 tool calls');
  });
});

describe('the way of an agent so far', () => {
  const details: AgentDetails = {
    stats: { toolCalls: 1, turns: 1, tokens: null, byTool: [], startedAt: 20, lastAt: 30, recent: [] },
    reviews: [
      { attempt: 2, at: 50, verdict: 'pass', problems: [] },
      { attempt: 1, verdict: 'defects', problems: ['no tests'] },
    ],
    sentBack: 1,
    run: { role: 'builder', phase: 'merged', attempts: 1 },
  };

  it('goes from created to merged, oldest first', () => {
    const way = wayTimeline({ createdAt: 10, state: 'done', merged: true, base: 'feature/x' }, details);
    expect(way.map((s) => [s.label, s.at, s.tone])).toEqual([
      ['Created', 10, 'plain'],
      ['Started', 20, 'plain'],
      ['Review 1: sent back', undefined, 'back'],
      ['Review 2: passed', 50, 'passed'],
      ['Merged into feature/x', undefined, 'passed'],
    ]);
    expect(way[2].problems).toEqual(['no tests']);
  });

  it('ends with its phase in the run while it is not merged', () => {
    const way = wayTimeline({ createdAt: 10, state: 'started' }, { ...details, stats: null, reviews: [], run: { role: 'builder', phase: 'working', attempts: 0 } });
    expect(way.map((s) => s.label)).toEqual(['Created', 'Started', 'Now: working']);
  });

  it('is only "Created" for a task that has not started', () => {
    expect(wayTimeline({ createdAt: 10, state: 'todo' }, null).map((s) => s.label)).toEqual(['Created']);
  });
});

describe('open questions of an agent', () => {
  it('has its own needs and its run questions, not those of others or a suggestion', () => {
    const need = (kind: Need['kind'], taskId: string, text: string): Need => ({ id: text, projectId: 'p', kind, taskId, text });
    const run = {
      status: 'user',
      taskIds: { a: 't1', b: 't2' },
      questions: [
        { id: 'q1', text: 'Which currency?', agent: 'a' },
        { id: 'q2', text: 'Other agent', agent: 'b' },
        { id: 'q3', text: 'No agent' },
      ],
    } as unknown as Run;
    const needs = [need('waiting', 't1', 'waiting in its terminal'), need('start', 't1', 'suggested'), need('blocked', 't2', 'other')];
    expect(openQuestions('t1', needs, [run])).toEqual(['waiting in its terminal', 'Which currency?']);
    expect(openQuestions('t1', [], [{ ...run, status: 'running' }])).toEqual([]);
  });
});

describe('board totals', () => {
  it('adds the numbers of the tasks shown, each once', () => {
    const numbers = { a: { toolCalls: 3, sentBack: 1 }, b: { toolCalls: 4, sentBack: 0 }, c: { toolCalls: 100, sentBack: 9 } };
    expect(boardTotals(['a', 'a', 'b', 'none'], numbers)).toEqual({ toolCalls: 7, sentBack: 1 });
    const uncounted = { toolCalls: 5, sentBack: 2, uncounted: true as const };
    expect(boardTotals(['a', 'x'], { ...numbers, x: uncounted })).toEqual({ toolCalls: 3, sentBack: 3 });
  });
});
