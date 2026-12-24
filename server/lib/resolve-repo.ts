// Project id -> its folder. An id is the folder's path with everything but letters and digits
// turned into "-", so it can't be turned back: "-x-a-b" is /x/a-b, /x/a/b or /x/a.b. Callers write
// files and start agents there, so this returns a folder it knows, or null, but never a guess.

import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readEntries } from './live-ledger';
import { getProviders } from './providers/types';
import { decodeProjectDir, derivedWorkspaceParent, encodeProjectId, worktreeParent } from './store/scan';

const isDir = (dir: string): Promise<boolean> =>
  stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  );

// File names ignore case there, so the folder can be spelled differently than when it was opened.
const anyCase = process.platform === 'win32' || process.platform === 'darwin';
const fold = (s: string) => (anyCase ? s.toLowerCase() : s);

const found = new Map<string, string>(); // by the search on disk; misses are searched again

export async function defaultResolveRepo(id: string): Promise<string | null> {
  for (const p of await getProviders()) {
    const hit = (await p.scanProjects().catch(() => [])).find((pr) => pr.id === id);
    if (!hit) continue;
    if (await isDir(hit.path)) return hit.path;
    // The folder a transcript recorded is gone. Another one with the same id is another project.
    // Without a record the path is only the decoded id, which says nothing.
    if (hit.path !== decodeProjectDir(id).path) return null;
  }

  // No transcript yet, but an agent runs or crashed there.
  const opened = new Set<string>();
  let unread: unknown;
  for (const { cwd } of await readEntries().catch((e) => ((unread = e), []))) {
    if (!cwd) continue;
    const repo = derivedWorkspaceParent(cwd) ?? (await worktreeParent(cwd)) ?? cwd;
    if (fold(encodeProjectId(repo)) === fold(id) && (await isDir(repo))) opened.add(repo);
  }
  if (opened.size) return only([...opened]);

  const known = found.get(id);
  if (known && (await isDir(known))) return known;
  found.delete(id);
  const repo = await search(id);
  if (repo) found.set(id, repo);
  else if (unread) throw unread; // not "there is no such project"
  return repo;
}

/** The one folder these paths lead to, or null when they are different folders. */
async function only(dirs: string[]): Promise<string | null> {
  const real = new Set(await Promise.all(dirs.map((d) => realpath(d))));
  return real.size === 1 ? dirs[0] : null;
}

/** Looks from the root, only into folders whose name fits the next part of the id. */
async function search(id: string): Promise<string | null> {
  const drive = process.platform === 'win32' ? /^([a-z])--(.+)$/i.exec(id) : null;
  const root = drive ? `${drive[1]}:\\` : '/';
  const rest = drive ? drive[2] : process.platform !== 'win32' && id.startsWith('-') ? id.slice(1) : '';
  if (!rest) return null;
  try {
    return await only(await matches(root, fold(rest)));
  } catch {
    return null; // a folder that fits can't be read, so nobody knows whether there is another match
  }
}

async function matches(dir: string, rest: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = fold(encodeProjectId(entry.name));
    if (rest !== name && !rest.startsWith(`${name}-`)) continue;
    const at = path.join(dir, entry.name);
    if (!entry.isDirectory() && !(entry.isSymbolicLink() && (await isDir(at)))) continue;
    if (rest === name) out.push(at);
    else out.push(...(await matches(at, rest.slice(name.length + 1))));
  }
  return out;
}
