// What one agent session did, counted from its transcript for the Agents board. Claude's jsonl
// writes ONE LINE PER CONTENT BLOCK, so a message id repeats: turns are distinct message ids, tool
// calls are distinct tool_use block ids, and a message's output tokens are the largest value any of
// its lines carries (streaming writes the first lines before the count is final).

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export interface SessionStats {
  toolCalls: number;
  turns: number;
  tokens: number | null;
  byTool: { name: string; count: number }[]; // most used first, at most 8
  startedAt: number | null;
  lastAt: number | null;
  recent: { at: number | null; name: string; summary: string }[]; // the last tool calls, newest first
}

const BY_TOOL_MAX = 8;
const CACHE_MAX = 200;
const RECENT_MAX = 20;
const SUMMARY_MAX = 120;
// The one field of a tool's input that says what it did. Never the whole input: it can hold a file.
const SUMMARY_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'skill', 'description'];

function summaryOf(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  for (const key of SUMMARY_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v !== 'string' || !v.trim()) continue;
    const text = v.replace(/\s+/g, ' ').trim();
    return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
  }
  return '';
}
const cache = new Map<string, { size: number; mtimeMs: number; stats: SessionStats }>();

export function _resetSessionStatsForTest(): void {
  cache.clear();
}

type Line = {
  timestamp?: unknown;
  message?: { id?: unknown; role?: unknown; usage?: { output_tokens?: unknown }; content?: unknown };
};

/** Streams the file line by line, so a huge transcript is never held as one string. */
export async function claudeSessionStats(file: string): Promise<SessionStats> {
  const st = await stat(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.stats;

  const messages = new Map<string, number>(); // message id -> its output tokens
  const seenTools = new Set<string>();
  const byTool = new Map<string, number>();
  let anonymous = 0; // assistant lines without an id still count as a turn each
  let anyTokens = false;
  let first: number | null = null;
  let last: number | null = null;
  const recent: SessionStats['recent'] = []; // oldest first while reading

  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const raw of lines) {
    if (!raw) continue;
    let line: Line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    const at = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
    if (Number.isFinite(at)) {
      if (first === null || at < first) first = at;
      if (last === null || at > last) last = at;
    }
    const m = line.message;
    if (!m || m.role !== 'assistant') continue;
    const id = typeof m.id === 'string' && m.id ? m.id : `#${anonymous++}`;
    const out = m.usage?.output_tokens;
    const tokens = typeof out === 'number' && Number.isFinite(out) ? out : 0;
    if (typeof out === 'number') anyTokens = true;
    messages.set(id, Math.max(messages.get(id) ?? 0, tokens));
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as { type?: unknown; id?: unknown; name?: unknown; input?: unknown }[]) {
      if (block?.type !== 'tool_use') continue;
      if (typeof block.id === 'string') {
        if (seenTools.has(block.id)) continue;
        seenTools.add(block.id);
      }
      const name = typeof block.name === 'string' ? block.name : 'unknown';
      byTool.set(name, (byTool.get(name) ?? 0) + 1);
      recent.push({ at: Number.isFinite(at) ? at : null, name, summary: summaryOf(block.input) });
      if (recent.length > RECENT_MAX) recent.shift();
    }
  }

  const toolCalls = [...byTool.values()].reduce((a, b) => a + b, 0);
  const stats: SessionStats = {
    toolCalls,
    turns: messages.size,
    tokens: anyTokens ? [...messages.values()].reduce((a, b) => a + b, 0) : null,
    byTool: [...byTool].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, BY_TOOL_MAX),
    startedAt: first,
    lastAt: last,
    recent: recent.reverse(),
  };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, stats });
  return stats;
}
