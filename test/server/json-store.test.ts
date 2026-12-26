// json-store: durable JSON store — atomic temp+rename write, serialized async
// update queue, parse-failure-tolerant read. Each case runs against a fresh tmp
// dir so the on-disk atomicity/torn-file mechanics are exercised for real.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJsonStore } from '../../server/lib/json-store';

interface Bag {
  items: string[];
}
const empty = (): Bag => ({ items: [] });

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smxj-'));
  file = join(dir, 'store.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createJsonStore', () => {
  it('read() on a missing file returns empty()', async () => {
    const store = createJsonStore<Bag>(file, empty);
    expect(await store.read()).toEqual({ items: [] });
  });

  it('update() round-trips and writes valid JSON to disk', async () => {
    const store = createJsonStore<Bag>(file, empty);
    const persisted = await store.update((cur) => ({ items: [...cur.items, 'a'] }));
    expect(persisted).toEqual({ items: ['a'] });
    expect(await store.read()).toEqual({ items: ['a'] });
    expect(() => JSON.parse(readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('a no-op update() does not write (no file, or content unchanged), and stays serialized', async () => {
    const store = createJsonStore<Bag>(file, empty);
    await store.update((cur) => cur);
    expect(readdirSync(dir)).toEqual([]); // nothing created for an empty() result
    await store.update((cur) => ({ items: [...cur.items, 'a'] }));
    const { mtimeMs } = statSync(file);
    await new Promise((r) => setTimeout(r, 30));
    await store.update((cur) => ({ items: [...cur.items] })); // new object, same content
    expect(statSync(file).mtimeMs).toBe(mtimeMs); // not rewritten
    const [, noop] = await Promise.all([
      store.update((cur) => ({ items: [...cur.items, 'b'] })),
      store.update((cur) => cur), // queued behind the write above — sees 'b'
    ]);
    expect(noop).toEqual({ items: ['a', 'b'] });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ items: ['a', 'b'] });
  });

  it('a callback that mutates cur in place and returns it still persists', async () => {
    const store = createJsonStore<Bag>(file, empty);
    await store.update((cur) => {
      cur.items.push('mutated');
      return cur;
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ items: ['mutated'] });
  });

  it('a corrupt file heals even on a no-op update', async () => {
    writeFileSync(file, '{"items": [tor');
    const store = createJsonStore<Bag>(file, empty);
    const err = console.error;
    console.error = () => {};
    try {
      await store.update((cur) => cur);
    } finally {
      console.error = err;
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ items: [] });
  });

  it('A1: garbage bytes → read() returns empty() and does not throw; update() recovers', async () => {
    writeFileSync(file, '{not valid json at all');
    const store = createJsonStore<Bag>(file, empty);
    expect(await store.read()).toEqual({ items: [] });
    await store.update((cur) => ({ items: [...cur.items, 'recovered'] }));
    expect(await store.read()).toEqual({ items: ['recovered'] });
    expect(() => JSON.parse(readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('read() and update() reject when the file is there but cannot be read', async () => {
    mkdirSync(file); // reading a folder fails on every platform, with another code than ENOENT
    const store = createJsonStore<Bag>(file, empty);
    await expect(store.read()).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining(file) });
    let called = false;
    await expect(store.update((cur) => ((called = true), cur))).rejects.toThrow(/EISDIR|EPERM|EACCES/);
    expect(called).toBe(false);
    rmSync(file, { recursive: true });
    expect(await store.update(() => ({ items: ['later'] }))).toEqual({ items: ['later'] }); // the queue goes on
  });

  it('keeps a copy of a corrupt file that an update replaces, and none of an empty one', async () => {
    const store = createJsonStore<Bag>(file, empty);
    writeFileSync(file, '');
    await store.update(() => ({ items: ['a'] }));
    expect(existsSync(`${file}.corrupt`)).toBe(false);
    writeFileSync(file, '{"items": ["precious"');
    await store.read();
    expect(existsSync(`${file}.corrupt`)).toBe(false);
    await store.update(() => ({ items: ['b'] }));
    expect(readFileSync(`${file}.corrupt`, 'utf8')).toBe('{"items": ["precious"');
    expect(await store.read()).toEqual({ items: ['b'] });
  });

  it('a store that refuses corrupt data also refuses an empty file, and starts empty without one', async () => {
    const store = createJsonStore<Bag>(file, empty, { corrupt: 'refuse' });
    expect(await store.read()).toEqual(empty());
    writeFileSync(file, '');
    await expect(store.read()).rejects.toThrow(/not valid JSON/);
    await expect(store.update(() => ({ items: ['a'] }))).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('A2: 50 interleaved un-awaited updates all land (no lost update)', async () => {
    const store = createJsonStore<Bag>(file, empty);
    const calls: Promise<Bag>[] = [];
    for (let i = 0; i < 50; i++) {
      calls.push(store.update((cur) => ({ items: [...cur.items, String(i)] })));
    }
    await Promise.all(calls);
    const final = await store.read();
    expect(final.items).toHaveLength(50);
    expect(new Set(final.items)).toEqual(new Set(Array.from({ length: 50 }, (_, i) => String(i))));
  });

  it('leaves no *.tmp files behind after update()', async () => {
    const store = createJsonStore<Bag>(file, empty);
    await store.update((cur) => ({ items: [...cur.items, 'x'] }));
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a throwing update rejects that call but does not wedge the queue', async () => {
    const store = createJsonStore<Bag>(file, empty);
    await store.update((cur) => ({ items: [...cur.items, 'first'] }));
    await expect(
      store.update(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const after = await store.update((cur) => ({ items: [...cur.items, 'second'] }));
    expect(after).toEqual({ items: ['first', 'second'] });
  });
});
