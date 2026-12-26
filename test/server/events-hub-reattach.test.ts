// After a server restart the hub knows nothing about the terminals that kept running. Until it has
// read a terminal's screen it must not call it idle: whoever types at an idle agent would answer
// the question that is open there. The screens are captured ones, shown by a real daemon's PTYs.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createEventsHub, type EventsHub } from '../../server/events-hub';
import { dial, socketPath, type DaemonConnection } from '../../server/daemon-client';
import { _resetLedgerForTest, addEntry } from '../../server/lib/live-ledger';
import { ipcPath } from '../../server/lib/ipc';
import { renderScreen } from '../../server/lib/render-screen';
import { removeDir } from '../helpers/platform';

const require = createRequire(import.meta.url);
const { startDaemon } = require('../../daemon/index.js');
const { encode, createDecoder } = require('../../daemon/protocol.js');

const fixtures = fileURLToPath(new URL('../fixtures/tui', import.meta.url));
const fx = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');
const claudePermission = fx('claude-permission.raw');
const claudeTrust = (JSON.parse(fx('claude-trust-chunks.json')) as string[]).join('');
const codex = fx('codex-trust-and-boot.raw');
const codexTrust = codex.slice(0, codex.lastIndexOf('Press enter to continue') + 40);
const codexAnswered = codex.slice(0, Math.floor(codex.length * 0.3)); // its trust question was just answered

let dir: string;
let prev: string | undefined;
let daemon: { close(): Promise<void> };
let conn: DaemonConnection;
const deps = { scratchPtyIds: async () => new Set<string>(), onOwnerExit: async () => {} };

async function until<T>(get: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 12_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    const value = await get();
    if (value) return value;
  }
  throw new Error('timed out');
}

/** A terminal that shows `raw` and then stays silent, as it is before the server starts. */
async function silent(raw: string, { cols, rows } = { cols: 100, rows: 40 }): Promise<string> {
  const file = path.join(dir, `${Math.random()}.raw`);
  writeFileSync(file, raw);
  const script = `process.stdout.write(require('fs').readFileSync(${JSON.stringify(file)}));setInterval(()=>{},1e6)`;
  const { ptyId } = await conn.spawn({ cwd: dir, args: [process.execPath, '-e', script], cols, rows });
  // Windows redraws a screen in its own, shorter way, so wait there until nothing more comes.
  let seen = 0;
  await until(async () => {
    const { length } = (await conn.history(ptyId)).data;
    if (process.platform !== 'win32') return length > raw.length / 2;
    const still = length > 200 && length === seen;
    seen = length;
    if (!still) await new Promise((r) => setTimeout(r, 500));
    return still;
  });
  await new Promise((r) => setTimeout(r, 200));
  return ptyId;
}

const firstStatus = async (hub: EventsHub, ptyId: string) => (await until(() => hub.getStatusExplain(ptyId))).status;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'smx-re-'));
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = dir;
  _resetLedgerForTest();
  daemon = await startDaemon({ configDir: dir });
  conn = await dial();
});
afterAll(async () => {
  for (const p of (await conn.list()).ptys) await conn.kill(p.ptyId).catch(() => {});
  // Their folder is in use on Windows until they are gone.
  await until(async () => (await conn.list()).ptys.every((p) => !p.alive), 3000).catch(() => {});
  conn.close();
  await daemon.close();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  await removeDir(dir);
}, 30_000);

it('sees a question that was open before the server started', async () => {
  const ids = await Promise.all([claudePermission, claudeTrust, codexTrust, claudePermission].map((raw) => silent(raw)));
  // The last one is not in the ledger, so nobody knows which agent it is.
  for (const [i, provider] of (['claude', 'claude', 'codex'] as const).entries()) {
    await addEntry({ ptyId: ids[i], tmuxName: null, provider, cwd: dir, startedAt: 1 });
  }
  const hub = await createEventsHub(deps);
  try {
    // The first thing it ever says about them, so there was no moment in which they looked idle.
    expect(await Promise.all(ids.map((id) => firstStatus(hub, id)))).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);
  } finally {
    await hub.close();
  }
}, 40_000);

it('does not take an answered question for an open one', async () => {
  expect(codexAnswered).toContain('continue'); // the raw output still has it
  const id = await silent(codexAnswered);
  const hub = await createEventsHub(deps);
  try {
    expect(await firstStatus(hub, id)).toBe('working');
  } finally {
    await hub.close();
  }
}, 30_000);

it('a finished agent is idle soon after a restart, and a working one is not', async () => {
  const turns = JSON.parse(fx('claude-turns.json')) as { repaint: string; start: string; cols: number; rows: number };
  // Both show text that quotes a question: Claude's own last message, and "Allow a change …?" in
  // the message it got, which would be a question of Codex.
  const quoting = turns.repaint.replaceAll('No browser run of', 'Do you want to create it? 1. Yes, Esc to cancel');
  expect(quoting).not.toBe(turns.repaint);
  const [done, busy] = await Promise.all([quoting, turns.repaint + turns.start].map((raw) => silent(raw, turns)));
  for (const ptyId of [done, busy]) await addEntry({ ptyId, tmuxName: null, provider: 'claude', cwd: dir, startedAt: 1 });
  const hub = await createEventsHub(deps);
  try {
    expect(await Promise.all([done, busy].map((id) => firstStatus(hub, id)))).toEqual(['working', 'working']);
    const t0 = Date.now();
    await until(() => hub.getStatusExplain(done)!.status === 'idle');
    expect(Date.now() - t0).toBeLessThan(11_000);
    expect(hub.getStatusExplain(busy)!.status).toBe('working');
  } finally {
    await hub.close();
  }
}, 40_000);

