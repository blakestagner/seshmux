// Hands out one-time login codes to `seshmux` itself (bin/lib/login.js), so that it can open a
// signed-in browser. A unix socket in the config dir, mode 0600. On Windows a named pipe, where
// 0600 means nothing: its default access list lets only this user, administrators and the system
// write to it. Any program of the same user can ask here, also an agent. That is the limit of this
// protection, so every code that is handed out is logged, and open pages are told of every sign-in.

import { createServer } from 'node:net';
import { join } from 'node:path';
import { listenWithStaleRecovery } from './bridge/socket-listen';

export const loginSocketPath = (configDir: string, port: number) => join(configDir, `login-${port}.sock`);

export async function startLoginListener(socketPath: string, newCode: () => string): Promise<{ close(): Promise<void> }> {
  const server = createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > 1024) conn.destroy();
        return;
      }
      conn.removeAllListeners('data');
      if (buf.slice(0, nl) !== 'login-code') return void conn.destroy();
      console.log('[seshmux] login code handed out');
      conn.end(newCode() + '\n');
    });
    conn.on('error', () => conn.destroy());
  });
  await listenWithStaleRecovery(server, socketPath);
  return { close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
