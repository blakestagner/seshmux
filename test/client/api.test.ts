import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionLost, isOutdated, runAction } from '../../lib/client/api';

const fetchMock = vi.fn();
const reload = vi.fn();
let dialog: object | null;
const saved = new Map<string, string>();

beforeEach(() => {
  dialog = null;
  saved.clear();
  fetchMock.mockReset();
  reload.mockReset();
  vi.stubGlobal('document', { querySelector: () => dialog });
  vi.stubGlobal('window', { __SESHMUX_TOKEN: 'old', location: { reload } });
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
    removeItem: (k: string) => saved.delete(k),
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it('tells a lost connection from an answer of the server', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(runAction('r', 'answer')).rejects.toBeInstanceOf(ConnectionLost);
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Not now' }), { status: 409 }));
  const refused = await runAction('r', 'answer').catch((e: unknown) => e);
  expect(refused).not.toBeInstanceOf(ConnectionLost);
  expect(refused).toMatchObject({ message: 'Not now', status: 409 });
});

/** A server that restarted: it knows only `current`, and its page carries it. */
const restarted = (current: string) =>
  fetchMock.mockImplementation(async (path: string, init?: { headers?: Record<string, string> }) => {
    if (path === '/') return new Response(`<script>window.__SESHMUX_TOKEN="${current}";</script>`);
    return init?.headers?.['x-seshmux-token'] === current ? new Response('{"ok":true}') : new Response('{}', { status: 401 });
  });
const sent = () => fetchMock.mock.calls.filter(([path]) => path !== '/').length;

it('does not reload over an open dialog when the server restarted', async () => {
  dialog = {};
  restarted('new');
  await expect(runAction('r', 'answer', { text: 'x' })).resolves.toEqual({ ok: true });
  expect(sent()).toBe(2);
  expect(reload).not.toHaveBeenCalled();
});

it('reloads without a dialog, and when there is no newer token', async () => {
  restarted('new');
  await expect(runAction('r', 'answer')).rejects.toMatchObject({ status: 401 });
  expect(reload).toHaveBeenCalledOnce();
  saved.clear();
  dialog = {};
  fetchMock.mockClear();
  fetchMock.mockImplementation(async (path: string) =>
    path === '/' ? new Response('<script>window.__SESHMUX_TOKEN="old";</script>') : new Response('{}', { status: 401 }),
  );
  await expect(runAction('r', 'answer')).rejects.toMatchObject({ status: 401 });
  expect(sent()).toBe(1);
  expect(reload).toHaveBeenCalledTimes(2);
});

it('notices that the server runs another version than this page', async () => {
  const serve = (version: string) => fetchMock.mockResolvedValueOnce(new Response(`<script>window.__SESHMUX_VERSION="${version}";</script>`));
  expect(await isOutdated()).toBe(false); // a dev server has no version
  expect(fetchMock).not.toHaveBeenCalled();
  window.__SESHMUX_VERSION = '1.0.0';
  serve('1.0.0');
  expect(await isOutdated()).toBe(false);
  serve('1.0.1');
  expect(await isOutdated()).toBe(true);
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  expect(await isOutdated()).toBe(false); // not known
});
