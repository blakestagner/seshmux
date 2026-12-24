// The lead agent's tools, through the real socket and MCP server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../../server/daemon-client';
import { LEAD_TOOLS, startLeadListener, requestLead, type LeadRequest } from '../../server/lib/bridge/lead-socket';
import { createLeadTools, MAX_WORKERS } from '../../server/lib/lead-tools';
import { approvePlan } from '../../server/lib/plans';
import { saveLead } from '../../server/lib/leads';
import type { RunSpec } from '../../server/lib/run-spec';
import type { Run, StageDecision } from '../../server/lib/runs';
import { addTask, listTasks, removeTask, updateTask } from '../../server/lib/tasks';
import { parseTask } from '../../server/routes/tasks';

let status: 'working' | 'idle' | 'waiting';
let written: string[];
let reviewed: string[];
const repo = join(configDir(), 'repo');
let run: Run | null;
let decided: StageDecision[];
let tooOld: string[];
let close: () => Promise<void>;
const live = [{ ptyId: 'a', cwd: '/wt' }];
const sock = () => join(configDir(), 'lead.sock');
const call = (method: LeadRequest['method'], params = {}, token = 'tok', tools: number | undefined = LEAD_TOOLS) =>
  requestLead(sock(), { token, tools, method, params }, 5000) as Promise<any>;

beforeEach(async () => {
  for (const t of await listTasks()) await removeTask(t.id);
  await saveLead({ token: 'tok', projectId: 'p', sessionId: 's' });
  status = 'idle';
  written = [];
  reviewed = [];
  run = null;
  decided = [];
  tooOld = [];
  const onRequest = createLeadTools({
    listLivePtys: async () => live,
    write: async (_p, d) => void written.push(d),
    statusOf: () => status,
    lastMessage: async () => 'All done',
    parseTask: (b) => parseTask(b, async (id) => ['claude', 'codex'].includes(id)),
    onChanged: () => {},
    resolveRepo: async () => repo,
    review: async (t) => void reviewed.push(t.id),
    reviewing: () => undefined,
    activeRun: async () => run,
    decide: async (_p, d) => void decided.push(d),
    leadTooOld: async (p) => void tooOld.push(p),
    pollMs: 5,
  });
  ({ close } = await startLeadListener({ socketPath: sock(), onRequest }));
});
afterEach(() => close());

