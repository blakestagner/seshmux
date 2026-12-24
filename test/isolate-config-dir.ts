// Every test file gets its own seshmux config dir and its own tmux server. Without the first, tests
// that don't pick one write to the developer's real ~/.config/seshmux, and parallel files fight over it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Short name: macOS caps unix-socket paths at ~104 bytes.
const dir = mkdtempSync(join(tmpdir(), 'smxc-'));
process.env.SESHMUX_CONFIG_DIR = dir;

// Daemons that share a tmux server adopt each other's new sessions before those are stamped, so
// files that run at the same time must not share one. This folder is inside the run's own
// (vitest.config.ts), which global-tmux-isolation.ts removes at the end.
const tmuxDir = mkdtempSync(process.env.SESHMUX_TEST_TMUX_TMPDIR + '/');
process.env.TMUX_TMPDIR = tmuxDir;

afterAll(() => {
  // By socket path: with TMUX_TMPDIR, tmux falls back to /tmp, the user's own server, when the folder is gone.
  for (const uid of readdirSync(tmuxDir)) {
    const socket = join(tmuxDir, uid, 'default');
    if (existsSync(socket)) spawnSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore' });
  }
  // Best effort: a daemon the file started may still hold something open on Windows.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {}
});
