// GET /api/projects            -> Project[] merged across ALL providers (same repo path in
//                                 two stores = ONE entry, sessionCount summed).
// GET /api/projects/:id/sessions?before&limit&q&archived=exclude|only -> SessionMeta[]
//                                 merged, archive-filtered, then sorted+sliced.
//
// No provider specifics here: everything flows through getProviders() (hard rule 3).

import type { FastifyInstance } from 'fastify';
import { mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pickFolder, pickerAvailable } from '../lib/folder-picker';
import { filterArchived } from '../lib/archived-sessions';
import { readEntries } from '../lib/live-ledger';
import { getProviders } from '../lib/providers/types';
import type { Project, SessionMeta } from '../lib/providers/types';
import { derivedWorkspaceParent, encodeProjectId, pathLeaf, worktreeParent } from '../lib/store/scan';

// Sessions run inside temp dirs (test daemons, scratch runs, throwaway clones)
// pollute the rail with cwd-projects that aren't real projects. Filter them out
// of the LIST only — their sessions stay on disk and remain searchable.
// Compare on forward-slash-normalized paths: store cwds and os.tmpdir() can mix
// separators on win32, so normalize both sides before the prefix test.
function norm(p: string): string {
  const s = p.replace(/\\/g, '/');
  return s.endsWith('/') ? s : s + '/';
}
const TMP_ROOTS = ['/tmp/', '/private/tmp/', '/private/var/folders/', '/var/folders/', norm(os.tmpdir())];
function isTmpProject(path: string): boolean {
  const p = norm(path);
  return TMP_ROOTS.some((root) => p.startsWith(root));
}

