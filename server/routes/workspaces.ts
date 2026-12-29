// POST   /api/workspaces          -> create a worktree + spawn a session in it
// GET    /api/workspaces?project=  -> WorkspaceRecord[] (+ dirty file count) for a project
// DELETE /api/workspaces           -> finish a workspace (merge | keep | discard)
//
// Spawning reuses the SHARED startSession() (hard rule: one spawn path) — this
// file only creates the worktree, then hands its dir to startSession as cwd.

import type { FastifyInstance } from 'fastify';
import { checkModel, getProviders } from '../lib/providers/types';
import type { ProviderId } from '../lib/providers/types';
import { closeTerminalsIn } from '../lib/clean-up';
import { defaultResolveRepo } from '../lib/resolve-repo';
import { codeFor } from '../lib/route-errors';
import * as workspaces from '../lib/workspaces';
import type { RemoveMode } from '../lib/workspaces';
import { runTaskAt, WrongAgentError } from '../lib/run-folder';
import { startSession, type StartSessionResult } from '../session-start';
import type { SessionMode } from '../session-start';

export interface WorkspaceRouteDeps {
  // projectId -> absolute repo path (see lib/resolve-repo.ts). Injectable for tests.
  resolveRepo?: (projectId: string) => string | null | Promise<string | null>;
  // Provider to spawn with on the one-click rail path (project's dominant
  // provider). Injectable for tests; default picks the provider with the most
  // sessions in the project, falling back to 'claude'.
  resolveDominantProvider?: (projectId: string) => Promise<ProviderId>;
  startSession?: (input: Parameters<typeof startSession>[0]) => Promise<StartSessionResult>;
  create?: typeof workspaces.create;
  list?: typeof workspaces.list;
  remove?: typeof workspaces.remove;
  dirtyCount?: typeof workspaces.dirtyCount;
}

