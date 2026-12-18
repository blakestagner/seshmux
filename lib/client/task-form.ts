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
