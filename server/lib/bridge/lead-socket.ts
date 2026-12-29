// Transport for the lead agent's tools. Same shape as approval-socket.ts and wait-socket.ts:
// the mcp-bridge process has no web token, so it asks the web server over a local socket,
// one newline-delimited JSON request per connection.
//
//   request  (client → server): {v:1, token, method, params}
//   response (server → client): {result} or {error}

import { createServer, createConnection } from 'node:net';
import { listenWithStaleRecovery } from './socket-listen';
import { ipcPath } from '../ipc';

/** Raise it when decide_stage gets a field that the server counts on. A lead keeps the tools it was opened
 *  with, also when seshmux is updated meanwhile, and then it can't use the new field. */
export const LEAD_TOOLS = 1;

export interface LeadRequest {
  token: string;
  tools?: number; // the LEAD_TOOLS it was opened with. Missing = from before there was one
  method: 'propose_plan' | 'start_agent' | 'list_agents' | 'message_agent' | 'review_agent' | 'decide_stage' | 'save_notes';
  params: Record<string, unknown>;
}

const MAX_REQUEST = 256 * 1024;

export async function startLeadListener(opts: {
  socketPath: string;
  onRequest: (req: LeadRequest) => Promise<unknown>;
}): Promise<{ close(): Promise<void> }> {
  const server = createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', async (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > MAX_REQUEST) conn.destroy();
        return;
      }
      conn.removeAllListeners('data');
      let reply: { result?: unknown; error?: string };
      try {
        reply = { result: await opts.onRequest(JSON.parse(buf.slice(0, nl))) };
      } catch (e) {
        reply = { error: e instanceof Error ? e.message : String(e) };
      }
      conn.end(JSON.stringify(reply) + '\n');
    });
    conn.on('error', () => conn.destroy());
  });
  await listenWithStaleRecovery(server, opts.socketPath);
  return { close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** Rejects with the server's message, or a plain one when seshmux isn't there. */
export function requestLead(socketPath: string, req: LeadRequest, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(ipcPath(socketPath));
    let buf = '';
    const fail = (message: string) => {
      clearTimeout(timer);
      conn.destroy();
      reject(new Error(message)); // a no-op once settled
    };
    const timer = setTimeout(() => fail('seshmux did not answer in time'), timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify({ v: 1, ...req }) + '\n'));
    conn.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const reply = JSON.parse(buf.slice(0, nl)) as { result?: unknown; error?: string };
        if (reply.error) return fail(reply.error);
        clearTimeout(timer);
        conn.destroy();
        resolve(reply.result);
      } catch {
        fail('seshmux sent a reply that could not be read');
      }
    });
    conn.on('error', () => fail('seshmux is not running'));
    conn.on('close', () => fail('seshmux closed the connection'));
  });
}
