// Only one server on a config folder may act on runs: the one that holds lead.sock.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ipcPath } from '../../server/lib/ipc';
import { requestLead } from '../../server/lib/bridge/lead-socket';
import { _resetPlansForTest, approvePlan } from '../../server/lib/plans';
import type { PlanAgent } from '../../server/lib/run-spec';
import { createSoleServer, type SoleServer } from '../../server/lib/sole-server';
import { createStarter } from '../../server/lib/task-start';
import { createReviewer } from '../../server/lib/review';
import { _resetTasksForTest, addTask, listTasks, updateTask } from '../../server/lib/tasks';

const OTHER = 'Another seshmux server is managing runs on this computer';
let root: string;
let sock: string;
let prev: string | undefined;
let open: SoleServer[];
let children: ChildProcess[];

async function until(done: () => unknown, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await done()) return;
  throw new Error('timed out');
}
function server(name: string) {
  const s = createSoleServer({ socketPath: sock, onRequest: async () => name, onOwned: () => {}, retryMs: 50, settleMs: 100 });
  open.push(s);
  return s;
}
const ask = () => requestLead(sock, { token: 't', method: 'list_agents', params: {} }, 3000);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'smx-sole-'));
  prev = process.env.SESHMUX_CONFIG_DIR;
  process.env.SESHMUX_CONFIG_DIR = root;
  sock = path.join(root, 'lead.sock');
  [open, children] = [[], []];
  for (const reset of [_resetPlansForTest, _resetTasksForTest]) reset();
});
afterEach(async () => {
  for (const s of open) s.close();
  await Promise.all(children.map((c) => c.exitCode !== null || c.signalCode || new Promise((r) => (c.once('exit', r), c.kill('SIGKILL')))));
  for (const reset of [_resetPlansForTest, _resetTasksForTest]) reset();
  if (prev === undefined) delete process.env.SESHMUX_CONFIG_DIR;
  else process.env.SESHMUX_CONFIG_DIR = prev;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the server that may act', () => {
  it('is one, and another takes over as soon as it closes', async () => {
    const one = server('one');
    expect(one.whyNot()).toMatch(/still starting/);
    await until(() => !one.whyNot());
    const two = server('two');
    await until(() => two.whyNot() === OTHER);
    expect(await ask()).toBe('one');
    one.close();
    expect(one.whyNot()).toMatch(/stopping/);
    await until(() => !two.whyNot());
    expect(await ask()).toBe('two');
  });

  it('does nothing until the sessions of before are open again', async () => {
    let done!: () => void;
    let owned = 0;
    const one = createSoleServer({
      socketPath: sock, onRequest: async () => 'one', onOwned: () => void owned++, settleMs: 10, ready: new Promise<void>((r) => (done = r)),
    });
    open.push(one);
    // Listening. A named pipe on Windows is not a file, so connect to it.
    await until(() => new Promise((r) => {
      const probe = net.connect(ipcPath(sock), () => (probe.destroy(), r(true)));
      probe.on('error', () => r(false));
    }));
    const answer = ask(); // a lead that asks now waits for the answer
    await new Promise((r) => setTimeout(r, 200));
    expect([one.whyNot(), owned]).toEqual([expect.stringMatching(/still starting/), 0]);
    done();
    await until(() => !one.whyNot());
    expect([await answer, owned]).toEqual(['one', 1]);
  });

  it.skipIf(process.platform === 'win32')('is one, also when several find the socket file of a crashed server', async () => {
    const crashed = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    await new Promise((r) => crashed.once('exit', r));
    expect(existsSync(sock)).toBe(true);
    const all = ['a', 'b', 'c', 'd'].map(server);
    await until(() => all.some((s) => !s.whyNot()));
    for (const end = Date.now() + 800; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
      expect(all.filter((s) => !s.whyNot()).length).toBeLessThanOrEqual(1);
    }
  });

  it.skipIf(process.platform === 'win32')('stops acting when its socket was replaced, and leaves the new one alone', async () => {
    const one = server('one');
    await until(() => !one.whyNot());
    unlinkSync(sock);
    const two = server('two');
    await until(() => existsSync(sock));
    expect(one.whyNot()).toBe(OTHER);
    await until(() => !two.whyNot());
    one.close();
    expect(await ask()).toBe('two');
  });
});

it('a server that may not act starts no queued task, and reviews and merges nothing', async () => {
  const task = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude' } as never);
  await updateTask(task.id, { queued: true });
  const deps = { listLivePtys: async () => [], onChanged: () => {}, whyNot: () => OTHER };
  let asked = 0;
  await createStarter({ ...deps, resolveRepo: async () => (asked++, null) }).advance();
  expect(asked).toBe(0);
  expect((await listTasks())[0]).toMatchObject({ state: 'todo', queued: true });
  const reviewer = createReviewer({ ...deps, write: async () => {}, statusOf: () => 'idle' });
  const started = { ...task, dir: root, base: 'x', state: 'started' as const };
  await expect(reviewer.start(started)).rejects.toThrow(OTHER);
  await expect(reviewer.merge(started)).rejects.toThrow(OTHER);
});

it('two real servers start every agent once, and the second goes on when the first is killed', async () => {
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
  const agent = (key: string): PlanAgent => ({ key, role: 'builder', name: key, goal: key, checks: ['x'], owns: [`src/${key}`], after: [] });
  const model = { provider: 'claude' as const, model: 'm' };
  const spec = {
    why: 'w', models: { builder: model, reviewer: model }, reviewers: [], atOnce: 5, repairRounds: 1,
    checks: [{ id: 'a', name: 'a', proves: 'a', command: 'true' }], agents: [agent('a'), agent('b')],
  };
  await approvePlan('p', repo, { contract: 'Goal', branch: 'feature/x', spec }, { checkModel: async () => {} });
  writeFileSync(path.join(root, 'limit'), '1');

  const launch = (name: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../helpers/sole-server-child.ts', import.meta.url)), name, root, repo], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    return { child, said: (text: string) => out.includes(text) };
  };
  const log = () => (existsSync(path.join(root, 'log')) ? readFileSync(path.join(root, 'log'), 'utf8').trim().split('\n') : []);

  const one = launch('one');
  await until(() => one.said('owned') && log().length, 30_000); // two Node starts and some git, on a busy machine
  const two = launch('two');
  await until(() => two.said('up'), 30_000);
  await new Promise((r) => setTimeout(r, 1000)); // both tick about 50 times
  expect(log()).toEqual(['one a']);
  two.child.stdin!.write('pause\n');
  await until(() => two.said(OTHER));

  one.child.kill('SIGKILL');
  await until(() => two.said('owned'));
  writeFileSync(path.join(root, 'limit'), '2');
  await until(() => log().length > 1);
  await new Promise((r) => setTimeout(r, 300));
  expect(log()).toEqual(['one a', 'two b']);
  two.child.stdin!.write('pause\n');
  await until(() => two.said('paused'));
}, 90_000);
