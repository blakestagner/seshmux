// Usage aggregator. PROVIDER-AGNOSTIC by design (hard rule 3): no `~/.claude`/`~/.codex`
// path and no `'claude'`/`'codex'` binary name appear here — the caller supplies both
// `root` and `provider`, same as scan.ts/transcript.ts. Reuses scanProjects/decodeProjectDir
// from scan.ts for project discovery so this file never re-reads a store layout on its own.

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { projectSessionDirs, scanProjects, type ProviderId } from './scan';
import { Lru } from './lru';

export interface UsageSummary {
  sessions: number;
  totalTokens: number;
  cacheReads: number;
  estCostUsd: number;
  byProject: { name: string; pct: number }[];
  byProvider: { provider: ProviderId; pct: number }[];
}

const ZERO_SUMMARY: UsageSummary = {
  sessions: 0,
  totalTokens: 0,
  cacheReads: 0,
  estCostUsd: 0,
  byProject: [],
  byProvider: [],
};

// USD per million tokens, as published on 2026-12-26 (platform.claude.com, about-claude/pricing).
// By family and version, so that date-suffixed ids (claude-haiku-4-5-20251001) resolve too. The first
// row of a family that the model is at least as new as counts, and a bare alias ("opus") is the newest.
// cacheWrite = input * 1.25 for 5 minutes; an hour costs input * 2.
interface Rate {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}
function rate(input: number, output: number, read = 0.1): Rate {
  return { input, cacheWrite: input * 1.25, cacheRead: input * read, output };
}
const FAMILY_PRICING: Record<string, [from: number, rate: Rate][]> = {
  opus: [[5.5, rate(4, 20, 0.05)], [4.5, rate(5, 25)], [0, rate(15, 75)]],
  sonnet: [[5.5, rate(2, 10, 0.05)], [5, rate(2, 10)], [0, rate(3, 15)]],
  haiku: [[5.5, rate(0.1, 0.5)], [0, rate(1, 5)]],
  fable: [[5.2, rate(8, 40, 0.025)], [5.1, rate(10, 50, 0.025)], [0, rate(10, 50)]],
};
const HAIKU_LONG = rate(0.5, 2.5); // Haiku 5.5, a request with more than 100,000 tokens of input
const DEFAULT_PRICING = FAMILY_PRICING.sonnet[0][1]; // mid-tier default for unknown/synthetic models

// OpenAI (Codex) rates, USD per million tokens. cacheRead = input * 0.1 (published discount);
// OpenAI has no cache-write charge, so cacheWrite here is unused for gpt models — set to
// input as a harmless placeholder bucket (codex rollouts never report cache-creation tokens).
function gptRate(input: number, output: number): Rate {
  return { input, cacheWrite: input, cacheRead: input * 0.1, output };
}
const GPT_PRICING = {
  '5.5': gptRate(5, 30),
  '5.4': gptRate(2.5, 15),
  '5.3-codex': gptRate(1.75, 14),
  codex: gptRate(1.25, 10), // gpt-5.1-codex / gpt-5.1 family
} as const;
const GPT_DEFAULT = GPT_PRICING['5.4']; // ponytail: mid-tier default

function pricingFor(model: string, prompt = 0): Rate {
  const m = model.toLowerCase();
  // gate gpt/codex checks on the string actually being an OpenAI model id, so "codex"
  // never accidentally matches a claude model (none of opus/sonnet/haiku/fable contain it).
  if (m.includes('gpt') || m.includes('codex')) {
    if (m.includes('5.5')) return GPT_PRICING['5.5'];
    if (m.includes('5.3-codex')) return GPT_PRICING['5.3-codex'];
    if (m.includes('5.4')) return GPT_PRICING['5.4'];
    if (m.includes('codex') || m.includes('5.1')) return GPT_PRICING.codex;
    return GPT_DEFAULT;
  }
  // claude-opus-5-6, claude-haiku-4-5-20251001, claude-3-5-sonnet-20241022. A date is no version.
  const family = /opus|sonnet|haiku|fable|mythos/.exec(m)?.[0].replace('mythos', 'fable');
  if (!family) return DEFAULT_PRICING;
  const [, major, minor] = /-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(m) ?? [];
  const version = major ? Number(`${major}.${minor ?? 0}`) : Infinity;
  const found = FAMILY_PRICING[family].find(([from]) => version >= from)![1];
  return found === FAMILY_PRICING.haiku[0][1] && prompt > 100_000 ? HAIKU_LONG : found;
}

export { pricingFor };
export type { Rate };

// Definition (documented per task spec):
//   totalTokens = sum(output_tokens) + sum(input_tokens + cache_creation_input_tokens)
//   cacheReads  = sum(cache_read_input_tokens)   -- tracked separately, NOT in totalTokens
// One parsed assistant turn. `ts` is the line's own timestamp (ms) so a "last N days"
// window filters per TURN, not per file — a resumed old session with one new turn must
// contribute only that turn, not the whole file (S4-1).
interface Turn {
  ts: number; // Date.parse(line.timestamp); NaN if absent/unparseable
  tokens: number;
  cacheReads: number;
  costUsd: number;
}

// Cache the parsed per-turn array keyed by (file, mtime), like scan.ts's headCache. The
// cache is deliberately window-INDEPENDENT: it holds every turn, and aggregateUsage()
// applies the days cutoff after the cache read — so the same cached parse serves a 7-day
// and a 30-day query without cross-window corruption. LRU-bounded (sessions × recency):
// each append bumps mtime and orphans the old key, so an unbounded Map grew forever.
const usageCache = new Lru<Turn[]>(2000);

