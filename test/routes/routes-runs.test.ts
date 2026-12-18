// /api/runs/:id/<action>: what the user can tell a run to do. The engine is a fake.
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import runRoutes, { type RunActions } from '../../server/routes/runs';

function app(over: Partial<RunActions> = {}) {
  const ok = () => vi.fn(async () => {});
  const engine = {
    approveCommands: ok(), sendBackCommands: ok(), answer: ok(), askChange: ok(), acceptFailure: ok(), acceptReview: ok(), oneMoreRound: ok(), pause: ok(), resume: ok(), stop: ok(), ...over,
  };
  const onChanged = vi.fn();
  const f = Fastify();
  f.register(runRoutes, { engine, onChanged });
  const post = async (action: string, payload?: object) => {
    const r = await f.inject({ method: 'POST', url: `/api/runs/r1/${action}`, payload });
    return { code: r.statusCode, body: r.json() };
  };
  return { engine, onChanged, post };
}

describe('/api/runs/:id', () => {
  it('passes each action to the engine and reports the change', async () => {
    const { engine, onChanged, post } = app();
    expect(await post('approve-commands', { hash: 'abc' })).toEqual({ code: 200, body: { ok: true } });
    await post('send-back-commands', { reason: ' too slow ' });
    expect(engine.sendBackCommands).toHaveBeenCalledWith('r1', 'too slow');
    await post('answer', { questionId: 'q1', text: ' keep them ' });
    await post('ask-change', { text: ' one more thing ' });
    expect(engine.askChange).toHaveBeenCalledWith('r1', 'one more thing');
    await post('accept', { reason: ' known issue ', checkId: 'c1' });
    await post('accept', { reason: 'fine', defectId: 'd1' });
    await post('accept-review', { agent: 'form', commit: 'abc', reason: ' fine ' });
    expect(engine.acceptReview).toHaveBeenCalledWith('r1', 'form', 'abc', 'fine');
    for (const missing of ['agent', 'commit', 'reason']) {
      expect((await post('accept-review', { agent: 'form', commit: 'abc', reason: 'fine', [missing]: '' })).code).toBe(400);
    }
    for (const action of ['retry', 'pause', 'resume', 'stop']) expect((await post(action)).code).toBe(200);
    expect(engine.approveCommands).toHaveBeenCalledWith('r1', 'abc');
    expect(engine.answer).toHaveBeenCalledWith('r1', 'q1', 'keep them');
    expect(engine.acceptFailure).toHaveBeenNthCalledWith(1, 'r1', 'known issue', { checkId: 'c1' });
    expect(engine.acceptFailure).toHaveBeenNthCalledWith(2, 'r1', 'fine', { defectId: 'd1' });
    for (const fn of [engine.oneMoreRound, engine.pause, engine.resume, engine.stop]) {
      expect(fn).toHaveBeenCalledExactlyOnceWith('r1');
    }
    expect(onChanged).toHaveBeenCalledTimes(11);
  });

  it("answers a wrong state with 409 and the engine's words", async () => {
    const { onChanged, post } = app({
      pause: async () => {
        throw new Error('This run is already stopped');
      },
    });
    expect(await post('pause')).toEqual({ code: 409, body: { error: 'This run is already stopped' } });
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('never approves commands, accepts a failure or answers without saying what', async () => {
    const { engine, post } = app();
    const bad: [string, object?][] = [
      ['approve-commands'], ['approve-commands', { hash: '' }], ['send-back-commands'], ['send-back-commands', { reason: ' ' }], ['accept'], ['accept', { reason: '  ', checkId: 'c1' }],
      ['accept', { reason: 'fine' }], ['accept', { reason: 'fine', checkId: '' }], ['accept', { reason: 'fine', checkId: 'c', defectId: 'd' }],
      ['accept', { reason: 'x'.repeat(4001), checkId: 'c1' }], ['answer', { questionId: 'q1' }], ['answer', { text: 'yes' }], ['ask-change'],
    ];
    for (const [action, body] of bad) {
      const r = await post(action, body);
      expect(r.code).toBe(400);
      expect(r.body.error).toBeTruthy();
    }
    expect(engine.approveCommands).not.toHaveBeenCalled();
    expect(engine.sendBackCommands).not.toHaveBeenCalled();
    expect(engine.acceptFailure).not.toHaveBeenCalled();
    expect(engine.answer).not.toHaveBeenCalled();
    expect((await post('delete')).code).toBe(404);
  });
});
