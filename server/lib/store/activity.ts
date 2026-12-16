// Latest agent activity (thoughts, messages, tool calls) for the Agents board.
// Schema-free: the provider supplies the per-record extractor, this file only tail-reads.

import { open, stat } from 'node:fs/promises';

export interface ActivityItem {
  // 'thinking' = reasoning the provider recorded in readable form. Often absent (both
  // agents mostly store it empty or encrypted), so 'message' is the usual fallback.
  kind: 'thinking' | 'message' | 'tool';
  text: string;
  ts: number;
}

const START_TAIL = 64 * 1024;
const MAX_TAIL = 1024 * 1024; // refetched on every transcript write — keep it cheap
const MAX_ITEMS = 12;
const MAX_TEXT = 600;

/** Oldest first. Widens the window until it holds a thought, not just tool calls. */
export async function readActivity(
  filePath: string,
  extract: (record: any) => ActivityItem[],
): Promise<ActivityItem[]> {
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return [];
  }
  for (let tail = START_TAIL; ; tail *= 4) {
    const start = Math.max(0, size - tail);
    const buf = Buffer.alloc(size - start);
    const fh = await open(filePath, 'r');
    try {
      await fh.read(buf, 0, buf.length, start);
    } finally {
      await fh.close();
    }
    const items: ActivityItem[] = [];
    for (const line of buf.toString('utf8').split('\n')) {
      try {
        items.push(...extract(JSON.parse(line)));
      } catch {
        /* blank, partial first line, or malformed */
      }
    }
    if (items.some((i) => i.kind !== 'tool') || start === 0 || tail >= MAX_TAIL) return trim(items);
  }
}

function trim(items: ActivityItem[]): ActivityItem[] {
  const recent = items.slice(-MAX_ITEMS);
  // A long run of tool calls must not push the thought behind them off the card.
  if (!recent.some((i) => i.kind !== 'tool')) {
    const thought = items.filter((i) => i.kind !== 'tool').pop();
    if (thought) recent.splice(0, 1, thought);
  }
  return recent.map((i) => (i.text.length > MAX_TEXT ? { ...i, text: i.text.slice(0, MAX_TEXT) + '…' } : i));
}

/** `Bash npm test` / `Edit src/nav.css` — the one argument worth reading at a glance. */
export function toolLabel(name: string, input: any): string {
  const hint = input?.description ?? input?.file_path ?? input?.path ?? input?.command ?? input?.pattern ?? '';
  return hint ? `${name} ${String(hint)}` : name;
}
