// The lead agent's tools, through the real socket and MCP server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../../server/daemon-client';
import { startLeadListener, requestLead, type LeadRequest } from '../../server/lib/bridge/lead-socket';
import { createLeadTools, MAX_WORKERS } from '../../server/lib/lead-tools';
import { approvePlan } from '../../server/lib/plans';
import { saveLead } from '../../server/lib/leads';
import { addTask, listTasks, removeTask, updateTask } from '../../server/lib/tasks';
import { parseTask } from '../../server/routes/tasks';

let status: 'working' | 'idle' | 'waiting';
let written: string[];
let reviewed: string[];
const repo = join(configDir(), 'repo');
let close: () => Promise<void>;
const live = [{ ptyId: 'a', cwd: '/wt' }];
const sock = () => join(configDir(), 'lead.sock');
const call = (method: LeadRequest['method'], params = {}, token = 'tok') =>
  requestLead(sock(), { token, method, params }, 5000) as Promise<any>;

beforeEach(async () => {
  for (const t of await listTasks()) await removeTask(t.id);
  await saveLead({ token: 'tok', projectId: 'p', sessionId: 's' });
  status = 'idle';
  written = [];
  reviewed = [];
  const onRequest = createLeadTools({
    listLivePtys: async () => live,
    write: async (_p, d) => void written.push(d),
    statusOf: () => status,
    lastMessage: async () => 'All done',
    parseTask: (b) => parseTask(b, async (id) => id === 'claude'),
    onChanged: () => {},
    resolveRepo: async () => repo,
    review: async (t) => void reviewed.push(t.id),
    reviewing: () => undefined,
    pollMs: 5,
  });
  ({ close } = await startLeadListener({ socketPath: sock(), onRequest }));
});
afterEach(() => close());

const started = async (fromLead: boolean) => {
  const t = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', fromLead });
  await updateTask(t.id, { state: 'started', dir: '/wt', promptSent: true });
  return t.id;
};

describe('lead tools', () => {
  it('start_agent only saves a task: the user starts it', async () => {
    const { id } = await call('start_agent', { goal: 'Fix it', checks: ['tests pass'] });
    expect(await listTasks()).toMatchObject([{ id, state: 'todo', fromLead: true, checks: [{ text: 'tests pass' }] }]);
    await expect(call('start_agent', { goal: ' ' })).rejects.toThrow('A task needs a goal');
  });
  it('two agents never own the same file until the first is merged', async () => {
    const { id } = await call('start_agent', { goal: 'a', files: ['./src/api/'] });
    for (const path of ['src', 'src/api', 'src\\api\\x.ts']) {
      await expect(call('start_agent', { goal: 'b', files: [path] })).rejects.toThrow(/already owns/);
    }
    await call('start_agent', { goal: 'b', files: ['src/api2'] });
    for (const path of ['../x', '/etc', 'C:/x', 'src/*.ts', '.']) {
      await expect(call('start_agent', { goal: 'c', files: [path] })).rejects.toThrow(/inside the project/);
    }
    const next = await call('start_agent', { goal: 'later', files: ['src/api/x.ts'], after: [id] });
    await removeTask(next.id);
    await expect(call('start_agent', { goal: 'b', after: ['nope'] })).rejects.toThrow(/no task/);
    await updateTask(id, { state: 'done' });
    await call('start_agent', { goal: 'b', files: ['src/api/x.ts'] });
  });
  it('its plan is only a proposal, and a wait ends when the user approves it', async () => {
    await mkdir(repo, { recursive: true });
    expect(await call('propose_plan', { contract: 'Goal: x' })).toMatch(/must read and approve/);
    expect((await call('list_agents')).plan.status).toMatch(/waiting/);
    const waiting = call('list_agents', { waitSec: 4 });
    await approvePlan('p', repo, { contract: 'Goal: x' });
    expect((await waiting).plan.status).toBe('approved');
  });
  it('can have only its own agents reviewed', async () => {
    const id = await started(true);
    await call('review_agent', { id });
    expect(reviewed).toEqual([id]);
    await removeTask(id);
    await expect(call('review_agent', { id: await started(false) })).rejects.toThrow(/user started/);
  });
  it('limits how many agents it can have open', async () => {
    for (let i = 0; i < MAX_WORKERS; i++) await call('start_agent', { goal: 'x' });
    await expect(call('start_agent', { goal: 'x' })).rejects.toThrow(/limit/);
  });
  it('a stranger, or a lead that was replaced, gets nothing', async () => {
    await expect(call('list_agents', {}, 'other')).rejects.toThrow(/no longer the lead/);
    await saveLead({ token: 'new', projectId: 'p', sessionId: 's2' });
    await expect(call('list_agents')).rejects.toThrow(/no longer the lead/);
    expect(await call('list_agents', {}, 'new')).toMatchObject({ agents: [] });
  });
  it('sees only its own project', async () => {
    await addTask({ projectId: 'other', goal: 'secret', checks: [], provider: 'claude' });
    const id = await started(false);
    const { agents } = await call('list_agents');
    expect(agents).toMatchObject([{ id, startedBy: 'the user', lastMessage: 'All done' }]);
  });
  it('waitSec returns once something changes', async () => {
    const id = await started(true);
    await call('list_agents');
    const waiting = call('list_agents', { waitSec: 4 });
    setTimeout(() => (status = 'working'), 50);
    expect(await waiting).toMatchObject({ agents: [{ id, status: 'working' }] });
  });
  it('messages only its own agents, and only while they are idle', async () => {
    const id = await started(true);
    await call('message_agent', { id, message: 'go on\u0003' });
    expect(written).toEqual(['\u001b[200~go on\u001b[201~', '\r']);
    for (const s of ['waiting', 'working'] as const) {
      status = s;
      await expect(call('message_agent', { id, message: 'yes' })).rejects.toThrow(/only take a message while idle/);
    }
    status = 'idle';
    await removeTask(id);
    const theirs = await started(false);
    await expect(call('message_agent', { id: theirs, message: 'hi' })).rejects.toThrow(/user started/);
    expect(written).toHaveLength(2);
  });
});
