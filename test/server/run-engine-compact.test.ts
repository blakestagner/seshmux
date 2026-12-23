// A lead with a long conversation is told to make it smaller before the engine asks it something.
import { describe, expect, it } from 'vitest';
import { leadContext, saveLead } from '../../server/lib/leads';
import { ClaudeProvider } from '../../server/lib/providers/claude';
import type { AgentProvider } from '../../server/lib/providers/types';
import { LEAD_COMPACT_AT } from '../../server/lib/run-engine';
import { approve, build, drive, reaches, rig, run } from '../helpers/run-rig';

const COMMAND = new ClaudeProvider().compactCommand;
const toLead = () => rig.told.filter((t) => t.to === 'lead').map((t) => t.text);
const compacts = () => toLead().filter((t) => t.includes('/compact'));

let tokens = 0;
const leadCtx = async () => ({ tokens, command: COMMAND });

/** A run that waits for its lead, which is busy, so nothing was typed yet. */
async function toQuestion(size: number) {
  tokens = size;
  const answer = rig.lead!;
  // The fake lead answers whatever is typed. A real one only summarises on /compact.
  rig.lead = (r) => (rig.told.at(-1)!.text.includes('/compact') ? null : answer(r));
  rig.status.lead = 'working';
  const { engine } = build({ leadContext: leadCtx });
  await approve();
  await engine.startRun('p');
  await drive(engine, reaches('lead'));
  expect(toLead()).toEqual([]);
  rig.status.lead = 'idle';
}

/** An engine that waits long for an idle lead, as after a server restart: only the saved run is left. */
const patient = () => build({ leadContext: leadCtx, quietMs: 60_000 }).engine;
async function step(engine: ReturnType<typeof patient>) {
  await engine.tick();
  await engine.settled();
  await Promise.all(rig.pending);
}

describe('a lead with a long conversation', () => {
  it('makes it smaller first, and is asked once that is done', async () => {
    await toQuestion(LEAD_COMPACT_AT + 1);
    const engine = patient();
    await step(engine);
    expect(toLead()).toHaveLength(1);
    expect(compacts()).toHaveLength(1);
    expect((await run()).note).toContain('making its conversation smaller');

    rig.status.lead = 'working';
    await step(engine);
    rig.status.lead = 'idle'; // not proof by itself: the size is as before
    await step(engine);
    expect(toLead()).toHaveLength(1);

    tokens = 20_000;
    rig.status.lead = 'working'; // smaller, but still busy: nothing is typed
    await step(engine);
    expect(toLead()).toHaveLength(1);

    rig.status.lead = 'idle';
    await step(engine);
    expect(toLead()).toHaveLength(2);
    expect(compacts()).toHaveLength(1);
    await drive(engine, reaches('ready'));
  });

  it('is not told twice after a restart, and the question is not lost', async () => {
    await toQuestion(200_000);
    await step(patient());
    const again = patient();
    await step(again);
    expect(toLead()).toHaveLength(1);
    tokens = 20_000;
    await step(again);
    expect(toLead()).toHaveLength(2);
    expect(compacts()).toHaveLength(1);
  });

  it('is asked all the same when the size never gets smaller', async () => {
    await toQuestion(200_000);
    const { engine } = build({ leadContext: leadCtx }); // quietMs 0: idle for long enough at once
    await drive(engine, reaches('ready'));
    expect(toLead()[0]).toContain('/compact');
    expect(toLead()[1]).not.toContain('/compact');
    expect(compacts()).toHaveLength(toLead().length / 2); // once for each question
  });

  it.each([
    ['is short', () => Promise.resolve({ tokens: LEAD_COMPACT_AT, command: '/compact' })],
    ['can not be told', () => Promise.resolve(null)],
    ['can not be read', () => Promise.reject(new Error('no file'))],
  ])('is asked at once when its conversation %s', async (_, context) => {
    const { engine } = build({ leadContext: context });
    await approve();
    await engine.startRun('p');
    await drive(engine, reaches('ready'));
    expect(toLead().length).toBeGreaterThan(0);
    expect(compacts()).toEqual([]);
  });
});

describe('the size of the lead conversation', () => {
  const provider = (over: Partial<AgentProvider>) =>
    async () => [{ id: 'claude', commands: {}, readCtx: async () => ({ tokens: 5, window: 10, pct: 50, model: 'm' }), ...over } as AgentProvider];

  it('comes from the provider of the lead, if that can make it smaller', async () => {
    await saveLead({ token: 't', projectId: 'p', sessionId: 's', provider: 'claude' });
    expect(await leadContext('p', provider({ compactCommand: '/c' }))).toEqual({ tokens: 5, command: '/c' });
    expect(await leadContext('p', provider({}))).toBeNull();
    expect(await leadContext('p', provider({ compactCommand: '/c', readCtx: async () => null }))).toBeNull();
    expect(await leadContext('other', provider({ compactCommand: '/c' }))).toBeNull();
  });

  it('types a command that does not look like a question on screen', () => {
    expect(new ClaudeProvider().needsInputPatterns.filter((re) => re.test(COMMAND))).toEqual([]);
  });
});
