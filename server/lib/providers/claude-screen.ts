// Where on Claude Code's screen a question can be open.

const LINE = /^─{10,}/;
const INPUT = /^❯(?!\s*\d+\.)/; // not a numbered choice

/**
 * The part of a whole screen that can hold an open question. A question takes the place of the
 * input box, so with the box in view everything above it is conversation, also when that quotes a
 * question. Without a clear box, or with something above it that looks like a choice, it is all of
 * the screen: calling an agent idle that asks something would let a message answer it.
 */
export function promptArea(screen: string): string {
  const rows = screen.split('\n');
  const input = rows.map((row, i) => INPUT.test(row) && LINE.test(rows[i - 1] ?? '')).lastIndexOf(true);
  const end = input < 0 ? -1 : rows.findIndex((row, i) => i > input && LINE.test(row));
  if (end < 0 || rows.slice(0, input).some((row) => /^\s+❯/.test(row))) return screen;
  return rows.slice(end + 1).join('\n');
}
