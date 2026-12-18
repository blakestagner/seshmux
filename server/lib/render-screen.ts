// What a terminal shows right now, from the raw output that was sent to it. Raw output still has
// every prompt that was answered and erased since, so only the drawn screen says what is open.

import { Terminal } from '@xterm/xterm';

export async function renderScreen(raw: string, cols = 80, rows = 24): Promise<string> {
  const term = new Terminal({ cols, rows, scrollback: 0, logLevel: 'off', allowProposedApi: true });
  try {
    await new Promise<void>((done) => term.write(raw, done));
    const { active } = term.buffer;
    const lines = Array.from({ length: rows }, (_, i) => active.getLine(active.baseY + i)?.translateToString(true) ?? '');
    return lines.join('\n').trim();
  } finally {
    term.dispose();
  }
}
