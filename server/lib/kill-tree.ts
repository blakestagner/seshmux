import { spawnSync } from 'node:child_process';

/** Ends a process and everything it started, including children in a process group of their own. */
export function killTree(pid: number): void {
  const quiet = { timeout: 5000, windowsHide: true } as const;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { ...quiet, stdio: 'ignore' });
    return;
  }
  const ps = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { ...quiet, encoding: 'utf8' });
  const rows = (ps.stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const parent of tree) for (const [child, of] of rows) if (of === parent) tree.push(child);
  for (const target of [-pid, ...tree]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}
