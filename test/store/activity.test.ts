import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeProvider } from '../../server/lib/providers/claude';
import { CodexProvider } from '../../server/lib/providers/codex';

const jsonl = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('claude activity', () => {
  let root: string;
  const PROJ = '-tmp-proj';
  const write = (id: string, records: unknown[]) => writeFileSync(join(root, PROJ, `${id}.jsonl`), jsonl(records));
  const say = (content: unknown[], extra = {}) => ({
    type: 'assistant', timestamp: '2026-07-01T12:00:00.000Z', message: { role: 'assistant', content }, ...extra,
  });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'seshmux-activity-'));
    mkdirSync(join(root, PROJ));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('returns readable thoughts, messages and tools; skips empty thinking and subagents', async () => {
    write('s1', [
      say([{ type: 'thinking', thinking: '', signature: 'x' }]),
      say([{ type: 'thinking', thinking: 'Maybe the cache is stale.', signature: 'x' }]),
      say([{ type: 'text', text: 'Checking the cache.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'cache.ts' } }]),
      say([{ type: 'text', text: 'SUBAGENT' }], { isSidechain: true }),
    ]);
    const items = await new ClaudeProvider({ root }).activity(PROJ, 's1');
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['thinking', 'Maybe the cache is stale.'],
      ['message', 'Checking the cache.'],
      ['tool', 'Read cache.ts'],
    ]);
  });

  it('keeps the last thought on the card through a long run of large tool calls', async () => {
    const big = { type: 'user', message: { role: 'user', content: 'x'.repeat(20_000) } };
    const tool = say([{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]);
    write('s2', [say([{ type: 'text', text: 'THE THOUGHT' }]), ...Array(20).fill([big, tool]).flat()]);
    const items = await new ClaudeProvider({ root }).activity(PROJ, 's2');
    expect(items).toHaveLength(12);
    expect(items[0].text).toBe('THE THOUGHT');
  });

  it('returns nothing for an unknown or unsafe session id', async () => {
    const p = new ClaudeProvider({ root });
    expect(await p.activity(PROJ, 'nope')).toEqual([]);
    expect(await p.activity('..', '../s1')).toEqual([]);
  });
});

describe('codex activity', () => {
  it('reads the 0.143 schema', async () => {
    const root = fileURLToPath(new URL('../fixtures/codex-sessions', import.meta.url));
    const items = await new CodexProvider(root).activity(
      '-Users-demo-github-myrepo', '019aebe9-51ba-7810-959a-6b8c07979e39',
    );
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['tool', 'exec_command ls src'],
      ['message', "I'll add the feature to feature.ts."],
    ]);
  });

  it('reads the 0.174 item_completed schema', async () => {
    const root = mkdtempSync(join(tmpdir(), 'seshmux-activity-cx-'));
    const id = '019aebe9-51ba-7810-959a-000000000174';
    const item = (i: unknown) => ({
      timestamp: '2026-12-01T12:00:00.000Z', type: 'event_msg', payload: { type: 'item_completed', item: i },
    });
    try {
      mkdirSync(join(root, '2026', '12', '01'), { recursive: true });
      writeFileSync(join(root, '2026', '12', '01', `rollout-2026-12-01T12-00-00-${id}.jsonl`), jsonl([
        { timestamp: '2026-12-01T12:00:00.000Z', type: 'session_meta', payload: { id, cwd: '/tmp/proj' } },
        item({ type: 'Reasoning', summary_text: [], raw_content: [] }),
        item({ type: 'Reasoning', summary_text: ['Checking the parser'], raw_content: [] }),
        item({ type: 'CommandExecution', command: ['pwsh.exe', '-Command', 'ls'], parsed_cmd: [{ type: 'unknown', cmd: 'ls' }] }),
        item({ type: 'AgentMessage', content: [{ type: 'Text', text: 'Found it.' }], phase: 'commentary' }),
      ]));
      const items = await new CodexProvider(root).activity('-tmp-proj', id);
      expect(items.map((i) => [i.kind, i.text])).toEqual([
        ['thinking', 'Checking the parser'], ['tool', 'ls'], ['message', 'Found it.'],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
