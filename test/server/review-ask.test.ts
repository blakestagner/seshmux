// The reviewer's launch: a chosen model is used as chosen, never swapped for another agent.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../server/lib/tasks';

const getProviders = vi.hoisted(() => vi.fn());
vi.mock('../../server/lib/providers/types', () => ({ getProviders }));

import { defaultAsk } from '../../server/lib/review';

// Stands in for an agent: prints the options it was launched with.
const agent = (id: string, bin = process.execPath) => ({
  id,
  commands: {
    headlessPlan: (_cwd: string, prompt: string) => [bin, '-e', 'console.log(process.argv.slice(1).join(" "))', '--', prompt],
    withModel: (argv: string[], model: string) => [...argv, `model=${model}`],
    withoutSubagents: (argv: string[]) => [...argv, 'alone'],
  },
});
const task = { dir: process.cwd(), provider: 'claude' } as Task;

describe('defaultAsk', () => {
  beforeEach(() => getProviders.mockResolvedValue([agent('claude'), agent('codex')]));

  it('without a model: prefers the other agent, on its own defaults', async () => {
    const r = await defaultAsk(task, 'look');
    expect(r.provider).toBe('codex');
    expect(r.text.trim()).toBe('look');
  });

  it('with a model: that agent, that model, no subagents', async () => {
    const r = await defaultAsk(task, 'look', { provider: 'claude', model: 'haiku' });
    expect(r.provider).toBe('claude');
    expect(r.text.trim().split(' ').sort()).toEqual(['alone', 'look', 'model=haiku']);
  });

  it('with a model whose agent is missing: refuses instead of using another', async () => {
    getProviders.mockResolvedValue([agent('claude'), agent('codex', 'seshmux-no-such-bin')]);
    await expect(defaultAsk(task, 'look', { provider: 'codex', model: 'gpt-a' })).rejects.toThrow(/No agent/);
  });
});
