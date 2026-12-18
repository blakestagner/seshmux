import { describe, it, expect } from 'vitest';
import { loadOnce, modelLabel, modelOptions } from '../../lib/client/models';
import { projectOptions, unmetTasks, usesMoreOptions } from '../../lib/client/task-form';
import type { Task } from '../../lib/client/api';

const list = [{ id: 'haiku', label: 'Haiku' }];
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, projectId: 'p', goal: id, checks: [], provider: 'claude', state: 'todo', createdAt: 1, ...over,
});

describe('model choice', () => {
  it('offers the CLI default first, and only that without a list', () => {
    expect(modelOptions(list, '').map((o) => o.value)).toEqual(['', 'haiku']);
    expect(modelOptions(undefined, '')).toEqual([{ value: '', label: 'CLI default' }]);
  });
  it('keeps showing a saved model that the list does not have', () => {
    expect(modelOptions([], 'gpt-x')).toEqual([{ value: '', label: 'CLI default' }, { value: 'gpt-x', label: 'gpt-x' }]);
    expect(modelLabel(list, 'haiku')).toBe('Haiku');
    expect(modelLabel(undefined, 'gpt-x')).toBe('gpt-x');
  });
  it('loads once for everyone, and again after a failure', async () => {
    let calls = 0;
    const load = loadOnce(async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return calls;
    });
    await expect(load()).rejects.toThrow('offline');
    expect(await Promise.all([load(), load()])).toEqual([2, 2]);
    expect(await load()).toBe(2);
  });
});

describe('task form', () => {
  it('waits for tasks that are not done, and for deleted ones', () => {
    const all = [task('a'), task('b', { state: 'done' })];
    expect(unmetTasks(['a', 'b', 'gone'], all)).toEqual([all[0], undefined]);
    expect(unmetTasks(undefined, all)).toEqual([]);
  });
  it('opens More options only for a task that uses one', () => {
    expect(usesMoreOptions(undefined)).toBe(false);
    expect(usesMoreOptions(task('t', { owns: [], after: [] }))).toBe(false);
    expect(usesMoreOptions(task('t', { checks: [{ text: 'x', done: false }] }))).toBe(true);
    expect(usesMoreOptions(task('t', { owns: ['a'] }))).toBe(true);
    expect(usesMoreOptions(task('t', { after: ['a'] }))).toBe(true);
  });
  it('asks for a project until one is chosen', () => {
    const projects = [{ id: 'p', name: 'P' }];
    expect(projectOptions(projects, false).map((o) => o.label)).toEqual(['Choose a project', 'P']);
    expect(projectOptions(projects, true)).toEqual([{ value: 'p', label: 'P' }]);
  });
});