async function isDir(path: string): Promise<boolean> {
  try {
    const { stat } = await import('node:fs/promises');
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export default async function workspaceRoutes(f: FastifyInstance, deps: WorkspaceRouteDeps = {}) {
  const defaultResolveDominant = async (id: string): Promise<ProviderId> => {
    const providers = await getProviders();
    let best: ProviderId = 'claude';
    let bestCount = -1;
    for (const p of providers) {
      const sessions = await p.listSessions(id).catch(() => []);
      if (sessions.length > bestCount) {
        bestCount = sessions.length;
        best = p.id;
      }
    }
    return best;
  };

  const resolveRepo = deps.resolveRepo ?? defaultResolveRepo;
  const resolveDominantProvider = deps.resolveDominantProvider ?? defaultResolveDominant;
  const doStart = deps.startSession ?? startSession;
  const doCreate = deps.create ?? workspaces.create;
  const doList = deps.list ?? workspaces.list;
  const doRemove = deps.remove ?? workspaces.remove;
  const doDirtyCount = deps.dirtyCount ?? workspaces.dirtyCount;

  async function repoOrNull(projectId: string): Promise<string | null> {
    const repo = await resolveRepo(projectId);
    return repo && (await isDir(repo)) ? repo : null;
  }

  // POST /api/workspaces { projectId, provider?, mode? } -> create worktree + spawn.
  // provider omitted -> project's dominant provider (one-click rail path).
  // mode omitted -> 'new' (one-click rail path); the modal's power path may
  // pick 'continue' or 'plan' same as an ordinary session start.
  // Never passes firstPrompt — a fresh worktree is untrusted by codex, and an
  // auto-typed prompt races its folder-trust dialog (inherited gotcha).
  f.post<{ Body: { projectId?: string; provider?: ProviderId; mode?: SessionMode; model?: string } }>(
    '/api/workspaces',
    async (req, reply) => {
      const { projectId, provider, mode } = req.body ?? {};
      const wanted = req.body?.model;
      const model = typeof wanted === 'string' && wanted.trim() ? wanted.trim() : undefined;
      if (typeof projectId !== 'string' || !projectId) {
        reply.code(400);
        return { error: 'projectId is required' };
      }
      const repo = await repoOrNull(projectId);
      if (!repo) {
        reply.code(404);
        return { error: 'project not found' };
      }
      const spawnProvider = provider ?? (await resolveDominantProvider(projectId));
      try {
        if (model) await checkModel(spawnProvider, model); // before a worktree exists for it
      } catch (e) {
        reply.code(400);
        return { error: (e as Error).message };
      }
      let dir: string;
      let branch: string;
      try {
        ({ dir, branch } = await doCreate(repo));
      } catch (e) {
        reply.code(codeFor(e, 500));
        return { error: (e as Error).message };
      }
      const result = await doStart({ projectPath: dir, provider: spawnProvider, mode: mode ?? 'new', model });
      return { ...result, workspace: { dir, branch, project: repo } };
    },
  );

  // POST /api/workspaces/open { projectId, dir, provider?, mode? } -> spawn a
  // session in a worktree that ALREADY exists (created here or by `git worktree
  // add` elsewhere). Same shared startSession() as every other spawn path.
  //
  // `dir` is a TRUST BOUNDARY — it arrives from a request body and becomes a
  // shell's cwd. It is accepted only if it matches a worktree git itself
  // reports for this project; no path arithmetic, no prefix check.
  f.post<{ Body: { projectId?: string; dir?: string; provider?: ProviderId; mode?: SessionMode } }>(
    '/api/workspaces/open',
    async (req, reply) => {
      const { projectId, dir, provider, mode } = req.body ?? {};
      if (typeof projectId !== 'string' || !projectId || typeof dir !== 'string' || !dir) {
        reply.code(400);
        return { error: 'projectId and dir are required' };
      }
      const repo = await repoOrNull(projectId);
      if (!repo) {
        reply.code(404);
        return { error: 'project not found' };
      }
      const match = (await doList(repo)).find((r) => r.dir === dir);
      if (!match) {
        reply.code(404);
        return { error: 'not a worktree of this project' };
      }
      const spawnProvider = provider ?? (await runTaskAt(match.dir))?.provider ?? (await resolveDominantProvider(projectId));
      let result: StartSessionResult;
      try {
        result = await doStart({ projectPath: match.dir, provider: spawnProvider, mode: mode ?? 'new' });
      } catch (e) {
        if (!(e instanceof WrongAgentError)) throw e;
        return reply.code(409).send({ error: e.message });
      }
      return { ...result, workspace: { dir: match.dir, branch: match.branch, project: repo } };
    },
  );

  // GET /api/workspaces?project=<projectId> -> workspace records + dirty count.
  f.get<{ Querystring: { project?: string } }>('/api/workspaces', async (req, reply) => {
    const projectId = req.query.project;
    if (!projectId) {
      reply.code(400);
      return { error: 'project is required' };
    }
    const repo = await repoOrNull(projectId);
    if (!repo) {
      reply.code(404);
      return { error: 'project not found' };
    }
    const records = await doList(repo);
    // dirtyCount is a `git status` per worktree, and this route is polled by
    // every terminal pane on mount + window focus. External worktrees can't be
    // finished (no record → remove() refuses), and the count exists only to
    // gate the finish prompt's typed confirm — so don't pay for theirs.
    const withDirty = await Promise.all(
      records.map(async (r) => ({ ...r, filesChanged: r.external ? 0 : await doDirtyCount(r.dir) })),
    );
    return withDirty;
  });

  // DELETE /api/workspaces { dir, mode, force? } -> finish flow (merge | keep | discard).
  // force is discard-only: the client sets it after its typed "discard" confirm;
  // the server independently refuses a dirty discard without it (never
  // silent-discard uncommitted work, even from a stale client-side dirty count).
  f.delete<{ Body: { dir?: string; mode?: RemoveMode; force?: boolean } }>('/api/workspaces', async (req, reply) => {
    const { dir, mode, force } = req.body ?? {};
    if (typeof dir !== 'string' || !dir) {
      reply.code(400);
      return { error: 'dir is required' };
    }
    if (mode !== 'merge' && mode !== 'keep' && mode !== 'discard') {
      reply.code(400);
      return { error: 'mode must be merge | keep | discard' };
    }
    try {
      // leftovers = where the workspace's gitignored files were moved before removal (a .env
      // or dev.sqlite the agent created there). null when it had none. hooksNote = show it to
      // the user: the merge ran no git hooks.
      const { leftovers, hooksNote } = await doRemove(dir, {
        mode,
        force: !!force,
        // The page closes the terminal itself afterwards, which is too late there.
        ...(process.platform === 'win32' && { freeFolder: closeTerminalsIn }),
      });
      return { ok: true, leftovers, hooksNote };
    } catch (e) {
      // Distinguish by remove()'s own (stable, locally-thrown) messages so the client gets
      // the right status (R2-7): unknown dir → 404, dirty-discard-without-force → 400,
      // everything else (merge conflict, git failure) → 409, worktree/branch/record intact.
      // ponytail: message-match on our own strings; upgrade to typed errors if they multiply.
      const msg = (e as Error).message;
      if (/unknown workspace/i.test(msg)) reply.code(404);
      else if (/requires force/i.test(msg)) reply.code(400);
      else reply.code(codeFor(e, 409));
      return { error: msg };
    }
  });
}
