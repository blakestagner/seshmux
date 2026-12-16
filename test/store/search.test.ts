import { describe, it, expect, vi } from 'vitest';
import type { ReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { searchStore } from '../../server/lib/store/search';

// fileURLToPath, not .pathname — see test/store/scan.test.ts for why the raw pathname
// doubles the drive letter on Windows.
const root = fileURLToPath(new URL('../fixtures', import.meta.url));

const opened = vi.hoisted(() => [] as ReadStream[]);
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>();
  const createReadStream: typeof fs.createReadStream = (...args) => {
    const stream = fs.createReadStream(...args);
    opened.push(stream);
    return stream;
  };
  return { ...fs, createReadStream };
});

describe('searchStore (JS fallback, rg forced off)', () => {
  it('closes every file, including those it stops reading at the first hit', async () => {
    opened.length = 0;
    expect((await searchStore(root, 'claude', 'z-index', { useRg: false })).length).toBeGreaterThan(0);
    expect(opened.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(opened.every((s) => s.closed)).toBe(true));
  });

  it('finds a hit inside a claude session and tags it with project/title/provider', async () => {
    const hits = await searchStore(root, 'claude', 'z-index', { useRg: false });
    const hit = hits.find((h) => h.sessionId === 'aaaa-1111');
    expect(hit).toBeDefined();
    expect(hit!.provider).toBe('claude');
    expect(hit!.project).toBe('myrepo'); // project name, not id
    expect(hit!.title).toBe('fix the nav z-index bug');
    expect(hit!.snippet.toLowerCase()).toContain('z-index');
    expect(typeof hit!.ts).toBe('number');
  });

  it('is case-insensitive and returns no hits for a miss', async () => {
    const hits = await searchStore(root, 'claude', 'Z-INDEX', { useRg: false });
    expect(hits.some((h) => h.sessionId === 'aaaa-1111')).toBe(true);
    const none = await searchStore(root, 'claude', 'zzzznomatchzzzz', { useRg: false });
    expect(none).toHaveLength(0);
  });

  it('respects the per-call hit cap', async () => {
    const hits = await searchStore(root, 'claude', 'a', { useRg: false, limit: 2 });
    expect(hits.length).toBeLessThanOrEqual(2);
  });
});
