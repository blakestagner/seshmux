import { describe, expect, it } from 'vitest';
import { formatCount, formatSpan, reviewTimeline, toolCallsLabel, toolsLine } from '../../lib/client/agent-details';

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
  it('pluralizes tool calls', () => {
    expect(toolCallsLabel(1)).toBe('1 tool call');
    expect(toolCallsLabel(42)).toBe('42 tool calls');
  });
});
