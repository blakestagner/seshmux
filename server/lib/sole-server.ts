// Two seshmux servers can run on one config folder, such as the installed one and a dev server.
// Only one may start agents, review, merge and run checks, or everything happens twice. That is
// the one that listens on lead.sock. A crash releases it, and the others keep trying to get it.

import { statSync } from 'node:fs';
import { startLeadListener, type LeadRequest } from './bridge/lead-socket';

const STARTING = 'seshmux is still starting. Try again in a moment.';
const OTHER = 'Another seshmux server is managing runs on this computer';

export interface SoleServer {
  /** Null while this server may act, otherwise why it may not. Asked again before every action. */
  whyNot(): string | null;
  close(): void;
}

export function createSoleServer(opts: {
  socketPath: string;
  onRequest: (req: LeadRequest) => Promise<unknown>;
  ready?: Promise<unknown>; // nothing may be done before this, such as reopening the sessions of before
  onOwned: () => void; // also when it takes over later
  retryMs?: number;
  settleMs?: number;
}): SoleServer {
  const { socketPath, retryMs = 2000, settleMs = 1000 } = opts;
  let held: { id: string; close(): Promise<void> } | null = null;
  let problem = STARTING;
  let closed = false;
  let logged = '';

  // A named pipe on Windows can't be replaced by another server, and it is not a file.
  const idNow = (): string => {
    if (process.platform === 'win32') return 'pipe';
    try {
      const { dev, ino } = statSync(socketPath);
      return `${dev}:${ino}`;
    } catch {
      return '';
    }
  };
  const later = () => {
    if (!closed) setTimeout(() => void attempt(), retryMs).unref();
  };

  function whyNot(): string | null {
    if (held && held.id !== idNow()) {
      // Not closed: closing would delete the file, which is the other server's now.
      held = null;
      problem = OTHER;
      later();
    }
    return held ? null : problem;
  }

  async function attempt(): Promise<void> {
    if (closed) return;
    let settled!: () => void;
    const ready = new Promise<void>((r) => (settled = r));
    try {
      const listener = await startLeadListener({
        socketPath,
        onRequest: async (req) => {
          await ready;
          const why = whyNot();
          if (why) throw new Error(why);
          return opts.onRequest(req);
        },
      });
      const id = idNow();
      // Two servers can find the same dead socket file, and the slower one then replaces the
      // socket of the faster one. After this wait it is clear which of them has it.
      await Promise.all([new Promise((r) => setTimeout(r, settleMs)), opts.ready?.catch(() => {})]);
      if (closed) {
        if (idNow() === id) void listener.close();
        return;
      }
      if (idNow() !== id) {
        problem = OTHER;
        return later();
      }
      held = { id, close: listener.close };
      opts.onOwned();
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException;
      problem = code === 'EADDRINUSE' ? OTHER : `Runs can't be managed here: ${message}`;
      if (problem !== logged) console.error('[seshmux] runs and lead agent tools:', problem);
      logged = problem;
      later();
    } finally {
      settled();
    }
  }

  void attempt();
  return {
    whyNot,
    /** Lets another server take over at once. Open requests may still finish. */
    close() {
      if (!whyNot()) void held!.close();
      closed = true;
      held = null;
      problem = 'This seshmux server is stopping';
    },
  };
}
