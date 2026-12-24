// Saved data that can't be read is not the caller's fault and often passes, so every route answers 503.

import type { FastifyReply, FastifyRequest } from 'fastify';
import { StoreReadError } from './json-store';

/** For a route that catches errors itself: 503 for unreadable saved data, else `code`. */
export const codeFor = <C extends number>(e: unknown, code: C): C | 503 => (e instanceof StoreReadError ? 503 : code);

/** For all others, set on the server. */
export function onRouteError(e: unknown, _req: FastifyRequest, reply: FastifyReply): void {
  if (e instanceof StoreReadError) reply.code(503).send({ error: e.message });
  else reply.send(e);
}
