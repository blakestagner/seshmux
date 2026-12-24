import { describe, it, expect } from 'vitest';
import { agentLabel, boardItems, boardSummary, botColors, kanbanOf, newestFirst, suggestProject } from '../../lib/client/task-board';
import type { Need } from '../../lib/client/needs-you';
import type { Run } from '../../lib/client/runs';
import type { Task } from '../../lib/client/api';
import { mergeLive, rollup, type AgentCardData } from '../../lib/client/status-rollup';

const agent = (ptyId: string, ni: 'working' | 'waiting' | 'idle', unviewed = false): AgentCardData =>
  rollup([{ id: 'term-' + ptyId, kind: 'term', label: 'x', projectId: 'p', ptyId, ni, unviewed }]).cards[0];
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, projectId: 'p', goal: id, checks: [], provider: 'claude', state: 'started', createdAt: 1, promptSent: true, ...over,
});
const columns = (agents: AgentCardData[], tasks: Task[]) =>
  Object.fromEntries(boardItems(agents, tasks).map((i) => [i.id, i.column]));

describe('boardItems', () => {
  it('a task and its agent are one card that follows the agent', () => {
    expect(columns([agent('a', 'working')], [task('t', { ptyId: 'a' })])).toEqual({ t: 'working' });
    expect(columns([agent('a', 'waiting')], [task('t', { ptyId: 'a' })])).toEqual({ t: 'waiting' });
  });
  it('a quiet or closed agent puts its task in review, never done', () => {
    expect(columns([agent('a', 'idle')], [task('t', { ptyId: 'a' })])).toEqual({ t: 'review' });
    expect(columns([], [task('t')])).toEqual({ t: 'review' });
  });
  it('an agent still missing the goal waits on you', () => {
    expect(columns([agent('a', 'idle')], [task('t', { ptyId: 'a', promptSent: false })])).toEqual({ t: 'waiting' });
  });
  it('the lead agent sits above the columns, on the board it leads', () => {
    expect(boardItems([agent('a', 'idle')], [], [{ projectId: 'q', ptyId: 'a' }])).toMatchObject([
      { projectId: 'q', column: 'lead' },
    ]);
  });
  it('agents without a task stay as they were; a done task frees its agent', () => {
    expect(
      columns(
        [agent('a', 'idle'), agent('b', 'idle', true), agent('c', 'idle')],
        [task('new', { state: 'todo' }), task('old', { state: 'done', ptyId: 'c' })],
      ),
    ).toEqual({ new: 'todo', old: 'done', 'term-a': 'idle', 'term-b': 'review', 'term-c': 'idle' });
  });
});

it('an agent whose work was merged leaves the board until it does something', () => {
  const merged = task('t', { state: 'done', merged: true, ptyId: 'a' });
  expect(columns([agent('a', 'idle', true)], [merged])).toEqual({ t: 'done' });
  expect(columns([agent('a', 'waiting')], [merged])).toEqual({ t: 'done', 'term-a': 'waiting' });
});

it('an agent without a tab gets a card that keeps its id when a tab opens, and joins its task', () => {
  const [closed] = mergeLive([], [{ ptyId: 'a', cwd: '/x', tmuxName: null, projectId: 'p' }], { a: 'working' });
  expect(columns([closed], [])).toEqual({ 'term-a': 'working' });
  expect(columns([agent('a', 'working')], [])).toEqual({ 'term-a': 'working' });
  expect(columns([closed], [task('t', { ptyId: 'a' })])).toEqual({ t: 'working' });
});

describe('botColors', () => {
  it('gives every agent its own colour until they run out, and keeps it as others join', () => {
    const ids = ['term-pty-1', 'term-pty-2', 'term-pty-9', 'a', 'b', 'c', 'd', 'e'];
    const all = botColors(ids, 8);
    expect(new Set(all.values()).size).toBe(8);
    expect([...botColors(ids.slice(0, 3), 8)]).toEqual([...all].slice(0, 3));
    expect(botColors([...ids, 'f'], 8).get('f')).toBeLessThan(8);
  });
});

it('a closed lead keeps a card, and its project, until another one leads', () => {
  const closed = [{ projectId: 'q', provider: 'claude' as const }];
  expect(boardItems([], [], [], closed)).toMatchObject([{ id: 'lead-q', projectId: 'q', column: 'lead', closedLead: closed[0] }]);
  expect(boardItems([agent('a', 'idle')], [], [{ projectId: 'q', ptyId: 'a' }], closed).map((i) => i.closedLead)).toEqual([undefined]);
  expect(boardItems([], [], [], [{ projectId: 'q', reopen: 'no' }, { projectId: 'p', reopen: 'unknown' }])).toEqual([]);
  expect(suggestProject('', boardItems([], [], [], closed), [{ id: 'first' }])).toBe('');
});

