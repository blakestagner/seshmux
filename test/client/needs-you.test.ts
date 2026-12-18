import { describe, it, expect } from 'vitest';
import { needsYou, splitNeeds } from '../../lib/client/needs-you';
import { boardItems } from '../../lib/client/task-board';
import type { Lead, Plan, Task } from '../../lib/client/api';
import { rollup, type AgentCardData } from '../../lib/client/status-rollup';

const agent = (ptyId: string, ni: 'working' | 'waiting' | 'idle', projectId = 'p'): AgentCardData =>
  rollup([{ id: 'term-' + ptyId, kind: 'term', label: 'chat ' + ptyId, projectId, ptyId, ni }]).cards[0];
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, projectId: 'p', goal: id, checks: [], provider: 'claude', state: 'started', createdAt: 1, promptSent: true, ...over,
});
const plan = (projectId: string, approved: boolean): Plan => ({ projectId, contract: 'c', approved });
const needs = (agents: AgentCardData[], tasks: Task[] = [], plans: Plan[] = [], leads: Lead[] = []) =>
  needsYou(boardItems(agents, tasks, leads), plans);

describe('needsYou', () => {
  it('lists an unapproved plan and not an approved one', () => {
    expect(needs([], [], [plan('p', false), plan('q', true)])).toMatchObject([{ kind: 'plan', projectId: 'p' }]);
  });

  it('gives one need per waiting agent: plain chat, lead, or on a task', () => {
    const list = needs(
      [agent('a', 'waiting'), agent('l', 'waiting'), agent('b', 'waiting'), agent('c', 'working'), agent('d', 'idle')],
      [task('build it\nmore', { ptyId: 'b' })],
      [],
      [{ projectId: 'p', ptyId: 'l' }],
    );
    expect(list.map((n) => [n.kind, n.ptyId])).toEqual([['waiting', 'b'], ['waiting', 'a'], ['waiting', 'l']]);
    expect(list.map((n) => n.text)).toEqual([
      '"build it" is waiting in its terminal',
      '"chat a" is waiting in its terminal',
      'The lead agent is waiting in its terminal',
    ]);
  });

  it('asks for the goal only once the agent is not asking something itself', () => {
    const unsent = task('t', { ptyId: 'a', promptSent: false });
    const [goal, ...rest] = needs([agent('a', 'idle')], [unsent]);
    expect(goal).toMatchObject({ taskId: 't', text: '"t" has not been sent to its agent' });
    expect(goal.ptyId).toBeUndefined();
    expect(rest).toEqual([]);
    expect(needs([agent('a', 'waiting')], [unsent])).toMatchObject([{ ptyId: 'a' }]);
  });

  it('lists a review that stopped, not one that is running or a finished task', () => {
    const reviewNote = 'the agent did not finish';
    expect(needs([], [task('t', { reviewNote })])).toMatchObject([{ kind: 'blocked', taskId: 't', text: '"t": the agent did not finish' }]);
    expect(needs([], [task('t', { reviewNote, reviewing: 'reviewing' }), task('d', { reviewNote, state: 'done' })])).toEqual([]);
  });

  it('has nothing to say about working and quiet agents, and gives unique ids', () => {
    expect(needs([agent('a', 'working'), agent('b', 'idle')], [task('x', { state: 'todo' })])).toEqual([]);
    const ids = needs([agent('a', 'waiting'), agent('b', 'waiting')], [], [plan('p', false)]).map((n) => n.id);
    expect(new Set(ids).size).toBe(3);
  });
});

it('a project filter keeps its needs and counts the others', () => {
  const all = needs([agent('a', 'waiting', 'A'), agent('b', 'waiting', 'B')], [], [plan('A', false), plan('C', false)]);
  expect(splitNeeds(all, 'A').here.map((n) => n.projectId)).toEqual(['A', 'A']);
  expect(splitNeeds(all, 'A').elsewhere).toBe(2);
  expect(splitNeeds(all, '')).toEqual({ here: all, elsewhere: 0 });
});
