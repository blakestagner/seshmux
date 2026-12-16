import { describe, it, expect } from 'vitest';
import { boardItems } from '../../lib/client/task-board';
import type { Task } from '../../lib/client/api';
import { rollup, type AgentCardData } from '../../lib/client/status-rollup';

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
  it('agents without a task stay as they were; a done task frees its agent', () => {
    expect(
      columns(
        [agent('a', 'idle'), agent('b', 'idle', true), agent('c', 'idle')],
        [task('new', { state: 'todo' }), task('old', { state: 'done', ptyId: 'c' })],
      ),
    ).toEqual({ new: 'todo', old: 'done', 'term-a': 'idle', 'term-b': 'review', 'term-c': 'idle' });
  });
});