async function readFileTurns(filePath: string, mtime: number): Promise<Turn[]> {
  return usageCache.get(`${filePath}:${mtime}`, () => computeFileTurns(filePath));
}

async function computeFileTurns(filePath: string): Promise<Turn[]> {
  // By message: an answer is written once for each of its parts, with the same usage every time.
  const turns = new Map<string, Turn>();

  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      if (!line.trim() || line.indexOf('"usage"') === -1) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // tolerate malformed lines
      }
      if (obj.type !== 'assistant') continue;
      const usage = obj.message?.usage;
      if (!usage || typeof usage !== 'object') continue;

      const input = usage.input_tokens ?? 0;
      const cacheCreate = usage.cache_creation_input_tokens ?? 0;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;

      const model = typeof obj.message.model === 'string' ? obj.message.model : '';
      const r = pricingFor(model, input + cacheCreate + cacheRead);
      const hour = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, cacheCreate);
      const costUsd =
        (input / 1_000_000) * r.input +
        ((cacheCreate - hour) / 1_000_000) * r.cacheWrite +
        (hour / 1_000_000) * r.input * 2 +
        (cacheRead / 1_000_000) * r.cacheRead +
        (output / 1_000_000) * r.output;

      const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
      turns.set(obj.message.id ?? `line ${turns.size}`, { ts, tokens: input + cacheCreate + output, cacheReads: cacheRead, costUsd });
    }
  } finally {
    rl.close();
  }

  return [...turns.values()];
}

// ponytail: parses Claude-shaped `type:assistant / message.usage` lines only. Codex
// rollouts store usage as `event_msg token_count` — a codex root aggregates to 0 tokens
// here. Fine for v1 (usage card is Claude-dominant); wire a per-provider usage reader
// through the provider interface if codex spend needs to show. Task 7 merges providers.
export async function aggregateUsage(
  days: number,
  root: string,
  provider: ProviderId,
): Promise<UsageSummary> {
  const projects = await scanProjects(root, provider);
  if (projects.length === 0) return { ...ZERO_SUMMARY, byProject: [], byProvider: [] };

  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

  let sessions = 0;
  let totalTokens = 0;
  let cacheReads = 0;
  let estCostUsd = 0;
  const perProjectTokens = new Map<string, number>();

  for (const project of projects) {
    // projectSessionDirs, not readdir(join(root, project.id)): a project's sessions can
    // live in FOLDED worktree dirents (and a workspace-only parent's id is synthesized,
    // with no dirent of its own — the direct readdir threw and skipped the whole
    // project). Listing and usage must resolve ids identically or they disagree.
    const filePaths: string[] = [];
    for (const dirPath of await projectSessionDirs(project.id, root, provider)) {
      try {
        filePaths.push(...(await readdir(dirPath)).filter((f) => f.endsWith('.jsonl')).map((f) => join(dirPath, f)));
      } catch {
        continue; // dirent vanished mid-scan — skip it, not the project
      }
    }

    for (const filePath of filePaths) {
      let mtime: number;
      let touchedAt: number;
      try {
        const st = await stat(filePath);
        mtime = Math.floor(st.mtimeMs);
        // Gate on max(mtime, ctime), not mtime alone (D5-4). The gate's premise — "no turn can
        // post-date the file's mtime" — holds for a file the agent wrote in place, but NOT for
        // one restored by rsync / cp -p / tar / a backup: those replay an old mtime onto fresh
        // content, so a coarse mtime gate silently dropped whole files and under-counted usage.
        // ctime is set by the kernel when the inode is written and CANNOT be back-dated by
        // those tools (they utimes() the mtime, which itself bumps ctime to now), so a restored
        // file has old mtime + fresh ctime and now correctly survives the gate.
        // Measured on the real 3,695-file store: ctime == mtime on every single file, so this
        // passes an IDENTICAL file set (delta +0 at both the 7d and 30d windows) — the gate
        // keeps its full benefit (dropping it costs ~5x on the 7d window: 301ms -> 1469ms).
        // ponytail ceiling: a backwards SYSTEM CLOCK skew moves mtime and ctime together and is
        // still undetectable from stat alone — the only fix would be parsing every file, which
        // is exactly the cost the gate exists to avoid.
        touchedAt = Math.max(mtime, Math.floor(st.ctimeMs));
      } catch {
        continue;
      }
      if (touchedAt < cutoff) continue;

      // Per-turn window filter (S4-1): sum only turns at/after the cutoff. An undated turn
      // (no parseable timestamp — never seen on real Claude lines) is counted, since the
      // file already passed the mtime gate so its turns are recent. sessions counts every
      // in-window file, matching the pre-fix "active sessions in this window" metric.
      const turns = await readFileTurns(filePath, mtime);
      let fileTokens = 0;
      for (const t of turns) {
        if (!Number.isNaN(t.ts) && t.ts < cutoff) continue;
        fileTokens += t.tokens;
        cacheReads += t.cacheReads;
        estCostUsd += t.costUsd;
      }
      sessions += 1;
      totalTokens += fileTokens;
      perProjectTokens.set(project.name, (perProjectTokens.get(project.name) ?? 0) + fileTokens);
    }
  }

  if (sessions === 0 || totalTokens === 0) {
    return { sessions, totalTokens, cacheReads, estCostUsd, byProject: [], byProvider: [] };
  }

  const byProject = [...perProjectTokens.entries()]
    .map(([name, tokens]) => ({ name, pct: Math.round((tokens / totalTokens) * 100) }))
    .sort((a, b) => b.pct - a.pct);

  return {
    sessions,
    totalTokens,
    cacheReads,
    estCostUsd,
    byProject,
    byProvider: [{ provider, pct: 100 }],
  };
}
