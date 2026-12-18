// How many agents may work at the same time on this machine, and who is next.

export const AGENT_LIMIT = 8;
export const AGENT_LIMIT_MAX = 30;

/** The limit from the user's settings, or the default when it is missing or makes no sense. */
export function agentLimit(settings: Record<string, unknown> | undefined): number {
  const n = settings?.agentLimit;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= AGENT_LIMIT_MAX ? n : AGENT_LIMIT;
}

/**
 * The waiting agents that may start now, in order: first the project with the fewest working
 * agents, then whoever waited longest. `working` is everything that uses a place now, also
 * tasks the user started by hand, which never wait here themselves.
 */
export function pickNext(
  waiting: { projectId: string; taskId: string; since: number }[],
  working: { projectId: string }[],
  limit: number,
): string[] {
  const busy = new Map<string, number>();
  const of = (projectId: string) => busy.get(projectId) ?? 0;
  for (const { projectId } of working) busy.set(projectId, of(projectId) + 1);
  const left = [...waiting];
  const picked: string[] = [];
  while (left.length && working.length + picked.length < limit) {
    const next = left.reduce((a, b) => ((of(b.projectId) - of(a.projectId) || b.since - a.since) < 0 ? b : a));
    left.splice(left.indexOf(next), 1);
    busy.set(next.projectId, of(next.projectId) + 1);
    picked.push(next.taskId);
  }
  return picked;
}
