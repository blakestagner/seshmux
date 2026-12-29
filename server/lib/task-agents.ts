// Finding and talking to the agents that work on saved tasks. Shared by the task routes,
// the lead agent's tools and the review loop.

import { dial } from '../daemon-client';
import { memoryPaste } from '../../lib/client/memory-paste';
import { readScratchMap } from './scratch-store';

export type ListLivePtys = () => Promise<{ ptyId: string; cwd: string }[]>;
export type WritePty = (ptyId: string, data: string) => Promise<void>;

export async function defaultWrite(ptyId: string, data: string): Promise<void> {
  const conn = await dial();
  try {
    await conn.write(ptyId, data);
  } finally {
    conn.close();
  }
}

// Control characters would be live keystrokes when the text is typed into a terminal.
export const clean = (s: string) =>
  s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();

/** folder -> the agent running there. A scratch shell beside it shares the folder but is not it. */
export async function agentPtys(listLivePtys: ListLivePtys): Promise<Map<string, string>> {
  const [live, scratch] = await Promise.all([listLivePtys(), readScratchMap()]);
  const byDir = new Map<string, string>();
  for (const p of live) if (!scratch[p.ptyId] && !byDir.has(p.cwd)) byDir.set(p.cwd, p.ptyId);
  return byDir;
}

/**
 * Paste a message into an agent and press Enter. A first character such as "!" or "/" would make the
 * agent's program run it as a command, so a text that does not start with a letter or digit gets a line before it.
 */
export async function tell(write: WritePty, ptyId: string, text: string, enterMs?: number): Promise<void> {
  const body = clean(text);
  if (!body) return;
  await enter(write, ptyId, /^[\p{L}\p{N}]/u.test(body) ? body : `Message from seshmux:\n${body}`, enterMs);
}

/** Types a command of the agent's own program, such as the provider's compactCommand. Never for text from anyone else. */
export async function typeCommand(write: WritePty, ptyId: string, command: string, enterMs?: number): Promise<void> {
  await enter(write, ptyId, clean(command), enterMs);
}

/**
 * How long a TUI needs to take in a paste before Enter counts as Enter. Windows passes a paste on key
 * by key: Codex took 0.62 ms per character, and an Enter before the end became a line of the text.
 */
export const enterDelay = (text: string, win = process.platform === 'win32'): number => 300 + (win ? text.length : 0);

async function enter(write: WritePty, ptyId: string, text: string, enterMs = enterDelay(text)): Promise<void> {
  await write(ptyId, memoryPaste(text));
  // Enter goes separately: sent with the paste, a TUI can take it as part of the text.
  await new Promise((r) => setTimeout(r, enterMs));
  await write(ptyId, '\r');
}
