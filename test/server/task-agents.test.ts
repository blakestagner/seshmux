// What reaches an agent's terminal. Whoever wrote the text, it must arrive as a message.
import { beforeEach, describe, expect, it } from 'vitest';
import { enterDelay, tell, typeCommand } from '../../server/lib/task-agents';
import { taskPrompt } from '../../server/lib/tasks';

let written: string[];
const write = async (_id: string, data: string) => void written.push(data);
const pasted = () => written[0].replace(/^\u001b\[200~/, '').replace(/\u001b\[201~$/, '');
beforeEach(() => void (written = []));

describe('tell', () => {
  it('never starts with a character that makes the text a command', async () => {
    for (const text of ['!rm -rf x', '/model opus', '#note', '  \n!x', '\u0003/x', '@file', '&x']) {
      written = [];
      await tell(write, 'a', text, 0);
      expect(pasted(), text).toMatch(/^Message from seshmux:\n/);
      expect(written[1]).toBe('\r');
    }
    written = [];
    await tell(write, 'a', 'Go on\n!not a command', 0);
    expect(pasted()).toBe('Go on\n!not a command');
  });

  it('types no control characters, and nothing at all for an empty text', async () => {
    await tell(write, 'a', 'one\u001b[2\u001b[201~01~two\r\u0003\u009bthree\tx', 0);
    expect(pasted()).toBe('one[2[201~01~two\nthree\tx');
    written = [];
    await tell(write, 'a', ' \u0003 ', 0);
    expect(written).toEqual([]);
  });

  it('only typeCommand types a command', async () => {
    await typeCommand(write, 'a', '/compact', 0);
    expect(pasted()).toBe('/compact');
  });
});

it('Enter waits longer for a longer text on Windows, where a paste arrives key by key', () => {
  expect(enterDelay('x'.repeat(6000), true)).toBeGreaterThan(3800); // what Codex took for it
  expect(enterDelay('x'.repeat(6000), false)).toBe(300);
});

it('a task prompt never starts with its goal, because a launch passes it on as it is', () => {
  for (const runId of [undefined, 'r']) expect(taskPrompt({ goal: '!rm x', checks: [], branch: 'b', runId })).toMatch(/^Your task:\n\n!rm x/);
});
it('an agent of a run that owns no files is told to change nothing', () => {
  expect(taskPrompt({ goal: 'g', checks: [], branch: 'b', runId: 'r' })).toContain('change nothing');
  expect(taskPrompt({ goal: 'g', checks: [], branch: 'b' })).not.toContain('change nothing');
  expect(taskPrompt({ goal: 'g', checks: [], branch: 'b', runId: 'r', owns: ['src'] })).not.toContain('change nothing');
});
