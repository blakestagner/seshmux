// The one place that decides which requests get in (auth.ts has the rules, web-login.ts the secrets).
//   /api/*, /ws/*     signed in, right Host and Origin. Except /api/health.
//   /login            anyone with a fresh code
//   /_next/*          anyone: scripts, styles and hot reload, nothing of the user's
//   everything else   a page: only with our cookie, otherwise the sign-in page

import type { FastifyInstance, FastifyReply } from 'fastify';
import { AuthError, checkHost, requireAuth } from './auth';
import { SESSION_TTL_MS, type WebLogin } from './web-login';

export interface GuardOpts {
  port: number;
  host?: string;
  login: WebLogin;
  /** The command that signs a browser in, for the text on the sign-in page. */
  command: string;
  onSignIn: (at: number) => void;
}

const page = (title: string, body: string, script: string) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>seshmux</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:20vh auto;padding:0 1rem}</style>
</head><body><h1>${title}</h1>${body}<script>${script}</script></body></html>`;

const sendHtml = (reply: FastifyReply, status: number, html: string) =>
  reply
    .code(status)
    .headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    .send(html);

export function guardWeb(f: FastifyInstance, { port, host, login, command, onSignIn }: GuardOpts): void {
  // Signing in with another tab stores a new key, which brings this one back to the app.
  const notSignedIn = (reply: FastifyReply, why = '') =>
    sendHtml(
      reply,
      401,
      page(
        'This browser is not signed in to seshmux',
        `${why}<p>Run <code>${command}</code>${command.startsWith('seshmux') ? ` (or <code>npx ${command}</code>)` : ''} in a terminal. It opens a signed-in browser tab, and this page then continues by itself.</p>` +
          '<p>Followed a link from another site? <a href="/">Open seshmux</a>.</p>',
        "addEventListener('storage',function(e){if(e.key==='seshmux-key'&&e.newValue)location.replace('/')})",
      ),
    );

  f.addHook('onRequest', async (req, reply) => {
    // The matched route, when there is one: the router decodes the URL, so /%61pi/x reaches /api/x.
    const url = req.routeOptions.url ?? req.url.split('?')[0];
    if (url === '/api/health') return; // liveness probe: no secrets, used for port detection
    if (url === '/login' || url.startsWith('/_next/')) return;
    const isWebSocket = url.startsWith('/ws/');
    if (!isWebSocket && !url.startsWith('/api/')) {
      if (!login.knowsCookie(req.headers.cookie)) return notSignedIn(reply);
      return;
    }
    try {
      requireAuth(
        { method: req.method, headers: req.headers, query: req.query as Record<string, unknown> },
        { signedIn: login.check, port, host, isWebSocket },
      );
    } catch (e) {
      const err = e as AuthError;
      const message = err.statusCode === 401 ? `This browser is not signed in to seshmux. Run "${command}" in a terminal.` : err.message;
      return reply.code(err.statusCode ?? 403).send({ error: message });
    }
  });

  // No HEAD route: it would use up the code.
  f.get('/login', { exposeHeadRoute: false }, async (req, reply) => {
    if (!checkHost(req.headers.host, host)) return reply.code(403).send({ error: 'host not allowed' });
    const { k } = req.query as { k?: unknown };
    if (typeof k !== 'string') return notSignedIn(reply);
    const got = await login.redeem(k);
    if (!got) return notSignedIn(reply, '<p>That link was already used, or is older than a minute.</p>');
    onSignIn(Date.now());
    // Not Secure: this is http.
    reply.header('set-cookie', `${login.cookieName}=${got.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`);
    return sendHtml(
      reply,
      200,
      page('Signing in', '<p><a href="/">Open seshmux</a></p>', `localStorage.setItem('seshmux-key','${got.key}');location.replace('/')`),
    );
  });
}
