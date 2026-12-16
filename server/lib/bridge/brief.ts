// Handoff brief + cross-review composers (Task 16.5). Provider-agnostic: the transcript is
// fetched through the providers registry (default loader) or an injected loader for tests.
// Output is written by the route layer to `<repo>/.seshmux/handoff-brief.md`.

import { resolveMergeBase } from '../git-stats';
import { defaultBranch, git } from '../workspaces';
import type { Ctx, Msg, ProviderId, SessionMeta } from '../providers/types';

export interface BriefTranscript {
  msgs: Msg[];
  ctx: Ctx | null;
  meta: SessionMeta;
}

export interface BriefDeps {
  // Resolve a session's transcript + meta. Default hits the providers registry.
  loadTranscript?: (projectId: string, sessionId: string) => Promise<BriefTranscript>;
  // Everything the session's cwd has that the default branch doesn't. Default shells out.
  // Returns null when the git command itself FAILED (not a git repo, bad cwd) so the review
  // can say "diff unavailable" instead of lying "no changes".
  gitDiff?: (cwd: string) => Promise<ReviewDiff | null>;
}

export interface ReviewDiff {
  base: string; // commit the diff is measured from
  diff: string; // base → working tree, tracked files only
  untracked: string[];
}

const RECENT_MSG_COUNT = 15;
const MAX_BYTES = 4096;
const MAX_UNTRACKED_LISTED = 30; // keeps the list from crowding the diff out of the prompt

// Default loader: find the owning provider by scanning each provider's listSessions for the
// session id (same resolution the transcript route uses), then parse via that provider.
async function defaultLoadTranscript(
  projectId: string,
  sessionId: string,
): Promise<BriefTranscript> {
  const { getProviders } = await import('../providers/types');
  const providers = await getProviders();
  for (const p of providers) {
    const sessions = await p.listSessions(projectId).catch(() => [] as SessionMeta[]);
    const meta = sessions.find((s) => s.id === sessionId);
    if (meta) {
      const { msgs, ctx } = await p.parseTranscript(projectId, sessionId);
      return { msgs, ctx, meta };
    }
  }
  throw new Error(`session not found: ${projectId}/${sessionId}`);
}

// Same base as the changes panel: committed branch work + dirty edits + untracked files.
// null on command failure (bad cwd / not a repo) so the review distinguishes it from no changes.
async function defaultGitDiff(cwd: string): Promise<ReviewDiff | null> {
  try {
    const base = await resolveMergeBase(cwd, await defaultBranch(cwd));
    const [diff, others] = await Promise.all([
      git(cwd, ['diff', base]),
      git(cwd, ['ls-files', '-o', '--exclude-standard', '-z']),
    ]);
    // .seshmux/ holds our own briefs and scratchpad, not the author's work.
    const untracked = others.split('\0').filter((f) => f && !f.startsWith('.seshmux/'));
    return { base, diff, untracked };
  } catch {
    return null;
  }
}

// One-line summary of a tool call: `Read nav.css` / `Edit assets/nav.css` / `Bash …`.
function summarizeTool(t: { name: string; input: string }): string {
  let hint = '';
  try {
    const parsed = JSON.parse(t.input);
    hint = parsed.file_path ?? parsed.path ?? parsed.command ?? parsed.pattern ?? '';
  } catch {
    hint = t.input.slice(0, 40);
  }
  hint = String(hint).slice(0, 60);
  return hint ? `${t.name} ${hint}` : t.name;
}

// Collect files touched from tool_use file_path/path inputs (Write/Edit/Read etc.).
function filesTouched(msgs: Msg[]): string[] {
  const files = new Set<string>();
  for (const m of msgs) {
    for (const t of m.tools) {
      try {
        const parsed = JSON.parse(t.input);
        const f = parsed.file_path ?? parsed.path;
        if (typeof f === 'string') files.add(f);
      } catch {
        /* non-file tool */
      }
    }
  }
  return [...files];
}

function providerName(p: ProviderId): string {
  return p === 'claude' ? 'Claude Code' : 'Codex';
}

// Truncate to MAX_BYTES on a line boundary so the brief never exceeds the size budget.
function clampBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  const lines = text.split('\n');
  let out = '';
  for (const line of lines) {
    if (Buffer.byteLength(out + line + '\n…(truncated)', 'utf8') > max) break;
    out += line + '\n';
  }
  return out + '…(truncated)';
}

