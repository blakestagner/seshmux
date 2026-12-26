// §1a server-side sessionId binding: on a watch session-new/session-touch, write
// the emitted sessionId into the newest unbound ledger entry for the same
// folder + provider. Only sessions whose id we could not choose at spawn need this
// (codex, and claude --continue); the rest are born bound (session-start.ts). Ceiling:
// two unbound agents in the SAME folder are told apart only by age — the pure rule +
// idempotence live in live-ledger's bindSessionId (Stage 2).
//
// Returns the owning ptyId, which the events hub forwards to clients (session-bound).
// That makes the ledger the one place deciding which tab shows which session.
//
// Hard rule 3: projectId -> repo path goes through the generic provider surface
// (scanProjects), and the worktree fold reuses derivedWorkspaceParent — no store
// path or agent-binary knowledge here.

import { getProviders } from './providers/types';
import { derivedWorkspaceParent } from './store/scan';
import { bindSessionId, moveSession, readEntries } from './live-ledger';
import type { ProviderId } from './providers/types';

export interface BindDeps {
  providersFn?: typeof getProviders;
  readEntriesFn?: typeof readEntries;
  bindFn?: typeof bindSessionId;
  canon?: (cwd: string) => string;
}

/** Find the PTY running this session, binding sessionId onto the matching unbound
 *  ledger entry if none has claimed it. All failures swallowed + logged — a binding
 *  must never disturb the watch fan-out. Returns the owning ptyId, or null. */
export async function bindSessionFromWatch(
  provider: ProviderId,
  projectId: string,
  sessionId: string,
  deps: BindDeps = {},
): Promise<string | null> {
  const providersFn = deps.providersFn ?? getProviders;
  const readEntriesFn = deps.readEntriesFn ?? readEntries;
  const bindFn = deps.bindFn ?? bindSessionId;
  const canon = deps.canon ?? ((cwd: string) => derivedWorkspaceParent(cwd) ?? cwd);
  try {
    if (!sessionId) return null;
    const entries = await readEntriesFn();
    const owner = entries.find((e) => e.sessionId === sessionId);
    if (owner) return owner.ptyId;
    // Fast-path skip: nothing of this provider runs → nothing to bind, so avoid
    // the scanProjects walk on every touch storm.
    if (!entries.some((e) => e.provider === provider && !e.endedAt)) return null;

    const providers = await providersFn();
    const p = providers.find((pr) => pr.id === provider);
    if (!p) return null;

    // After /clear a terminal goes on in a new conversation. Two agents in one folder can't be told apart.
    if (await p.startedByClear?.(projectId, sessionId)) {
      const sessions = await p.listSessions(projectId);
      const now = sessions.find((s) => s.id === sessionId);
      const here = entries.filter((e) => e.provider === provider && !e.endedAt && !!now && e.cwd === now.cwd);
      const old = here.length === 1 ? sessions.find((s) => s.id === here[0].sessionId) : undefined;
      if (old && now && (now.startedAt ?? 0) >= (old.startedAt ?? Infinity)) {
        await moveSession(old.id, sessionId);
        return here[0].ptyId;
      }
    }
    if (!entries.some((e) => e.provider === provider && !e.sessionId)) return null;
    const projects = await p.scanProjects();
    const project = projects.find((pj) => pj.id === projectId);
    if (!project) return null;

    // Worktrees fold into one project, so match the session's own folder when it is known:
    // otherwise an agent in one worktree could claim a session from another.
    const cwd = (await p.listSessions(projectId)).find((s) => s.id === sessionId)?.cwd;
    if (cwd) return await bindFn(provider, cwd, sessionId, (c) => c);

    return await bindFn(provider, project.path, sessionId, canon);
  } catch (e) {
    console.error('[seshmux] ledger bind failed:', e);
    return null;
  }
}
