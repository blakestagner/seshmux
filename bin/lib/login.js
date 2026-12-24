'use strict';
// Asks a running seshmux server for a one-time login link (server/lib/login-socket.ts).
const net = require('node:net');
const path = require('node:path');
const { ipcPath } = require('../../daemon/ipc');

/** Resolves a code, or null when no server answers there. */
function askCode(configDir, port) {
  return new Promise((resolve) => {
    const sock = net.connect(ipcPath(path.join(configDir, `login-${port}.sock`)));
    let buf = '';
    sock.setEncoding('utf8');
    sock.setTimeout(2000, () => sock.destroy());
    sock.on('connect', () => sock.write('login-code\n'));
    sock.on('data', (c) => (buf += c));
    sock.on('error', () => {});
    sock.on('close', () => resolve(/^[0-9a-f]{64}\n$/.test(buf) ? buf.trim() : null));
  });
}

/** `url` with a login code. Tries until `waitMs` has passed, for a server that is still starting. */
async function loginUrl(url, configDir, port, waitMs = 0) {
  const until = Date.now() + waitMs;
  for (;;) {
    const code = await askCode(configDir, port);
    if (code) return `${url}/login?k=${code}`;
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

module.exports = { loginUrl };
