import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error no type declarations
import WebSocket from 'ws';
import { guardWeb } from '../../server/lib/web-guard';
import { CODE_TTL_MS, SESSION_TTL_MS, createWebLogin, type WebLogin } from '../../server/lib/web-login';
import { loginSocketPath, startLoginListener } from '../../server/lib/login-socket';
import { loginUrl } from '../../bin/lib/login.js';

const PORT = 4990;
const host = `127.0.0.1:${PORT}`;
let app: FastifyInstance;
let login: WebLogin;
let dir: string;
let clock: number;
let signIns: number[];

async function start(port = PORT) {
  login = await createWebLogin({ port, file: join(dir, `web-sessions-${port}.json`), now: () => clock });
  app = Fastify();
  await app.register(import('@fastify/websocket'));
  guardWeb(app, { port, login, command: 'seshmux login', onSignIn: (at) => signIns.push(at) });
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/x', async () => ({ ok: true }));
  app.post('/api/x', async () => ({ ok: true }));
  app.get('/ws/x', { websocket: true }, (s) => s.send('hi'));
  app.setNotFoundHandler((_req, reply) => reply.send('APP SHELL'));
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'smxl-'));
  clock = Date.now();
  signIns = [];
  await start();
});
afterEach(() => app.close());

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ url, headers: { host, ...headers } });
async function signIn() {
  const res = await get(`/login?k=${login.newCode()}`);
  const set = String(res.headers['set-cookie']);
  return { res, set, cookie: set.split(';')[0], 'x-seshmux-token': /'seshmux-key','(\w+)'/.exec(res.body)![1] };
}

