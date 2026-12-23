// What the user can tell a run to do (run-engine.ts). Runs are read through GET /api/tasks.
//
// POST /api/runs/:id/approve-commands { hash }     the run's commandsOffered, as the user read it
// POST /api/runs/:id/send-back-commands { reason }  the harness must change them, and they are offered again
// POST /api/runs/:id/answer { questionId, text }  the user's answer to a question
// POST /api/runs/:id/ask-change { text }         one more change in a run that is ready, in the user's own words
// POST /api/runs/:id/accept { reason, checkId }   accept one failed check as it is,
//                            { reason, defectId }  or one finding
// POST /api/runs/:id/accept-review { agent, commit, reason }  the open findings of an agent that is
//                            out of reviews, for the reviewed commit the user read. It is then merged.
// POST /api/runs/:id/retry                        one more repair round
// POST /api/runs/:id/{pause,resume,stop}
//
// The engine decides whether an action fits the run's state; its refusal is a 409.

import type { FastifyInstance } from 'fastify';
import { codeFor } from '../lib/route-errors';
import { clean } from '../lib/task-agents';

/** The part of the run engine the user reaches. Each throws a message meant for the user. */
export interface RunActions {
  approveCommands(id: string, hash: string): Promise<unknown>;
  sendBackCommands(id: string, reason: string): Promise<unknown>;
  answer(id: string, questionId: string, text: string): Promise<unknown>;
  askChange(id: string, text: string): Promise<unknown>;
  acceptFailure(id: string, reason: string, target: { checkId: string } | { defectId: string }): Promise<unknown>;
  acceptReview(id: string, agent: string, commit: string, reason: string): Promise<unknown>;
  oneMoreRound(id: string): Promise<unknown>;
  pause(id: string): Promise<unknown>;
  resume(id: string): Promise<unknown>;
  stop(id: string): Promise<unknown>;
}

export interface RunRouteDeps {
  engine: RunActions;
  onChanged?: () => void;
}

const TEXT_MAX = 4000;

class BadRequest extends Error {}

function text(v: unknown, missing: string): string {
  const out = typeof v === 'string' ? clean(v) : '';
  if (!out) throw new BadRequest(missing);
  if (out.length > TEXT_MAX) throw new BadRequest(`That is over ${TEXT_MAX} characters`);
  return out;
}

type Body = Record<string, unknown>;

export default async function runRoutes(f: FastifyInstance, { engine, onChanged }: RunRouteDeps) {
  const actions: Record<string, (id: string, body: Body) => Promise<unknown>> = {
    'approve-commands': async (id, { hash }) =>
      engine.approveCommands(id, text(hash, 'Open the commands and read them before approving')),
    'send-back-commands': async (id, { reason }) =>
      engine.sendBackCommands(id, text(reason, 'Say what must change in the commands')),
    answer: async (id, body) =>
      engine.answer(id, text(body.questionId, 'Which question is this for?'), text(body.text, 'Write an answer')),
    'ask-change': async (id, body) => engine.askChange(id, text(body.text, 'Say what must change')),
    accept: async (id, { reason, checkId, defectId }) => {
      // Without one, the engine would accept everything that is open.
      const which = 'Say which failed check or finding to accept, one at a time';
      if (checkId !== undefined && defectId !== undefined) throw new BadRequest(which);
      const target = checkId !== undefined ? { checkId: text(checkId, which) } : { defectId: text(defectId, which) };
      return engine.acceptFailure(id, text(reason, 'Say why this failure is acceptable'), target);
    },
    'accept-review': async (id, { agent, commit, reason }) =>
      engine.acceptReview(
        id,
        text(agent, 'Say which agent'),
        text(commit, 'Say which reviewed commit'),
        text(reason, 'Say why these findings are acceptable'),
      ),
    retry: (id) => engine.oneMoreRound(id),
    pause: (id) => engine.pause(id),
    resume: (id) => engine.resume(id),
    stop: (id) => engine.stop(id),
  };

  for (const [action, run] of Object.entries(actions)) {
    f.post<{ Params: { id: string }; Body: Body | null }>(`/api/runs/:id/${action}`, async (req, reply) => {
      try {
        await run(req.params.id, req.body ?? {});
      } catch (e) {
        return reply.code(e instanceof BadRequest ? 400 : codeFor(e, 409)).send({ error: (e as Error).message });
      }
      onChanged?.();
      return { ok: true };
    });
  }
}
