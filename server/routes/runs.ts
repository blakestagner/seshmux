// What the user can tell a run to do (run-engine.ts). Runs are read through GET /api/tasks.
//
// POST /api/runs/:id/approve-commands { shown }   shown = the fingerprint of the commands the user read
// POST /api/runs/:id/answer { questionId, text }  the user's answer to a question
// POST /api/runs/:id/accept { reason }            accept what still fails
// POST /api/runs/:id/retry                        one more repair round
// POST /api/runs/:id/{pause,resume,stop}
//
// The engine decides whether an action fits the run's state; its refusal is a 409.

import type { FastifyInstance } from 'fastify';
import { clean } from '../lib/task-agents';

/** The part of the run engine the user reaches. Each throws a message meant for the user. */
export interface RunActions {
  approveCommands(id: string, shown: string): Promise<unknown>;
  answer(id: string, questionId: string, text: string): Promise<unknown>;
  acceptFailure(id: string, reason: string): Promise<unknown>;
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
    'approve-commands': async (id, { shown }) =>
      engine.approveCommands(id, text(shown, 'Open the commands and read them before approving')),
    answer: async (id, body) =>
      engine.answer(id, text(body.questionId, 'Which question is this for?'), text(body.text, 'Write an answer')),
    accept: async (id, { reason }) => engine.acceptFailure(id, text(reason, 'Say why this failure is acceptable')),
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
        return reply.code(e instanceof BadRequest ? 400 : 409).send({ error: (e as Error).message });
      }
      onChanged?.();
      return { ok: true };
    });
  }
}
