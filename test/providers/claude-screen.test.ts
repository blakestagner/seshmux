// The screens are captured ones, drawn as a terminal draws them.
import { beforeAll, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promptArea } from '../../server/lib/providers/claude-screen';
import { renderScreen } from '../../server/lib/render-screen';

const fx = (name: string) => readFileSync(join(fileURLToPath(new URL('../fixtures/tui', import.meta.url)), name), 'utf8');
const turns = JSON.parse(fx('claude-turns.json')) as { cols: number; rows: number; repaint: string; start: string };
let done: string;
let open: string[];
beforeAll(async () => {
  done = await renderScreen(turns.repaint, turns.cols, turns.rows);
  const trust = (JSON.parse(fx('claude-trust-chunks.json')) as string[]).join('');
  open = await Promise.all([fx('claude-permission.raw'), fx('claude-resume-prompt.raw'), trust].map((raw) => renderScreen(raw, 100, 40)));
});

it('above the input box is conversation, whatever it quotes', async () => {
  expect(promptArea(done)).toMatch(/^ +Haiku.*\n.*auto mode on/);
  const busy = await renderScreen(turns.repaint + turns.start, turns.cols, turns.rows);
  expect(busy).toMatch(/Allow a change .*\?/);
  expect(promptArea(busy)).not.toMatch(/Allow/);
  expect(promptArea(done.replace('❯', '❯ a draft\n  of two rows'))).toBe(promptArea(done));
});

it('a screen with an open question counts as a whole', () => {
  for (const screen of open) expect(promptArea(screen)).toBe(screen);
});

it('also when a box can be seen with it', () => {
  for (const screen of open) {
    expect(promptArea(`${screen}\n${done}`)).toContain(screen); // above the box
    expect(promptArea(`${done}\n${screen}`)).toContain(screen); // below it
  }
  const line = '─'.repeat(40);
  const choices = `Which one?\n  1. This\n${line}\n❯ 4. Chat about this\n${line}\nEsc to cancel`;
  expect(promptArea(choices)).toBe(choices);
});
