// What one agent session did, counted from its transcript for the Agents board. Claude's jsonl
// writes ONE LINE PER CONTENT BLOCK, so a message id repeats: turns are distinct message ids, tool
// calls are distinct tool_use block ids, and a message's output tokens are the largest value any of
// its lines carries (streaming writes the first lines before the count is final).
//
// The board asks every few seconds and a transcript can be hundreds of MB, so the counts are kept
// per file and only the bytes appended since the last call are read.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { SessionStats } from './types';

const BY_TOOL_MAX = 8;
const CACHE_MAX = 200;
const RECENT_MAX = 20;
const SUMMARY_MAX = 120;
const SCAN_MAX = 4000; // of one tool input: far more than is shown, so masking stays cheap
// The one field of a tool's input that says what it did. Never the whole input: it can hold a file.
const SUMMARY_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'skill', 'description'];

const MASK = '•••';
// Matched on the segments of a name joined by "_". auth and credential must be a whole segment, so
// "author" and "oauth_url" are not hit. The others may end one, as in PGPASSWORD.
const SECRET_NAME = /(?:token|secrets?|password|passwd|api_?key)(?:_|$)|(?:^|_)(?:auth|authorization|credentials?)(?:_|$)/;
// A quoted value (the closing quote may be cut off) or everything up to the next separator.
const VALUE = `"[^"]*"?|'[^']*'?|[^\\s"'&;|]+`;
const BEARER = /\b(Bearer\s+)[^\s"']+/gi;
const ASSIGNED = new RegExp(`(?<![\\w-])(-{0,2}[A-Za-z_][\\w-]*=)(${VALUE})`, 'g');
const FLAGGED = new RegExp(`(?<![\\w-])(--[\\w-]+\\s+)(?!-)(${VALUE})`, 'g');
const KEY_SHAPES = /\b(?:sk-[\w-]{8,}|ghp_\w{8,}|github_pat_\w{8,}|xox[abp]-[\w-]{8,}|AKIA[0-9A-Z]{16})/g;

/** "--clientSecret=" -> "client_secret" */
function segmentsOf(name: string): string {
  return name
    .replace(/OAuth/g, 'Oauth')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('_');
}

/** A command shown on the board must not show the secrets typed into it. */
function maskSecrets(text: string): string {
  const named = (all: string, name: string) => (SECRET_NAME.test(segmentsOf(name)) ? `${name}${MASK}` : all);
  return text.replace(BEARER, `$1${MASK}`).replace(ASSIGNED, named).replace(FLAGGED, named).replace(KEY_SHAPES, MASK);
}

function summaryOf(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  for (const key of SUMMARY_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v !== 'string' || !v.trim()) continue;
    // Masked before it is cut, or a cut could leave half a secret that no longer looks like one.
    const text = maskSecrets(v.slice(0, SCAN_MAX).replace(/\s+/g, ' ').trim());
    return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
  }
  return '';
}

interface Entry {
  ino: number;
  offset: number; // bytes already counted: up to the end of the last whole line
  size: number;
  mtimeMs: number;
  stats?: SessionStats;
  messages: Map<string, number>; // message id -> its output tokens
  seenTools: Set<string>;
  byTool: Map<string, number>;
  anonymous: number; // assistant lines without an id still count as a turn each
  anyTokens: boolean;
  first: number | null;
  last: number | null;
  recent: SessionStats['recent']; // oldest first
}

const cache = new Map<string, Entry>();
const reading = new Map<string, Promise<SessionStats>>();

export function _resetSessionStatsForTest(): void {
  cache.clear();
  reading.clear();
}

type Line = {
  timestamp?: unknown;
  message?: { id?: unknown; role?: unknown; usage?: { output_tokens?: unknown }; content?: unknown };
};

