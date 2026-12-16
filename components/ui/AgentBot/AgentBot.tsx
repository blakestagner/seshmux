import type { ProviderId } from '../../../lib/client/types';
import { PROV } from '../ProviderBadge/ProviderBadge';
import styles from './AgentBot.module.scss';

// Our own pixel characters, one shape per kind of agent. Never the vendors' mascots or logos
// (hard rule 5). '#' is body, 'o' an eye that blinks shut, 'a' and 'b' legs that step in turn.
const SHAPES: Record<ProviderId, string[]> = {
  claude: [
    '...#....#...',
    '..########..',
    '..##o##o##..',
    '####o##o####',
    '############',
    '..########..',
    '..########..',
    '..a.b..a.b..',
    '..a.b..a.b..',
  ],
  codex: [
    '.....##.....',
    '..########..',
    '.##o#######.',
    '.###o######.',
    '###o##ooo###',
    '.##########.',
    '..########..',
    '...aa..bb...',
    '...aa..bb...',
  ],
};
const PART: Record<string, string> = { '#': '', o: styles.eye, a: styles.legA, b: styles.legB };

export const BOT_COLORS = 8; // --bot-1 … --bot-8 in tokens.scss

const MOOD_LABEL = { idle: 'quiet', working: 'working', waiting: 'waiting for you' };

export type AgentBotProps = {
  provider: ProviderId;
  color: number; // 0 … BOT_COLORS - 1, from botColors()
  mood?: 'idle' | 'working' | 'waiting'; // blinks, walks, or hops
};

export default function AgentBot({ provider, color, mood = 'idle' }: AgentBotProps) {
  const label = `${PROV[provider].name}, ${MOOD_LABEL[mood]}`;
  return (
    <svg
      className={`${styles.bot} ${styles[mood]}`}
      style={{ color: `var(--bot-${(color % BOT_COLORS) + 1})` }}
      width={24}
      height={18}
      viewBox="0 0 12 9"
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {SHAPES[provider].flatMap((row, y) =>
        [...row].map((c, x) =>
          c in PART ? <rect key={`${x},${y}`} className={PART[c]} x={x} y={y} width={1} height={1} /> : null,
        ),
      )}
    </svg>
  );
}
