// Task form and card rules. Pure: no store or react imports.

import type { Task } from './api';

/** The tasks still to finish before one with this `after` can start. undefined = a deleted task. */
export function unmetTasks(after: string[] | undefined, tasks: Task[]): (Task | undefined)[] {
  return (after ?? []).map((id) => tasks.find((t) => t.id === id)).filter((t) => t?.state !== 'done');
}

/** Whether a task sets anything the form keeps behind More options. */
export function usesMoreOptions(task: Task | undefined): boolean {
  return !!(task?.checks.length || task?.owns?.length || task?.after?.length);
}

/** For a project select. Until one is chosen it says so, instead of showing the first as if it were. */
export function projectOptions(projects: { id: string; name: string }[], chosen: boolean): { value: string; label: string }[] {
  const all = projects.map((p) => ({ value: p.id, label: p.name }));
  return chosen ? all : [{ value: '', label: 'Choose a project' }, ...all];
}