describe('suggestProject', () => {
  const choices = [{ id: 'first' }, { id: 'p' }, { id: 'q' }];
  const items = boardItems(
    [{ ...agent('a', 'idle'), projectId: 'p', lastActivityTs: 50 }],
    [task('t', { projectId: 'q', createdAt: 40 }), task('u', { projectId: 'hidden', createdAt: 99 })],
  );
  it('takes the project the board is filtered to', () => {
    expect(suggestProject('q', items, choices)).toBe('q');
  });
  it('without a filter, takes the one active last that can be chosen', () => {
    expect(suggestProject('', items, choices)).toBe('p');
    expect(suggestProject('', items, [{ id: 'first' }, { id: 'q' }])).toBe('q');
  });
  it('never falls back to another project', () => {
    expect(suggestProject('', [], choices)).toBe('');
    expect(suggestProject('q', items, [{ id: 'first' }, { id: 'p' }])).toBe('');
  });
});

it('titles an agent tab from what the server knows, so a reload changes nothing', () => {
  const label = (ptyId: string, branch: string | null = 'main') =>
    agentLabel('app', { ptyId, branch }, [task('t', { ptyId: 'a', branch: 'agent/parser' })], [{ projectId: 'p', ptyId: 'l' }]);
  expect(label('l')).toBe('app · lead');
  expect(label('a', null)).toBe('app · agent/parser'); // its session is not known yet
  expect(label('w', 'agent/other')).toBe('app · agent/other'); // started without a task
  expect(label('chat')).toBe('app');
});

describe('the columns of the Board layout', () => {
  const run = (phase: string, over: object = {}) =>
    ({ projectId: 'p', status: 'running', taskIds: { a: 't' }, agents: { a: { phase, attempts: 0, ...over } }, questions: [] }) as unknown as Run;
  const where = (agents: AgentCardData[], tasks: Task[], runs: Run[] = [], needs: Need[] = [], leads: { projectId: string; ptyId: string }[] = []) =>
    kanbanOf(boardItems(agents, tasks, leads)[0], needs, runs);

  it('maps a task and its agent', () => {
    expect(where([], [task('t', { state: 'todo' })]).column).toBe('queued');
    expect(where([agent('a', 'idle')], []).column).toBe('queued');
    expect(where([agent('a', 'working')], [task('t', { ptyId: 'a' })]).column).toBe('working');
    expect(where([agent('a', 'idle')], [task('t', { ptyId: 'a' })]).column).toBe('review');
    expect(where([], [task('t', { state: 'done' })]).column).toBe('merged');
    expect(where([], [task('t')], [run('merged')]).column).toBe('merged');
    expect(where([], [task('t')], [run('merging')]).column).toBe('checks');
    expect(where([], [task('t')], [run('blocked')]).column).toBe('checks');
    expect(where([agent('a', 'idle')], [task('t', { ptyId: 'a' })], [run('review')]).column).toBe('review');
  });
  it('puts what waits for the user in Needs you, with a count', () => {
    expect(where([agent('a', 'waiting')], [task('t', { ptyId: 'a' })]).column).toBe('needs');
    expect(where([], [task('t')], [run('blocked', { stuck: 'needs a file' })]).column).toBe('needs');
    const asking = { ...run('working'), status: 'user', questions: [{ id: 'q', agent: 'a' }, { id: 'r', agent: 'a' }] } as unknown as Run;
    expect(where([], [task('t')], [asking])).toEqual({ column: 'needs', questions: 2 });
    const suggestion: Need = { id: 't', projectId: 'p', kind: 'start', taskId: 't', text: 'x' };
    expect(where([], [task('t', { state: 'todo' })], [], [suggestion]).column).toBe('queued');
  });
  it('keeps a working lead in Working, an idle one out of it, and a waiting one in Needs you', () => {
    const leads = [{ projectId: 'p', ptyId: 'a' }];
    expect(where([agent('a', 'working')], [], [], [], leads).column).toBe('working');
    expect(where([agent('a', 'idle')], [], [], [], leads).column).toBe('queued');
    expect(where([agent('a', 'waiting')], [], [], [], leads).column).toBe('needs');
  });
  it('says merged only of what was merged', () => {
    expect(where([], [task('t', { state: 'done' })]).merged).toBeUndefined();
    expect(where([], [task('t', { state: 'done', merged: true })]).merged).toBe(true);
    expect(where([], [task('t')], [run('merged')]).merged).toBe(true);
  });
  it('sorts finished work', () => {
    const items = boardItems([], [task('old', { state: 'done' }), task('new', { state: 'done', createdAt: 9 })]);
    expect(newestFirst(items).map((i) => i.id)).toEqual(['new', 'old']);
  });
  it('sums a project up, with the count of its Needs you rows', () => {
    const items = boardItems(
      [agent('a', 'idle'), agent('b', 'working')],
      [task('m', { state: 'done', merged: true }), task('d', { state: 'done' }), task('w', { ptyId: 'b' })],
    );
    const placed = items.map((item) => ({ item, ...kanbanOf(item, [], []) }));
    expect(boardSummary(placed, 3)).toBe('3 tasks, 1 agent: 1 merged, 1 done, 1 working, 3 need you');
    expect(boardSummary(placed.slice(0, 1), 1)).toBe('1 task: 1 merged, 0 working, 1 needs you');
  });
});