/** false = not a whole JSON line (yet). */
function countLine(e: Entry, raw: string): boolean {
  let line: Line;
  try {
    line = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!line || typeof line !== 'object') return true;
  const at = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  if (Number.isFinite(at)) {
    if (e.first === null || at < e.first) e.first = at;
    if (e.last === null || at > e.last) e.last = at;
  }
  const m = line.message;
  if (!m || m.role !== 'assistant') return true;
  const id = typeof m.id === 'string' && m.id ? m.id : `#${e.anonymous++}`;
  const out = m.usage?.output_tokens;
  const tokens = typeof out === 'number' && Number.isFinite(out) ? out : 0;
  if (typeof out === 'number') e.anyTokens = true;
  e.messages.set(id, Math.max(e.messages.get(id) ?? 0, tokens));
  if (!Array.isArray(m.content)) return true;
  for (const block of m.content as { type?: unknown; id?: unknown; name?: unknown; input?: unknown }[]) {
    if (block?.type !== 'tool_use') continue;
    if (typeof block.id === 'string') {
      if (e.seenTools.has(block.id)) continue;
      e.seenTools.add(block.id);
    }
    const name = typeof block.name === 'string' ? block.name : 'unknown';
    e.byTool.set(name, (e.byTool.get(name) ?? 0) + 1);
    e.recent.push({ at: Number.isFinite(at) ? at : null, name, summary: summaryOf(block.input) });
    if (e.recent.length > RECENT_MAX) e.recent.shift();
  }
  return true;
}

/** Counts the bytes from e.offset to `size`, a line at a time, so nothing huge is held as one string.
 *  The last line may have no newline: it counts if it is whole, and stays unread if it is not. */
async function readAppended(file: string, e: Entry, size: number): Promise<void> {
  if (size <= e.offset) return;
  let pieces: Buffer[] = [];
  for await (const chunk of createReadStream(file, { start: e.offset, end: size - 1 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
      pieces.push(chunk.subarray(from, nl));
      const line = Buffer.concat(pieces);
      pieces = [];
      from = nl + 1;
      if (line.length) countLine(e, line.toString('utf8'));
      e.offset += line.length + 1;
    }
    if (from < chunk.length) pieces.push(chunk.subarray(from));
  }
  const rest = Buffer.concat(pieces);
  if (rest.length && countLine(e, rest.toString('utf8'))) e.offset += rest.length;
}

async function read(file: string): Promise<SessionStats> {
  const st = await stat(file);
  let e = cache.get(file);
  if (e?.stats && e.ino === st.ino && e.size === st.size && e.mtimeMs === st.mtimeMs) return e.stats;
  // Another file under this name, a shorter one, or one rewritten at the same length: count again.
  if (!e || e.ino !== st.ino || st.size < e.offset || (st.size === e.size && st.mtimeMs !== e.mtimeMs)) {
    e = {
      ino: st.ino, offset: 0, size: -1, mtimeMs: 0,
      messages: new Map(), seenTools: new Set(), byTool: new Map(),
      anonymous: 0, anyTokens: false, first: null, last: null, recent: [],
    };
  }
  cache.delete(file); // re-inserted below, so the one dropped is the one asked for longest ago
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(file, e);
  e.stats = undefined; // a read that fails half way must not leave the old counts looking current
  await readAppended(file, e, st.size);
  e.size = st.size;
  e.mtimeMs = st.mtimeMs;
  return (e.stats = {
    toolCalls: [...e.byTool.values()].reduce((a, b) => a + b, 0),
    turns: e.messages.size,
    tokens: e.anyTokens ? [...e.messages.values()].reduce((a, b) => a + b, 0) : null,
    byTool: [...e.byTool].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, BY_TOOL_MAX),
    startedAt: e.first,
    lastAt: e.last,
    recent: [...e.recent].reverse(),
  });
}

/** Calls that overlap on one file share one read. */
export function claudeSessionStats(file: string): Promise<SessionStats> {
  let p = reading.get(file);
  if (!p) {
    p = read(file).finally(() => reading.delete(file));
    reading.set(file, p);
  }
  return p;
}