describe('signing in', () => {
  it('works once, and sets a strict HttpOnly cookie', async () => {
    const code = login.newCode();
    const res = await get(`/login?k=${code}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toMatch(/^seshmux_s_4990=\w{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    expect(res.headers['cache-control']).toBe('no-store');
    const again = await get(`/login?k=${code}`);
    expect(again.statusCode).toBe(401);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(signIns).toHaveLength(1);
  });

  it('refuses two uses at the same time, an old code, a wrong one and a foreign Host', async () => {
    const code = login.newCode();
    const both = await Promise.all([get(`/login?k=${code}`), get(`/login?k=${code}`)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const old = login.newCode();
    clock += CODE_TTL_MS;
    expect((await get(`/login?k=${old}`)).statusCode).toBe(401);
    expect((await get('/login?k=nope')).statusCode).toBe(401);
    expect((await get('/login')).statusCode).toBe(401);
    expect((await get(`/login?k=${login.newCode()}`, { host: 'evil.example.com' })).statusCode).toBe(403);
    expect(signIns).toHaveLength(1);
  });

  it('is not used up by a HEAD request', async () => {
    const code = login.newCode();
    await app.inject({ method: 'HEAD', url: `/login?k=${code}`, headers: { host } });
    expect((await get(`/login?k=${code}`)).statusCode).toBe(200);
  });
});

describe('pages', () => {
  it('shows the app only with the cookie, and never a secret', async () => {
    const out = await get('/');
    expect(out.statusCode).toBe(401);
    expect(out.body).toContain('not signed in');
    expect(out.body).not.toContain('APP SHELL');
    expect(out.body).not.toMatch(/\w{64}/);
    const { cookie } = await signIn();
    expect((await get('/', { cookie })).body).toBe('APP SHELL');
    expect((await get('/', { cookie: cookie.replace('4990', '4700') })).statusCode).toBe(401);
    expect((await get('/_next/static/a.js')).statusCode).toBe(200);
  });
});

describe('the API', () => {
  it('needs the cookie and the page key of the same sign-in', async () => {
    const { cookie, 'x-seshmux-token': key } = await signIn();
    const other = await signIn();
    const status = async (headers: Record<string, string>) => (await get('/api/x', headers)).statusCode;
    expect(await status({ cookie, 'x-seshmux-token': key })).toBe(200);
    expect(await status({ cookie: `${cookie.split('=')[0]}=junk; a=b; ${cookie}`, 'x-seshmux-token': key })).toBe(200);
    expect(await status({})).toBe(401);
    expect(await status({ cookie })).toBe(401);
    expect(await status({ 'x-seshmux-token': key })).toBe(401);
    expect(await status({ cookie, 'x-seshmux-token': other['x-seshmux-token'] })).toBe(401);
    clock += SESSION_TTL_MS;
    expect(await status({ cookie, 'x-seshmux-token': key })).toBe(401);
  });

  it('still checks Host and Origin', async () => {
    const { cookie, 'x-seshmux-token': key } = await signIn();
    const auth = { cookie, 'x-seshmux-token': key };
    const post = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'POST', url: '/api/x', headers: { host, ...auth, ...headers } })).statusCode;
    expect(await post({})).toBe(403);
    expect(await post({ origin: 'http://127.0.0.1:3000' })).toBe(403);
    expect(await post({ origin: `http://${host}` })).toBe(200);
    expect((await get('/api/x', { ...auth, host: 'evil.example.com' })).statusCode).toBe(403);
  });

  it('can not be reached with an encoded path, and leaves health open', async () => {
    const { cookie } = await signIn();
    expect((await get('/%61pi/x')).statusCode).toBe(401);
    expect((await get('/%61pi/x', { cookie })).statusCode).toBe(401);
    expect((await get('/api/none', { cookie })).statusCode).toBe(401);
    expect((await get('/api/health')).statusCode).toBe(200);
  });
});

it('a websocket needs cookie, key and Origin', async () => {
  const { cookie, 'x-seshmux-token': key } = await signIn();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as { port: number };
  const open = (query: string, headers: Record<string, string>) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/x${query}`, { headers });
      ws.on('open', () => (ws.terminate(), resolve(101)));
      ws.on('unexpected-response', (_: unknown, res: { statusCode: number }) => (ws.terminate(), resolve(res.statusCode)));
      ws.on('error', () => {});
    });
  const origin = `http://${host}`;
  expect(await open(`?token=${key}`, { cookie, origin })).toBe(101);
  expect(await open('', { cookie, origin })).toBe(401);
  expect(await open(`?token=${key}`, { origin })).toBe(401);
  expect(await open(`?token=${key}`, { cookie, origin: 'http://127.0.0.1:3000' })).toBe(403);
});

describe('across a restart', () => {
  it('browsers stay signed in, codes do not, and the file holds no secret', async () => {
    const { cookie, 'x-seshmux-token': key } = await signIn();
    const code = login.newCode();
    const saved = readFileSync(join(dir, 'web-sessions-4990.json'), 'utf8');
    expect(saved).not.toContain(cookie.split('=')[1]);
    expect(saved).not.toContain(key);
    await app.close();
    await start();
    expect(login.hasSessions()).toBe(true);
    expect((await get('/api/x', { cookie, 'x-seshmux-token': key })).statusCode).toBe(200);
    expect((await get(`/login?k=${code}`)).statusCode).toBe(401);
    // What an agent reads from the file does not sign it in.
    const [s] = JSON.parse(saved);
    expect((await get('/api/x', { cookie: `seshmux_s_4990=${s.cookie}`, 'x-seshmux-token': s.key })).statusCode).toBe(401);
  });

  it('starts signed out with a file that is broken', async () => {
    await app.close();
    writeFileSync(join(dir, 'web-sessions-4990.json'), '{oops');
    await start();
    expect(login.hasSessions()).toBe(false);
    expect((await signIn()).res.statusCode).toBe(200);
  });
});

it('bin gets a link over the socket, which a web request does not', async () => {
  const path = loginSocketPath(dir, PORT);
  expect(await loginUrl(`http://${host}`, dir, PORT)).toBeNull();
  const listener = await startLoginListener(path, login.newCode);
  try {
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const url = await loginUrl(`http://${host}`, dir, PORT);
    expect((await get(url!.slice(`http://${host}`.length))).statusCode).toBe(200);
  } finally {
    await listener.close();
  }
});