// Identity of a cwd, for comparing two paths that reached us by different routes: a
// store's recorded cwd and seshmux's own ledger. Separators can differ (git says
// `C:/Users/…`, node says `C:\Users\…`) and win32 filesystems are case-insensitive.
function cwdKey(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/**
 * Projects for cwds where an agent is running RIGHT NOW but has not written a
 * transcript yet.
 *
 * A project is a cwd an agent has run in, and the stores are how that is normally
 * known — but they lag. Claude Code creates its store dirent when the session starts
 * and only writes the .jsonl on the first message, so "+ New project" left you with a
 * live terminal and nothing in the rail until you typed something. It looked like the
 * create had failed.
 *
 * The live ledger is the honest answer in that gap: it is seshmux's own record of the
 * agent PTYs it believes are alive, so an entry IS an agent running in that cwd. This
 * is not a registry — nothing is written here, an entry vanishes when the PTY exits,
 * and the moment a transcript lands the store-scanned project wins.
 */
async function liveOnlyProjects(known: Iterable<Project>): Promise<Project[]> {
  // Matched on CWD, not on project id. A store's dirent name is the id, and it need not
  // agree with encodeProjectId() on case — this machine has a `c--Users-...-pokemon`
  // dirent for `C:\Users\...\pokemon` — so an id comparison would list a second copy of
  // a project that is already there the moment an agent is live in it.
  const seen = new Set([...known].map((p) => cwdKey(p.path)));
  const entries = await readEntries().catch(() => []);
  const out = new Map<string, Project>();
  for (const e of entries) {
    if (!e.cwd || e.endedAt) continue; // crashed: kept only for the next start
    // A WORKTREE session's ledger cwd is the worktree dir (workspaces.ts spawns with
    // projectPath: dir), while scan.ts folds such a project onto its PARENT repo path
    // and never lists the worktree on its own — "no rail sprout of one project group
    // per workspace". So the worktree cwd appears in no Project.path and `seen` could
    // never match it: every live workspace would have sprouted exactly the duplicate
    // top-level row that fold exists to prevent. Fold first, then compare.
    const cwd = derivedWorkspaceParent(e.cwd) ?? (await worktreeParent(e.cwd)) ?? e.cwd;
    const key = cwdKey(cwd);
    if (seen.has(key) || out.has(key)) continue;
    if (isTmpProject(cwd)) continue;
    out.set(key, {
      id: encodeProjectId(cwd),
      provider: e.provider,
      // e.label is basename(ledger cwd) — the WORKTREE's name when this folded, which
      // would title the row after a branch dir instead of the repo.
      name: pathLeaf(cwd) || e.label || cwd,
      path: cwd,
      // Zero recorded sessions, truthfully — `live` is what says an agent is here, and
      // an invented count of 1 would disagree with the session list the moment it is
      // opened. Consumers that ask "is there anything here" must test both.
      sessionCount: 0,
      live: true,
      createdAt: e.startedAt,
      updatedAt: e.startedAt,
      // A folder the user just made exists; a ledger entry can outlive its cwd
      // (deleted worktree), and the rail hides those the same as any other.
      missing: !(await stat(cwd).then((s) => s.isDirectory()).catch(() => false)),
      sessionCountByProvider: { [e.provider]: 0 },
    });
  }
  return [...out.values()];
}

// Expand a leading ~ and require an absolute result, else null. The user types
// this path, so there is no traversal boundary to defend — but a RELATIVE one
// would resolve against wherever the server happens to be running (usually the
// seshmux install), so `.` or `src` would mkdir / start an agent in there. It is
// refused rather than guessed. `~\` is a home path only on win32; on posix a
// backslash is a legal filename character, so there it stays relative → refused.
function resolveUserPath(input: string): string | null {
  const trimmed = input.trim();
  const home =
    trimmed === '~' || trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'));
  const expanded = home ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : null;
}

export default async function projectsRoutes(f: FastifyInstance) {
  // Default location offered by the "new project" dialog, plus whether a
  // native folder chooser can be opened on this machine at all.
  f.get('/api/projects/home', async () => ({ home: os.homedir(), picker: await pickerAvailable() }));

  // Open the OS folder chooser (on the SERVER's screen — see lib/folder-picker).
  // A cancel is a normal outcome, not an error: { path: null }.
  f.post<{ Body: { startIn?: string } }>('/api/projects/pick', async (req) => {
    // A second request dismisses a stale dialog and opens a new one, so this
    // never refuses — see lib/folder-picker.
    return pickFolder(req.body?.startIn);
  });

  // POST /api/projects/create { parent, name } -> { path }
  // Creates <parent>/<name> and hands the path back; the client then starts a
  // session in it (which is what actually makes it a project — a project is a
  // cwd an agent has run in, so seshmux never "registers" one).
  // An existing directory is ADOPTED rather than rejected: pointing the dialog
  // at a repo you already have is the obvious second use of this button.
  f.post<{ Body: { parent?: string; name?: string } }>('/api/projects/create', async (req, reply) => {
    const { parent, name } = req.body ?? {};
    if (!parent || !name || !name.trim()) {
      reply.code(400);
      return { error: 'parent and name are required' };
    }
    // Basename only: a name with slashes silently creating nested dirs (or
    // climbing out with ..) is never what the field means.
    const base = path.basename(name.trim());
    if (!base || base === '.' || base === '..') {
      reply.code(400);
      return { error: 'invalid folder name' };
    }
    const parentPath = resolveUserPath(parent);
    if (!parentPath) {
      reply.code(400);
      return { error: `use a full path, not a relative one: ${parent.trim()}` };
    }
    const parentStat = await stat(parentPath).catch(() => null);
    if (!parentStat?.isDirectory()) {
      reply.code(400);
      return { error: `no such directory: ${parentPath}` };
    }
    const target = path.join(parentPath, base);
    const existing = await stat(target).catch(() => null);
    if (existing && !existing.isDirectory()) {
      reply.code(400);
      return { error: `a file already exists at ${target}` };
    }
    if (!existing) await mkdir(target).catch(() => null);
    const made = await stat(target).catch(() => null);
    if (!made?.isDirectory()) {
      reply.code(500);
      return { error: `could not create ${target}` };
    }
    return { path: target, existed: !!existing };
  });

  // POST /api/projects/open { path } -> { path }
  // "+ Add project": a folder that must ALREADY exist. Never creates anything —
  // a typo has to fail here rather than mkdir a stray directory (create does
  // that on purpose; this route is the one that must not). Like create, it only
  // resolves the path; the client's session start is what makes it a project.
  f.post<{ Body: { path?: string } }>('/api/projects/open', async (req, reply) => {
    const input = req.body?.path;
    if (!input || !input.trim()) {
      reply.code(400);
      return { error: 'path is required' };
    }
    const target = resolveUserPath(input);
    if (!target) {
      reply.code(400);
      return { error: `use a full path, not a relative one: ${input.trim()}` };
    }
    const existing = await stat(target).catch(() => null);
    if (!existing) {
      reply.code(400);
      return { error: `no such directory: ${target}` };
    }
    if (!existing.isDirectory()) {
      reply.code(400);
      return { error: `not a directory: ${target}` };
    }
    return { path: target };
  });

  f.get('/api/projects', async () => {
    const providers = await getProviders();
    const lists = await Promise.all(providers.map((p) => p.scanProjects().catch(() => [])));

    // Merge by project id (dash-encoded cwd — already shared across providers).
    // Keep the per-provider split alongside the summed total — the rail's
    // provider filter shows the filtered count, not the grand total.
    const merged = new Map<string, Project>();
    for (const list of lists) {
      for (const proj of list) {
        if (isTmpProject(proj.path)) continue; // temp-dir cwd ≠ a project
        const prev = merged.get(proj.id);
        if (prev) {
          prev.sessionCount += proj.sessionCount;
          prev.sessionCountByProvider = {
            ...prev.sessionCountByProvider,
            [proj.provider]: (prev.sessionCountByProvider?.[proj.provider] ?? 0) + proj.sessionCount,
          };
        } else {
          merged.set(proj.id, { ...proj, sessionCountByProvider: { [proj.provider]: proj.sessionCount } });
        }
      }
    }
    // Added AFTER the merge so a store-backed project always wins on id — the
    // ledger only fills the gap before the first transcript is written.
    const live = await liveOnlyProjects(merged.values());
    return [...merged.values(), ...live].sort((a, b) => a.name.localeCompare(b.name));
  });

  f.get<{
    Params: { id: string };
    Querystring: { before?: string; limit?: string; q?: string; archived?: string };
  }>('/api/projects/:id/sessions', async (req) => {
    const providers = await getProviders();
    const q = req.query.q;
    const listedAt = Date.now(); // archive records newer than this are never judged by this listing
    const failed = new Set<string>();
    const lists = await Promise.all(
      providers.map((p) =>
        p.listSessions(req.params.id, { q }).catch(() => {
          failed.add(p.id);
          return [] as SessionMeta[];
        }),
      ),
    );

    // Merge, then sort by mtime desc, THEN apply before/limit on the merged list.
    let sessions = lists.flat().sort((a, b) => b.mtime - a.mtime);
    // Per-request memo: one store walk per provider however many records are judged.
    const memo = <T,>(fn: (k: string) => Promise<T>) => {
      const m = new Map<string, Promise<T>>();
      return (k: string) => {
        if (!m.has(k)) m.set(k, fn(k));
        return m.get(k)!;
      };
    };
    // sessionId → the project it lists under NOW, for one provider. Only built when a
    // record's session is still in the store yet missing from this project (it
    // re-grouped, e.g. after workspace finish) — rare, so the full sweep is fine.
    const sessionHomes = memo(async (provider) => {
      const p = providers.find((x) => x.id === provider);
      const homes = new Map<string, string>();
      if (!p) return homes;
      for (const proj of await p.scanProjects()) {
        if (proj.id === req.params.id || isTmpProject(proj.path)) continue;
        for (const s of await p.listSessions(proj.id).catch(() => [] as SessionMeta[])) homes.set(s.id, proj.id);
      }
      return homes;
    });
    // Archived sessions (archived-sessions.ts): filtered BEFORE paging, so a page
    // of `limit` is never silently short. Absent param = include (old callers).
    const mode = req.query.archived;
    if (mode === 'exclude' || mode === 'only') {
      sessions = await filterArchived(sessions, mode, {
        projectId: req.params.id,
        listedAt,
        // Only an unfiltered listing that actually succeeded may even nominate a
        // record as stale — and the provider must then confirm the transcript is
        // gone (see filterArchived's guards).
        completeProviders: q ? [] : providers.map((p) => p.id).filter((id) => !failed.has(id)),
        existingIds: memo((provider) => {
          const p = providers.find((x) => x.id === provider);
          return p?.allSessionIds ? p.allSessionIds() : Promise.resolve(null); // can't tell → keep
        }),
        locate: async (provider, sessionId) => (await sessionHomes(provider)).get(sessionId) ?? null,
      });
    }
    const before = req.query.before != null ? Number(req.query.before) : undefined;
    if (before != null && !Number.isNaN(before)) sessions = sessions.filter((s) => s.mtime < before);
    const limit = req.query.limit != null ? Number(req.query.limit) : undefined;
    if (limit != null && !Number.isNaN(limit)) sessions = sessions.slice(0, limit);
    return sessions;
  });
}
