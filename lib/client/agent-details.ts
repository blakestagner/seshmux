import type { AgentDetails, AgentNumbers, AgentReview, Task } from './api';
import type { Need } from './needs-you';
import type { Run } from './runs';

/** "4m", "1h 05m", "2d 3h": how long a run lasted. null when either end is not known. */
export function formatSpan(startedAt: number | null, lastAt: number | null): string | null {
  if (startedAt == null || lastAt == null || lastAt < startedAt) return null;
  const s = Math.round((lastAt - startedAt) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "12,400" for small counts, "12.4k" / "1.2M" for big ones. */
export function formatCount(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-US');
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** "Bash 12 · Read 9 · Edit 4" */
export function toolsLine(byTool: { name: string; count: number }[]): string {
  return byTool.map((t) => `${t.name} ${t.count}`).join(' · ');
}

/** The reviews of an agent as a timeline, oldest first: "Review 1: sent back" with its problems. */
export function reviewTimeline(reviews: AgentReview[]): { label: string; problems: string[] }[] {
  return [...reviews]
    .sort((a, b) => a.attempt - b.attempt)
    .map((r, i) => ({
      label: `Review ${i + 1}: ${r.verdict === 'pass' ? 'passed' : 'sent back'}`,
      problems: r.verdict === 'pass' ? [] : r.problems,
    }));
}

/** A summary that is one long run-on, as a short list: split at "; ", line breaks or sentences. */
export function summaryParts(summary: string): string[] {
  if (summary.length <= 240 && !summary.includes('\n')) return [summary];
  return summary.split(/\n+|;\s+|(?<=[.!?])\s+(?=[A-Z])/).map((p) => p.trim()).filter(Boolean);
}

/** "3 files", "1 file" */
export function filesLabel(n: number): string {
  return `${n} file${n === 1 ? '' : 's'}`;
}

/** "42 tool calls", "1 tool call" */
export function toolCallsLabel(n: number): string {
  return `${n} tool call${n === 1 ? '' : 's'}`;
}

export type WayStep = { label: string; at?: number; tone: 'plain' | 'back' | 'passed' | 'now'; problems: string[] };

/** What happened to an agent so far, oldest first, from what is already known about it. */
export function wayTimeline(task: Pick<Task, 'createdAt' | 'state' | 'merged' | 'base'>, details: AgentDetails | null): WayStep[] {
  const step = (label: string, more: Partial<WayStep> = {}): WayStep => ({ label, tone: 'plain', problems: [], ...more });
  const startedAt = details?.stats?.startedAt;
  const steps = [step('Created', { at: task.createdAt })];
  if (startedAt != null) steps.push(step('Started', { at: startedAt }));
  else if (task.state !== 'todo') steps.push(step('Started'));
  const reviews = [...(details?.reviews ?? [])].sort((a, b) => a.attempt - b.attempt);
  reviewTimeline(reviews).forEach((r, i) => {
    steps.push(step(r.label, { at: reviews[i].at, tone: reviews[i].verdict === 'pass' ? 'passed' : 'back', problems: r.problems }));
  });
  if (task.merged) steps.push(step(task.base ? `Merged into ${task.base}` : 'Merged', { tone: 'passed' }));
  const phase = details?.run?.phase;
  if (phase && !(task.merged && phase === 'merged')) steps.push(step(`Now: ${phase}`, { tone: 'now' }));
  return steps;
}

/** What this agent waits for the user to say: its own entries of Needs you, and its run's questions. */
export function openQuestions(taskId: string, needs: Need[], runs: Run[]): string[] {
  const own = needs.filter((n) => n.taskId === taskId && n.kind !== 'start').map((n) => n.text);
  const asked = runs
    .filter((r) => r.status === 'user')
    .flatMap((r) => r.questions.filter((q) => q.agent && r.taskIds[q.agent] === taskId).map((q) => q.text));
  return [...own, ...asked];
}

/** The totals over the tasks on screen. A task without numbers counts as nothing. */
export function boardTotals(taskIds: string[], numbers: AgentNumbers): { toolCalls: number; sentBack: number } {
  const total = { toolCalls: 0, sentBack: 0 };
  for (const id of new Set(taskIds)) {
    if (!numbers[id]?.uncounted) total.toolCalls += numbers[id]?.toolCalls ?? 0;
    total.sentBack += numbers[id]?.sentBack ?? 0;
  }
  return total;
}
