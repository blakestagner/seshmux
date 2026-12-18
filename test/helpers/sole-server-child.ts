// One of two servers on the same config folder: the real lock, stores and run engine, with agents
// that only exist as a line in a log. Prints what happens, one JSON object per line.
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRunEngine } from '../../server/lib/run-engine';
import { activeRun } from '../../server/lib/runs';
import { createSoleServer } from '../../server/lib/sole-server';
import { listTasks, updateTask } from '../../server/lib/tasks';

const [name, root, repo] = process.argv.slice(2);
const say = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');

const engine = createRunEngine({
  resolveRepo: async () => repo,
  listLivePtys: async () => (await listTasks()).filter((t) => t.dir).map((t) => ({ ptyId: t.id, cwd: t.dir! })),
  statusOf: () => 'working',
  write: async () => {},
  leadPty: async () => null,
  agentLimit: async () => Number(readFileSync(path.join(root, 'limit'), 'utf8')),
  onChanged: () => {},
  whyNot: () => sole.whyNot(),
  startTask: async (id) => {
    appendFileSync(path.join(root, 'log'), `${name} ${(await listTasks()).find((t) => t.id === id)!.goal}\n`);
    await updateTask(id, { state: 'started', promptSent: true, dir: path.join(root, id) });
  },
});
const sole = createSoleServer({
  socketPath: path.join(process.env.SESHMUX_CONFIG_DIR!, 'lead.sock'),
  onRequest: async () => name,
  onOwned: async () => {
    if (!(await activeRun('p'))) await engine.startRun('p');
    say({ owned: true });
  },
  retryMs: 100,
  settleMs: 300,
});
setInterval(() => void engine.tick(), 20);
process.stdin.on('data', async () => {
  const run = await activeRun('p');
  await engine.pause(run!.id).then(() => say({ paused: true }), (e: Error) => say({ refused: e.message }));
});
say({ up: true });
