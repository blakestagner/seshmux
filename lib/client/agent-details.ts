import type { AgentReview } from './api';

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

/** "42 tool calls", "1 tool call" */
export function toolCallsLabel(n: number): string {
  return `${n} tool call${n === 1 ? '' : 's'}`;
}
