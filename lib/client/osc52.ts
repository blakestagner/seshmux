// OSC 52: the program in a terminal hands over text for the clipboard. The agent's TUI and tmux do
// that when they draw the selection themselves, which xterm then knows nothing about.

const MAX_BASE64 = 1_000_000;

/** The text of an OSC 52 payload (`c;<base64>`), or null for a read request or anything unreadable. */
export function osc52Text(data: string): string | null {
  const at = data.indexOf(';');
  const base64 = data.slice(at + 1);
  // '?' asks for the clipboard's content: never answered, whatever is printed in a terminal.
  if (at < 0 || !base64 || base64 === '?' || base64.length > MAX_BASE64) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}