it('a redraw beside an open question does not end it, an answer does', async () => {
  const turns = JSON.parse(fx('claude-turns.json')) as { end: [number, string][]; working: [number, string][] };
  const steps = [claudePermission, turns.end.at(-2)![1], turns.working.map(([, d]) => d).find((d) => !/tokens|interrupt|think|thought/.test(d))!, '\x1b[2J\x1b[HDone. The file is there.'];
  const file = path.join(dir, 'steps.json');
  writeFileSync(file, JSON.stringify(steps));
  // Each x it gets shows the next step. Not other input: the screen has a query that Windows answers itself.
  const script = `const s=JSON.parse(require('fs').readFileSync(${JSON.stringify(file)}));process.stdin.setRawMode(true);process.stdout.write(s.shift());process.stdin.on('data',(d)=>String(d).includes('x')&&process.stdout.write(s.shift()||''))`;
  const { ptyId } = await conn.spawn({ cwd: dir, args: [process.execPath, '-e', script], cols: 100, rows: 40 });
  await addEntry({ ptyId, tmuxName: null, provider: 'claude', cwd: dir, startedAt: 1 });
  const hub = await createEventsHub(deps);
  try {
    await until(() => hub.getStatusExplain(ptyId)?.status === 'waiting');
    for (let i = 0; i < 2; i++) {
      await conn.write(ptyId, 'x');
      for (const end = Date.now() + 2500; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
        expect(hub.getStatusExplain(ptyId)?.status).toBe('waiting');
      }
    }
    await conn.write(ptyId, 'x');
    await until(() => hub.getStatusExplain(ptyId)?.status !== 'waiting');
  } finally {
    await hub.close();
  }
}, 40_000);

it('never looks at a scratch shell', async () => {
  const [shell, agent] = await Promise.all([claudePermission, claudePermission].map((raw) => silent(raw)));
  const hub = await createEventsHub({ ...deps, scratchPtyIds: async () => new Set([shell]) });
  try {
    expect(await firstStatus(hub, agent)).toBe('waiting');
    expect(hub.getStatusExplain(shell)).toBeNull();
  } finally {
    await hub.close();
  }
}, 30_000);

it('says nothing about a terminal it could not read, and tries again', async () => {
  // A stand-in daemon, because a real one can't be made to fail on request.
  const own = mkdtempSync(path.join(os.tmpdir(), 'smx-rf-'));
  const before = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = own;
  let tries = 0;
  const socks = new Set<net.Socket>();
  const fake = net.createServer((sock) => {
    socks.add(sock);
    const decoder = createDecoder();
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk: string) => {
      for (const { id, method } of decoder.push(chunk)) {
        if (method === 'hello') sock.write(encode({ id, result: { protocol: 1, version: '0', ptyCount: 1 } }));
        if (method === 'list') sock.write(encode({ id, result: { ptys: [{ ptyId: 'p', cwd: own, args: [], tmuxName: null, alive: true, cols: 100, rows: 40 }] } }));
        if (method !== 'attach') continue;
        if (++tries < 2) sock.write(encode({ id, error: { message: 'not now' } }));
        else sock.write(encode({ event: 'data', ptyId: 'p', data: claudePermission }) + encode({ id, result: { ptyId: 'p' } }));
      }
    });
  });
  await new Promise<void>((r) => fake.listen(ipcPath(socketPath()), r));
  const hub = await createEventsHub(deps);
  try {
    await until(() => tries === 1);
    for (const end = Date.now() + 1500; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      expect(hub.getStatusExplain('p')).toBeNull();
    }
    expect(await firstStatus(hub, 'p')).toBe('waiting');
    expect(tries).toBe(2);

    // The connection drops: what happened meanwhile is unknown, so it is read again.
    for (const s of socks) s.destroy();
    await until(() => hub.getStatusExplain('p') === null);
    expect(await firstStatus(hub, 'p')).toBe('waiting');
    expect(tries).toBe(3);
  } finally {
    await hub.close();
    for (const s of socks) s.destroy();
    await new Promise((r) => fake.close(r));
    process.env.SESHMUX_CONFIG_DIR = before;
    rmSync(own, { recursive: true, force: true });
  }
}, 30_000);

it('draws what is on the screen, not what was', async () => {
  expect(await renderScreen('old question\x1b[2J\x1b[Hnew \x1b[1mtext', 80, 24)).toBe('new text');
  expect(await renderScreen('')).toBe('');
});

it('is not stopped by counts that are far larger than a screen', async () => {
  const huge = ['b', 'S', 'T', 'L', 'M', 'I', 'Z'].map((final) => `x\x1b[2147483647${final}`).join('');
  const start = Date.now();
  expect(await renderScreen(huge.repeat(1000) + '\x1b[2J\x1b[H' + 'Esc to cancel')).toBe('Esc to cancel');
  expect(Date.now() - start).toBeLessThan(5000);
});