export async function composeBrief(
  projectId: string,
  sessionId: string,
  deps: BriefDeps = {},
  // Scratchpad reference embedded in the prompt. For folded worktree sessions the route
  // passes the PARENT repo's absolute handoff.md path — one scratchpad per repo — so the
  // spawned agent doesn't write to a worktree copy the UI/watcher never reads.
  scratchpadRef = '.seshmux/handoff.md',
): Promise<string> {
  const load = deps.loadTranscript ?? defaultLoadTranscript;
  const { msgs, meta } = await load(projectId, sessionId);

  const recent = msgs.slice(-RECENT_MSG_COUNT);
  const files = filesTouched(msgs);
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');

  const lines: string[] = [];
  lines.push(`# Handoff brief`);
  lines.push('');
  lines.push(`**Task:** ${meta.title || '(untitled session)'}`);
  lines.push(`**From:** ${providerName(meta.provider)}${meta.branch ? ` · ⎇ ${meta.branch}` : ''}`);
  lines.push('');

  if (files.length) {
    lines.push(`## Files touched`);
    for (const f of files.slice(0, 30)) lines.push(`- ${f}`);
    lines.push('');
  }

  lines.push(`## Recent activity (last ${recent.length} messages)`);
  for (const m of recent) {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    const text = m.text.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (text) lines.push(`- **${role}:** ${text}`);
    for (const t of m.tools) lines.push(`  - \`${summarizeTool(t)}\``);
  }
  lines.push('');

  lines.push(`## Remaining work`);
  lines.push(
    lastAssistant?.text
      ? lastAssistant.text.replace(/\s+/g, ' ').trim().slice(0, 600)
      : '(no assistant summary — review the recent activity above)',
  );
  lines.push('');
  lines.push(`_Continue this task. Note progress in \`${scratchpadRef}\`._`);

  return clampBytes(lines.join('\n'), MAX_BYTES);
}

export async function composeDiffReview(
  projectId: string,
  sessionId: string,
  deps: BriefDeps = {},
  repo?: string,
  // Same contract as composeBrief's scratchpadRef (absolute parent path for worktrees).
  scratchpadRef = '.seshmux/handoff.md',
): Promise<string> {
  const load = deps.loadTranscript ?? defaultLoadTranscript;
  const gitDiff = deps.gitDiff ?? defaultGitDiff;
  const { meta } = await load(projectId, sessionId);

  // Use the route's already-resolved repo (reads the real cwd from the session store) —
  // the dash-decode fallback mangles any hyphenated repo path (wp-foo-org), which used to
  // point git at a nonexistent dir → empty diff → a review of "no changes" (R2-1).
  const cwd = repo ?? projectId.replace(/-/g, '/');
  const changes = await gitDiff(cwd);

  const lines: string[] = [];
  lines.push(`# Cross-review request`);
  lines.push('');
  lines.push(`**Original task:** ${meta.title || '(untitled)'}`);
  lines.push(`**Branch:** ${meta.branch ?? '(none)'}`);
  lines.push(`**Author:** ${providerName(meta.provider)}`);
  lines.push('');
  lines.push(`## Your job`);
  lines.push(
    `Adversarially review the diff below. Assume it is buggy until proven otherwise. ` +
      `Critique correctness, edge cases, security, and style. Be specific and cite lines. ` +
      `Write your verdict to \`${scratchpadRef}\`.`,
  );
  lines.push('');
  if (changes?.untracked.length) {
    const { untracked } = changes;
    lines.push(`## New untracked files (not in the diff — read them directly)`);
    for (const f of untracked.slice(0, MAX_UNTRACKED_LISTED)) lines.push(`- \`${f}\``);
    if (untracked.length > MAX_UNTRACKED_LISTED) {
      lines.push(
        `- …and ${untracked.length - MAX_UNTRACKED_LISTED} more: \`git ls-files -o --exclude-standard\``,
      );
    }
    lines.push('');
  }
  lines.push(`## Diff`);
  if (changes === null) {
    lines.push('_Diff unavailable — `git diff` failed in this repo (not a git repo, or the working tree is missing). Review the recent activity above instead._');
  } else if (changes.diff.trim()) {
    lines.push(
      `Covers committed and uncommitted work. It may be truncated here: run \`git diff ${changes.base}\` for all of it.`,
    );
    lines.push('```diff');
    lines.push(changes.diff);
    lines.push('```');
  } else {
    lines.push(
      changes.untracked.length
        ? '_No changes to tracked files._'
        : '_No changes found, committed or uncommitted._',
    );
  }

  return clampBytes(lines.join('\n'), MAX_BYTES * 2); // reviews may embed a larger diff
}
