import { describe, it, expect } from 'vitest';
import { closedLeadActions, leadState, needsYou, splitNeeds } from '../../lib/client/needs-you';
import { boardItems } from '../../lib/client/task-board';
import type { Run } from '../../lib/client/runs';
import type { ClosedLead, Lead, Plan, Task } from '../../lib/client/api';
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

it('puts an agent that stands still before a plan to approve, over all projects', () => {
  const all = needs([agent('b', 'waiting', 'B')], [], [plan('A', false)]);
  expect(all.map((n) => [n.kind, n.projectId])).toEqual([['waiting', 'B'], ['plan', 'A']]);
});

it('a project filter keeps its needs and counts the others', () => {
  const all = needs([agent('a', 'waiting', 'A'), agent('b', 'waiting', 'B')], [], [plan('A', false), plan('C', false)]);
  expect(splitNeeds(all, 'A').here.map((n) => n.projectId)).toEqual(['A', 'A']);
  expect(splitNeeds(all, 'A').elsewhere).toBe(2);
  expect(splitNeeds(all, '')).toEqual({ here: all, elsewhere: 0 });
});

describe('needsYou for runs', () => {
  const run = (over: Partial<Run>): Run => ({
    id: 'r', projectId: 'p', branch: 'f', stage: 'build', status: 'running', round: 0, reviewRounds: 0,
    spec: { why: '', models: {} as never, checks: [], agents: [], reviewers: [], atOnce: 1, repairRounds: 2 },
    taskIds: {}, agents: {}, commands: [], results: [], accepted: [], defects: [], questions: [], startedAt: 1, ...over,
  });
  const of = (over: Partial<Run>, leads: Lead[] = [], tasks: Task[] = [], agents: AgentCardData[] = []) =>
    needsYou(boardItems(agents, tasks, leads), [], [run(over)], leads).map((n) => [n.kind, n.text]);
  const check = (id: string, command?: string) => ({ id, name: 'Check ' + id, proves: 'p', command });

  it('asks nothing while it runs, is paused or the lead is deciding', () => {
    expect(of({})).toEqual([]);
    expect(of({ status: 'paused', questions: [{ id: 'q', text: 'x', options: [], recommendation: '' }] })).toEqual([]);
    expect(of({ status: 'lead' }, [{ projectId: 'p', ptyId: 'l' }])).toEqual([]);
  });

  it('has one need for each thing only the user can do', () => {
    expect(of({ status: 'approve-commands', commands: [check('a', 'npm test'), check('b')] })).toEqual([['commands', 'Approve 1 check command']]);
    expect(of({ status: 'blocked', note: 'Setup failed' })).toEqual([['blocked', 'The run is paused until you choose Try again. Setup failed']]);
    expect(of({ status: 'exhausted' })[0][0]).toBe('exhausted');
    expect(of({ status: 'ready' })[0][0]).toBe('ready');
  });

  it('opens the terminal of a lead that did not answer, and reopens a closed one', () => {
    const leads: Lead[] = [{ projectId: 'q', ptyId: 'other' }, { projectId: 'p', ptyId: 'l' }];
    const silent = run({ status: 'lead', leadSilent: true });
    expect(needsYou([], [], [silent], leads)).toMatchObject([{ kind: 'lead', ptyId: 'l', runId: 'r' }]);
    expect(needsYou([], [], [silent], [])[0].ptyId).toBeUndefined();
    expect(of({ status: 'running', leadSilent: true }, leads)).toEqual([]);
  });

  it('reopens a closed lead, and asks for a new one only when the old one is lost', () => {
    const waiting = (closed: ClosedLead[], leads: Lead[] = [{ projectId: 'q', ptyId: 'l' }]) =>
      needsYou([], [], [run({ status: 'lead' })], leads, closed).map((n) => [n.text.replace(/.*lead agent/, ''), !!n.newLead]);
    expect(waiting([{ projectId: 'p' }])).toEqual([[', which is closed', false]]);
    expect(waiting([{ projectId: 'p', reopen: 'no' }])).toEqual([[", which can't be reopened", true]]);
    expect(waiting([{ projectId: 'q' }])).toEqual([[", which can't be reopened", true]]); // none is saved here
    expect(waiting([{ projectId: 'p', reopen: 'unknown' }])).toEqual([[". seshmux can't tell whether that is still running.", false]]);
    expect(waiting([{ projectId: 'p', reopen: 'no' }], [{ projectId: 'p', ptyId: 'l' }])).toEqual([]);
  });

  it('offers to reopen a closed lead in one place, and to forget it only when no run needs it', () => {
    const actions = (runs: Run[]) => closedLeadActions('p', needsYou([], [], runs), runs);
    expect(actions([])).toEqual({ reopen: true, forget: true });
    expect(actions([run({ status: 'lead' })])).toEqual({ reopen: false, forget: false });
    expect(actions([run({})])).toEqual({ reopen: true, forget: false });
    expect(actions([run({ status: 'ready' })])).toEqual({ reopen: true, forget: false });
    expect(actions([run({ status: 'stopped' })])).toEqual({ reopen: true, forget: true });
    expect(actions([run({ status: 'lead', projectId: 'q' })])).toEqual({ reopen: true, forget: true });
  });

  it('lists each question, and a check nobody could confirm', () => {
    const q = { options: [], recommendation: '' };
    expect(
      of({ status: 'user', commands: [check('a')], questions: [{ id: '1', text: 'Keep the URLs?', ...q }, { id: '2', text: 't', check: { id: 'a', commit: 'c' }, ...q }] }),
    ).toEqual([['question', 'Question: Keep the URLs?'], ['unverified', 'Nobody could confirm: Check a']]);
  });

  it('says that the shared branch was changed, without the list of commits', () => {
    const text = 'Commits the run did not make:\nabc one\ndef two';
    const q = { id: '1', text, options: ['Keep them', 'Stop the run'], recommendation: '' };
    expect(of({ status: 'user', questions: [{ ...q, moved: 'c2' }] })).toEqual([['question', "Someone else changed f, the run's shared branch"]]);
    expect(of({ status: 'user', questions: [q] })).toEqual([['question', 'Question: Commits the run did not make:']]);
  });

  const agents = (a: string, b?: string) => ({
    a: { phase: 'working' as const, attempts: 0, stuck: a },
    b: { phase: 'working' as const, attempts: 3, stuck: b },
  });

  it('has one row for a blocked run, with every stuck agent in it', () => {
    const blocked = run({ status: 'blocked', note: 'ta: Its terminal is closed', taskIds: { a: 'ta', b: 'tb' }, agents: agents('Its terminal is closed', 'Still has problems') });
    const tasks = [task('ta', { ptyId: 'x', promptSent: true, reviewNote: 'failed' }), task('tb', { reviewNote: 'failed' })];
    const list = needsYou(boardItems([agent('x', 'working')], tasks, []), [], [blocked]);
    expect(list.map((n) => n.text)).toEqual([
      'The run is paused until you choose Try again. ta: Its terminal is closed · tb: Still has problems',
    ]);
    expect(list[0].ptyId ?? list[0].taskId).toBeUndefined();
    const review = { commit: 'c', provider: 'claude' as const, at: 1, attempt: 3, verdict: 'defects' as const, checks: [], defects: ['x'] };
    const text = (ok: boolean) => needsYou(boardItems([], [task('ta', { review, acceptReview: { ok } })], []), [], [blocked])[0].text;
    expect(text(true)).toMatch(/choose Try again or accept what the reviews found\./);
    expect(text(false)).toMatch(/choose Try again\./);
  });

  it('still shows an agent of a run that asks something in its terminal', () => {
    const t = task('t', { ptyId: 'x', name: 'Admin' });
    const list = needsYou(boardItems([agent('x', 'waiting')], [t], []), [], [run({ taskIds: { a: 't' } })]);
    expect(list).toMatchObject([{ kind: 'waiting', text: '"Admin" is waiting in its terminal', ptyId: 'x' }]);
  });

  it('offers to start what the lead suggests, after everything else', () => {
    const suggested = task('s', { fromLead: true, state: 'todo' });
    const texts = (t: Task, runs: Run[] = []) => needsYou(boardItems([], [t], []), [], runs).map((n) => [n.kind, n.taskId]);
    expect(texts(suggested)).toEqual([['start', 's']]);
    expect(texts({ ...suggested, queued: true })).toEqual([]); // the user started it, it waits for others
    expect(texts({ ...suggested, fromLead: undefined })).toEqual([]); // the user's own
    expect(texts({ ...suggested, state: 'started', promptSent: true })).toEqual([]);
    expect(texts(suggested, [run({ taskIds: { a: 's' } })])).toEqual([]); // the run starts it
    const all = needsYou(boardItems([], [suggested, task('r', { reviewNote: 'failed' })], []), [], []);
    expect(all.map((n) => n.kind)).toEqual(['blocked', 'start']);
  });

  it('tells a lead that can be reopened from one that is gone', () => {
    expect(leadState('p', [{ projectId: 'p', ptyId: 'l' }], [])).toBe('running');
    expect(leadState('p', [{ projectId: 'q', ptyId: 'l' }], [{ projectId: 'p' }])).toBe('closed');
    expect(leadState('p', [], [{ projectId: 'p', reopen: 'unknown' }])).toBe('unknown');
    expect(leadState('p', [], [{ projectId: 'p', reopen: 'no' }])).toBe('gone');
    expect(leadState('p', [], [])).toBe('gone');
  });
});
