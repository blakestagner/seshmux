import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionLost, isOutdated, runAction } from '../../lib/client/api';

const fetchMock = vi.fn();
const assign = vi.fn();
let dialog: object | null;
const saved = new Map<string, string>();

beforeEach(() => {
  dialog = null;
  saved.clear();
  fetchMock.mockReset();
  assign.mockReset();
  saved.set('seshmux-key', 'old');
  vi.stubGlobal('document', { querySelector: () => dialog });
  vi.stubGlobal('window', { location: { assign } });
  vi.stubGlobal('localStorage', {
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

const refuse = () => new Response('{"error":"not signed in"}', { status: 401 });

it('goes to the sign-in page when signed out, but not over an open dialog', async () => {
  fetchMock.mockImplementation(async () => refuse());
  await expect(runAction('r', 'answer')).rejects.toMatchObject({ status: 401 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledExactlyOnceWith('/login');
  dialog = {};
  await expect(runAction('r', 'answer', { text: 'x' })).rejects.toMatchObject({ status: 401, message: 'not signed in' });
  expect(assign).toHaveBeenCalledOnce();
});

it('sends again with the key of a sign-in in another tab', async () => {
  fetchMock.mockImplementationOnce(async () => {
    saved.set('seshmux-key', 'new');
    return refuse();
  });
  fetchMock.mockResolvedValueOnce(new Response('{"ok":true}'));
  await expect(runAction('r', 'answer')).resolves.toEqual({ ok: true });
  expect(fetchMock.mock.calls.map(([, init]) => init.headers['x-seshmux-token'])).toEqual(['old', 'new']);
  expect(assign).not.toHaveBeenCalled();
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
