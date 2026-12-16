import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeBrief, composeDiffReview } from '../../server/lib/bridge/brief';

// A fake provider stands in for the real registry — composeBrief must be provider-agnostic
// and take its transcript from whatever provider owns the session. We feed a known
// transcript so assertions are deterministic (mirrors the claude aaaa-1111 fixture shape).
const fakeTranscript = {
  msgs: [
    { role: 'user' as const, text: 'fix the nav z-index bug', tools: [], ts: 1 },
    {
      role: 'assistant' as const,
      text: "I'll inspect the CSS.",
      tools: [{ name: 'Read', input: '{"file_path":"nav.css"}', output: '.nav { z-index: 1; }' }],
      ts: 2,
    },
    {
      role: 'assistant' as const,
      text: 'Raising z-index to 1000 fixes it. Still need to test mobile.',
      tools: [{ name: 'Edit', input: '{"file_path":"assets/nav.css"}', output: 'ok' }],
      ts: 3,
    },
  ],
  ctx: { tokens: 100, window: 200000, pct: 0, model: 'claude-opus-4-8' },
  meta: {
    id: 'aaaa-1111',
    provider: 'claude' as const,
    projectId: '-Users-demo-github-myrepo',
    title: 'fix the nav z-index bug',
    branch: 'fix/nav-zindex',
    mtime: 3,
    startedAt: 1,
    durationMs: 2,
    live: false,
  },
};

const loadTranscript = async () => fakeTranscript;

describe('composeBrief', () => {
  it('produces a markdown brief with task, files touched, remaining work; under 4KB', async () => {
    const brief = await composeBrief('-Users-demo-github-myrepo', 'aaaa-1111', { loadTranscript });

    expect(brief).toContain('fix the nav z-index bug'); // task = session title
    // files touched come from tool_use file_path inputs
    expect(brief).toContain('nav.css');
    expect(brief).toContain('assets/nav.css');
    // tool calls collapsed to one line each (name shows up, not full raw JSON blobs)
    expect(brief).toMatch(/Read|Edit/);
    // remaining-work heuristic = last assistant message
    expect(brief.toLowerCase()).toContain('test mobile');
    // size guard
    expect(Buffer.byteLength(brief, 'utf8')).toBeLessThanOrEqual(4096);
  });

  it('caps at the last ~15 messages', async () => {
    const many = {
      ...fakeTranscript,
      msgs: Array.from({ length: 40 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        text: `message number ${i}`,
        tools: [],
        ts: i,
      })),
    };
    const brief = await composeBrief('p', 's', { loadTranscript: async () => many });
    expect(brief).toContain('message number 39'); // newest kept
    expect(brief).not.toContain('message number 5'); // old dropped
    expect(Buffer.byteLength(brief, 'utf8')).toBeLessThanOrEqual(4096);
  });
});

describe('composeDiffReview', () => {
  const noChanges = { base: 'abc123', diff: '', untracked: [] };

  it('covers committed, uncommitted and untracked work on a branch (real repo)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'seshmux-review-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    try {
      git('init', '-b', 'main');
      git('config', 'user.email', 't@t');
      git('config', 'user.name', 't');
      writeFileSync(join(dir, 'a.txt'), 'one\n');
      writeFileSync(join(dir, 'b.txt'), 'one\n');
      git('add', '.');
      git('commit', '-m', 'base');
      const base = git('rev-parse', 'HEAD').trim();
      git('checkout', '-b', 'agent/x-1');
      writeFileSync(join(dir, 'a.txt'), 'COMMITTED_WORK\n');
      git('commit', '-am', 'work');

      const clean = await composeDiffReview('p', 's', { loadTranscript }, dir);
      expect(clean).toContain('+COMMITTED_WORK'); // merge-ready workspace: clean tree, real commits
      expect(clean).toContain(`git diff ${base}`);

      writeFileSync(join(dir, 'b.txt'), `DIRTY_WORK\n${'filler line\n'.repeat(2000)}`);
      writeFileSync(join(dir, 'new.txt'), 'x\n');
      mkdirSync(join(dir, '.seshmux'));
      writeFileSync(join(dir, '.seshmux', 'handoff.md'), 'x\n');
      const dirty = await composeDiffReview('p', 's', { loadTranscript }, dir);
      expect(dirty).toContain('+COMMITTED_WORK');
      expect(dirty).toContain('+DIRTY_WORK');
      expect(dirty).toContain('`new.txt`');
      expect(dirty).not.toContain('- `.seshmux'); // ours, not the author's
      expect(dirty).toContain('…(truncated)');
      expect(dirty).toContain(`git diff ${base}`); // the way to the rest survives the cut
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  });

  it('embeds the git diff and adversarial review instructions', async () => {
    const fakeDiff = async () => ({
      base: 'abc123',
      diff: 'diff --git a/nav.css b/nav.css\n+.nav { z-index: 1000; }',
      untracked: [],
    });
    const review = await composeDiffReview('-Users-demo-github-myrepo', 'aaaa-1111', {
      loadTranscript,
      gitDiff: fakeDiff,
    });
    expect(review).toContain('z-index: 1000'); // the diff
    expect(review.toLowerCase()).toMatch(/review|adversarial|critique/); // instructions
    expect(review).toContain('fix/nav-zindex'); // branch context
  });

  it('handles an empty diff without crashing', async () => {
    const review = await composeDiffReview('p', 's', {
      loadTranscript,
      gitDiff: async () => noChanges,
    });
    expect(review.toLowerCase()).toContain('no'); // "no changes" / "no diff"
  });

  it('runs git in the passed repo, NOT the dash-decoded projectId (R2-1)', async () => {
    let sawCwd = '';
    const realRepo = '/Users/demo/github/wp-foo-org'; // hyphenated: dash-decode would mangle it
    await composeDiffReview('-Users-demo-github-wp-foo-org', 'aaaa-1111', {
      loadTranscript,
      gitDiff: async (cwd) => {
        sawCwd = cwd;
        return noChanges;
      },
    }, realRepo);
    expect(sawCwd).toBe(realRepo); // used the resolved repo, not '/Users/demo/github/wp/foo/org'
  });

  it('says the diff is unavailable (not "no changes") when git itself failed (R2-1)', async () => {
    const review = await composeDiffReview('p', 's', {
      loadTranscript,
      gitDiff: async () => null, // command failure sentinel (bad cwd / not a repo)
    });
    expect(review.toLowerCase()).toContain('unavailable');
    expect(review.toLowerCase()).not.toContain('no changes found');
  });

  it('points the verdict at the passed scratchpad path (worktree → parent repo handoff.md)', async () => {
    const review = await composeDiffReview(
      'p', 's',
      { loadTranscript, gitDiff: async () => noChanges },
      '/repo/.claude/worktrees/wt',
      '/repo/.seshmux/handoff.md',
    );
    expect(review).toContain('Write your verdict to `/repo/.seshmux/handoff.md`');
  });

  it('defaults the verdict target to the cwd-relative .seshmux/handoff.md', async () => {
    const review = await composeDiffReview('p', 's', { loadTranscript, gitDiff: async () => noChanges });
    expect(review).toContain('Write your verdict to `.seshmux/handoff.md`');
  });
});
