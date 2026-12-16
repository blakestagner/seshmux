// The review loop. Hermetic: temp config dir, fake git, reviewer and terminal.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createReviewer, parseReview, type ReviewDeps } from '../../server/lib/review';
import { _resetTasksForTest, addTask, listTasks, updateTask } from '../../server/lib/tasks';

const reply = (result: string, defects: string[] = []) =>
  `I looked at {"a": 1}.\n\`\`\`json\n${JSON.stringify({ checks: [{ n: 1, result, evidence: 'a.ts:3 {x}' }], defects })}\n\`\`\``;

describe('parseReview', () => {
  const task = { checks: [{ text: 'tests pass', done: false }, { text: 'docs', done: false }] };
  it('reads the closing JSON; a check the reviewer skipped is unverified', () => {
    expect(parseReview(reply('met'), task)).toEqual({
      verdict: 'pass',
      checks: [
        { text: 'tests pass', result: 'met', evidence: 'a.ts:3 {x}' },
        { text: 'docs', result: 'unverified', evidence: '' },
      ],
      defects: [],
    });
  });
  it('a failed check or a defect is never a pass, and neither is an unreadable reply', () => {
    expect(parseReview(reply('not met'), task).verdict).toBe('defects');
    expect(parseReview(reply('met', ['a.ts:1 - crashes']), task).verdict).toBe('defects');
    expect(() => parseReview('Looks good to me!', task)).toThrow(/readable/);
    expect(() => parseReview('{"checks": []}', task)).toThrow(/readable/);
  });
});

describe('createReviewer', () => {
  let commit: number;
  let dirty: boolean;
  let status: 'working' | 'idle' | 'waiting';
  let live: { ptyId: string; cwd: string }[];
  let written: string[];
  let onFix: () => void;
  beforeEach(async () => {
    _resetTasksForTest();
    for (const t of await listTasks()) await updateTask(t.id, { state: 'done' });
    commit = 1;
    dirty = false;
    status = 'idle';
    live = [{ ptyId: 'a', cwd: '/wt' }];
    written = [];
    onFix = () => void commit++;
  });

  async function run(replies: string[], owns?: string[]) {
    const asked: string[] = [];
    const { id } = await addTask({ projectId: 'p', goal: 'g', checks: [{ text: 'ok', done: false }], provider: 'claude', owns });
    const task = (await updateTask(id, { state: 'started', dir: '/wt', branch: 'b', promptSent: true }))!;
    const reviewer = createReviewer({
      listLivePtys: async () => live,
      statusOf: () => status,
      onChanged: () => {},
      write: async (_p, data) => {
        written.push(data);
        if (data === '\r') onFix();
      },
      head: async () => ({ commit: `c${commit}`, dirty }),
      base: async () => 'c0',
      changed: async () => ['src/a.ts', 'src-other/b.ts'],
      ask: async (_t, prompt) => {
        asked.push(prompt);
        return { provider: 'codex', text: replies[asked.length - 1] };
      },
      pollMs: 1,
    } satisfies ReviewDeps);
    await reviewer.start(task);
    await vi.waitFor(() => expect(reviewer.phaseOf(id)).toBeUndefined(), { timeout: 5000 });
    return { asked, saved: (await listTasks()).find((t) => t.id === id)! };
  }

  it('sends defects back and reviews the new commit', async () => {
    const { asked, saved } = await run([reply('not met', ['a.ts:1 - crashes']), reply('met')]);
    expect(written[0]).toContain('a.ts:1 - crashes');
    expect(asked[1]).toContain('c2');
    expect(saved.review).toMatchObject({ commit: 'c2', attempt: 2, verdict: 'pass' });
    expect(saved.state).toBe('started'); // never marked done
    expect(saved.reviewNote).toBeUndefined();
  });
  it('a change outside the files it owns is a defect, whatever the reviewer says', async () => {
    const { saved } = await run(Array(3).fill(reply('met')), ['src']);
    expect(saved.review).toMatchObject({
      verdict: 'defects',
      defects: ['src-other/b.ts - changed, but this task may not change it'],
    });
    expect(written[0]).toContain('src-other/b.ts');
    expect((await run([reply('met')], ['src', 'src-other/b.ts'])).saved.review!.verdict).toBe('pass');
  });
  it('stops after 3 reviews', async () => {
    const { asked, saved } = await run(Array(9).fill(reply('not met')));
    expect(asked).toHaveLength(3);
    expect(saved.review!.verdict).toBe('defects');
    expect(saved.reviewNote).toMatch(/3 reviews/);
  });
  it('stops when the agent answers without a commit', async () => {
    onFix = () => {};
    const { asked, saved } = await run([reply('not met')]);
    expect(asked).toHaveLength(1);
    expect(saved.reviewNote).toMatch(/without a new commit/);
  });
  it('never types at an agent that is asking the user something', async () => {
    live = [];
    const first = await run([reply('not met')]);
    expect(first.saved.reviewNote).toMatch(/not sent back/);
    expect(written).toEqual([]);
    live = [{ ptyId: 'a', cwd: '/wt' }];
    status = 'waiting';
    await expect(run([])).rejects.toThrow(/busy/);
  });
  it('refuses work that is not committed', async () => {
    dirty = true;
    await expect(run([])).rejects.toThrow(/uncommitted/);
    dirty = false;
    commit = 0;
    await expect(run([])).rejects.toThrow(/no commits/);
  });
});
