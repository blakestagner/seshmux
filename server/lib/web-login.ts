// Who may use the web app. A browser signs in once with a one-time code and then holds two secrets:
//   - a cookie (HttpOnly, SameSite=Strict), which the browser sends by itself, and
//   - a page key in localStorage, which the page sends with every /api/* call and WS upgrade.
// Both are needed. Browsers ignore the port for cookies, so the dev server of an agent on another
// port of 127.0.0.1 is sent our cookie as soon as the user opens it. localStorage does keep ports
// apart, so that server never gets the key.
//
// The file holds only hashes, so reading it signs nobody in. It is read once, at the start.

import { createHash, randomBytes } from 'node:crypto';
import { createJsonStore } from './json-store';

export const CODE_TTL_MS = 60_000;
export const SESSION_TTL_MS = 90 * 24 * 3600_000;
const MAX_SESSIONS = 100;

interface Session {
  cookie: string; // sha256
  key: string; // sha256
  createdAt: number;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('hex');

export interface WebLogin {
  cookieName: string;
  /** A code for one sign-in, good for a minute. */
  newCode(): string;
  /** The secrets for the browser that brought this code, or null. A code works once. */
  redeem(code: string): Promise<{ cookie: string; key: string } | null>;
  /** For a page: the cookie alone. */
  knowsCookie(cookieHeader: string | undefined): boolean;
  /** For /api/* and /ws/*: the cookie and the key that belongs to it. */
  check(cookieHeader: string | undefined, key: string | undefined): boolean;
  hasSessions(): boolean;
}

export async function createWebLogin(opts: { port: number; file: string; now?: () => number }): Promise<WebLogin> {
  const now = opts.now ?? Date.now;
  // By port, because cookies don't keep the ports of one host apart.
  const cookieName = `seshmux_s_${opts.port}`;
  const store = createJsonStore<Session[]>(opts.file, () => []);
  const alive = (all: Session[]) =>
    (Array.isArray(all) ? all : []).filter((s) => now() - s.createdAt < SESSION_TTL_MS).slice(-MAX_SESSIONS);
  let sessions: Session[] = [];
  try {
    sessions = alive(await store.read());
  } catch (e) {
    console.error('[seshmux] saved sign-ins not loaded, browsers must sign in again:', e);
  }
  const codes = new Map<string, number>(); // code -> when it expires

  // More than one cookie can have our name: a server on another port may set one too.
  const byCookie = (header: string | undefined) => {
    const hashes = (header ?? '')
      .split(';')
      .map((c) => c.trim())
      .filter((c) => c.startsWith(cookieName + '='))
      .map((c) => hash(c.slice(cookieName.length + 1)));
    return sessions.filter((s) => hashes.includes(s.cookie) && now() - s.createdAt < SESSION_TTL_MS);
  };

  return {
    cookieName,
    newCode() {
      for (const [code, until] of codes) if (until <= now()) codes.delete(code);
      const code = secret();
      codes.set(code, now() + CODE_TTL_MS);
      return code;
    },
    async redeem(code) {
      const until = codes.get(code);
      codes.delete(code); // before any await, so two requests can't both use it
      if (until === undefined || until <= now()) return null;
      const cookie = secret();
      const key = secret();
      const added = { cookie: hash(cookie), key: hash(key), createdAt: now() };
      sessions = alive([...sessions, added]);
      await store
        .update((all) => alive([...(Array.isArray(all) ? all : []), added]))
        .catch((e) => console.error('[seshmux] sign-in not saved, it ends when the server stops:', e));
      return { cookie, key };
    },
    knowsCookie: (header) => byCookie(header).length > 0,
    check: (header, key) => !!key && byCookie(header).some((s) => s.key === hash(key)),
    hasSessions: () => alive(sessions).length > 0,
  };
}
