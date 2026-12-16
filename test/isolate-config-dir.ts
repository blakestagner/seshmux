// Every test file gets its own seshmux config dir. Without this, tests that don't pick one
// write to the developer's real ~/.config/seshmux, and parallel files fight over it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Short name: macOS caps unix-socket paths at ~104 bytes.
const dir = mkdtempSync(join(tmpdir(), 'smxc-'));
process.env.SESHMUX_CONFIG_DIR = dir;
afterAll(() => {
  // Best effort: a daemon the file started may still hold something open on Windows.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {}
});