/** One foundation and one builder. Fresh on every call, so a test can change it. */
const spec = (): RunSpec => ({
  why: 'two parts',
  models: {
    foundation: { provider: 'claude', model: 'haiku' },
    builder: { provider: 'claude', model: 'haiku' },
    reviewer: { provider: 'claude', model: 'sonnet' },
  },
  checks: [{ id: 'ok', name: 'works', proves: 'it works', command: 'npm test' }],
  agents: [
    { key: 'base', role: 'foundation', name: 'Base', goal: 'g', checks: [], owns: ['src/base'], after: [] },
    { key: 'api', role: 'builder', name: 'Api', goal: 'g', checks: [], owns: ['src/api'], after: [] },
  ],
  reviewers: [],
  atOnce: 2,
  repairRounds: 2,
});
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
  it('an agent is of the lead’s own kind unless it asks for another', async () => {
    const kind = async (params: object) => {
      const { id } = await call('start_agent', { goal: 'x', ...params });
      return (await listTasks()).find((t) => t.id === id)!.provider;
    };
    expect(await kind({})).toBe('claude'); // a lead saved before its provider was recorded
    await saveLead({ token: 'tok', projectId: 'p', sessionId: 's', provider: 'codex' });
    expect(await kind({})).toBe('codex');
    expect(await kind({ agent: 'claude' })).toBe('claude');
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
  it('hears which scripts of the project its plan does not run', async () => {
    await mkdir(repo, { recursive: true });
    const propose = (command: string) =>
      call('propose_plan', { contract: 'Goal: x', shared_branch: 'feature/s', spec: { ...spec(), checks: [{ ...spec().checks[0], command }] } });
    const file = join(repo, 'package.json');
    try {
      await writeFile(file, JSON.stringify({ scripts: { build: 'next build', test: 'vitest run' } }));
      expect(await propose('npm test')).toMatch(/^Saved[\s\S]*these scripts of the project: npm run build\. /);
      expect(await propose('npm test && npm run build')).not.toMatch(/scripts of the project/);
    } finally {
      await rm(file);
    }
    expect(await propose('npm test')).not.toMatch(/scripts of the project/); // nothing is known
    await call('propose_plan', { contract: 'Goal: x', spec: null });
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
    await call('message_agent', { id, message: '!go on\u0003' });
    expect(written).toEqual(['\u001b[200~Message from the lead agent:\n\n!go on\u001b[201~', '\r']);
    for (const s of ['waiting', 'working'] as const) {
      status = s;
      await expect(call('message_agent', { id, message: 'yes' })).rejects.toThrow(/only take a message while idle/);
    }
    status = 'idle';
    await removeTask(id);
    const theirs = await started(false);
    await expect(call('message_agent', { id: theirs, message: 'hi' })).rejects.toThrow(/user started/);

    // Only the engine talks to the agents of an active run.
    status = 'idle';
    written = [];
    const inRun = await started(true);
    await updateTask(inRun, { runId: 'r' });
    run = { id: 'r' } as Run;
    await expect(call('message_agent', { id: inRun, message: 'hi' })).rejects.toThrow(/part of the run.*decide_stage/);
    expect(written).toEqual([]);
    run = null;
    await call('message_agent', { id: inRun, message: 'hi' });
    expect(written).toHaveLength(2);
    expect(written).toHaveLength(2);
  });

  describe('during a run', () => {
    let api: string;
    beforeEach(async () => {
      ({ id: api } = await addTask({ projectId: 'p', goal: 'g', checks: [], provider: 'claude', owns: ['src/api'], runId: 'r', role: 'builder' }));
      run = {
        id: 'r', projectId: 'p', spec: spec(), taskIds: { api }, stage: 'build', status: 'lead', round: 1, asking: [],
        defects: [
          { id: 'd1', check: 'ok', location: 'a', expected: 'b', actual: 'c', owner: 'api', kind: 'other' },
          { id: 'd2', check: 'ok', location: 'z', expected: 'b', actual: 'c', owner: 'api', kind: 'other', accepted: { by: 'lead', reason: 'x' } },
        ],
        questions: [{ id: 'q', text: 'which?', options: [], recommendation: 'a' }],
      } as unknown as Run;
    });

    it('an extra agent joins it as a builder on the plan’s model, whatever the lead asked for', async () => {
      const { id } = await call('start_agent', { goal: 'more', files: ['src/more'], agent: 'codex' });
      expect((await listTasks()).find((t) => t.id === id)).toMatchObject({
        runId: 'r', role: 'builder', provider: 'claude', model: 'haiku', state: 'todo',
      });
      run!.taskIds[id] = id; // how the engine keeps extra agents
      await expect(call('start_agent', { goal: 'x', files: ['src/more/a.ts'] })).rejects.toThrow(/not finished/);
    });

    it('a lead from before an update decides nothing, and the user is told', async () => {
      const old = requestLead(sock(), { token: 'tok', method: 'decide_stage', params: { proceed: true } }, 5000);
      await expect(old).rejects.toThrow(/opened before seshmux was updated[^]*close this lead, reopen it/);
      await expect(call('decide_stage', { proceed: true }, 'tok', LEAD_TOOLS - 1)).rejects.toThrow(/updated/);
      expect([decided, tooOld]).toEqual([[], ['p', 'p']]);
      await call('decide_stage', { proceed: true });
      expect(decided).toHaveLength(1);
      await call('list_agents', {}, 'tok', 0); // the rest still works
    });

    it('files of the run stay with their owner until it is ready, and the refusal says what to do instead', async () => {
      await updateTask(api, { state: 'done' });
      const start = (path = 'SRC/api/x.ts') => call('start_agent', { goal: 'x', files: [path] });
      await expect(start()).rejects.toThrow(/belongs to[^]*proceed false, sendTo "api"/);
      run!.stage = 'review';
      await expect(start()).rejects.toThrow(/belongs to[^]*in fix in decide_stage, with agent "api"/);
      run!.asking = ['api'];
      await expect(start()).rejects.toThrow(/sendTo "api"/);
      Object.assign(run!, { status: 'running', asking: [] });
      await expect(start()).rejects.toThrow(/asks you to call decide_stage when/);
      const { id } = await start('src/nobody.ts'); // owned by nobody, so nobody can be asked to change it
      await updateTask(id, { state: 'done' });
      await expect(start('src/nobody.ts')).rejects.toThrow(new RegExp(`belongs to agent ${id} in this run`));
      Object.assign(run!, { status: 'ready', stage: 'ready' });
      await start();
      await start('src/nobody.ts');
    });

    it('it may not take files of an unfinished agent, or ever of the foundation', async () => {
      for (const path of ['src/api/x.ts', 'SRC/API', 'src//api', 'src/./api', 'src']) {
        await expect(call('start_agent', { goal: 'x', files: [path], after: [api] }), path).rejects.toThrow(/belongs to/);
      }
      await updateTask(api, { state: 'done' });
      run!.status = 'ready';
      await call('start_agent', { goal: 'x', files: ['src/api/x.ts'] });
      await expect(call('start_agent', { goal: 'x', files: ['src/base/x.ts'] })).rejects.toThrow(/foundation/);
    });

    it('list_agents shows where the run is, for a lead that was closed', async () => {
      const { run: shown, agents } = await call('list_agents');
      expect(shown).toMatchObject({ stage: 'build', status: expect.stringMatching(/decide_stage/), questions: [{ id: 'q' }] });
      expect(shown.openDefects.map((d: { id: string }) => d.id)).toEqual(['d1']);
      expect(agents).toMatchObject([{ id: api, key: 'api' }]);
      const waiting = call('list_agents', { waitSec: 4 });
      run!.stage = 'integrate';
      expect((await waiting).run.stage).toBe('integrate');
    });

    it('decide_stage reaches the engine cleaned and complete; a bad one is refused with the field', async () => {
      await call('decide_stage', { proceed: true, accept: [{ defectId: 'd1', reason: 'fine\u0003' }], sendTo: 'form\u0003' });
      expect(decided).toEqual([
        { proceed: true, answers: [], accept: [{ defectId: 'd1', reason: 'fine' }], forUser: [], instructions: '', sendTo: 'form' },
      ]);
      await expect(call('decide_stage', { proceed: 'yes' })).rejects.toThrow(/proceed/);
      await expect(call('decide_stage', { proceed: true, accept: [{ defectId: 'd1', reason: ' ' }] })).rejects.toThrow(/accept\.0\.reason/);
      expect(decided).toHaveLength(1);
    });
  });

  it('a plan with agents is proposed with them, and a bad model names the ones to choose from', async () => {
    const plan = { contract: 'Goal: agents', shared_branch: 'feature/a' };
    expect(await call('propose_plan', { ...plan, spec: spec() })).toMatch(/must read and approve/);
    const bad = spec();
    bad.models.builder.model = 'nope';
    await expect(call('propose_plan', { ...plan, spec: bad })).rejects.toThrow(/builder model.*haiku, sonnet/);
    await call('propose_plan', { contract: 'Goal: x', spec: null });
  });
});
