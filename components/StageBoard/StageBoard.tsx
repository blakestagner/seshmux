'use client';
// The Stages layout of one project on the Agents board: the stages of its run as columns, each
// agent a one-line chip. Tasks that are not part of a run sit in a plain group underneath.

import { chipStatus, stageChips, type ChipStatus, type StageChip } from '../../lib/client/board-stages';
import { stageColumns, taskName, type Run } from '../../lib/client/runs';
import type { BoardItem } from '../../lib/client/task-board';
import AgentBot from '../ui/AgentBot/AgentBot';
import styles from './StageBoard.module.scss';

const MARK: Record<ChipStatus, string> = { working: '▶', checking: '◆', needs: '!', quiet: '○' };
const LEGEND: [ChipStatus, string][] = [
  ['working', 'working'],
  ['checking', 'checks or review'],
  ['needs', 'needs you'],
  ['quiet', 'idle, queued, merged or done'],
];

export type StageBoardProps = {
  items: BoardItem[]; // of one project, without the closed lead
  run?: Run;
  colors: Map<string, number>;
  selected?: string; // the item whose details are open
  sentBack: (taskId: string) => number;
  needs: (item: BoardItem) => boolean;
  onSelect: (item: BoardItem) => void;
};

export default function StageBoard({ items, run, colors, selected, sentBack, needs, onSelect }: StageBoardProps) {
  const chips = stageChips(items, run);
  // Finished tasks outside a run stay under "Show done".
  const single = chips.filter((c) => !c.stage && c.item.column !== 'done');

  const renderChip = (chip: StageChip) => {
    const { item, agentKey } = chip;
    const { id, task, agent, column } = item;
    const provider = agent?.provider ?? task?.provider;
    const name = column === 'lead' ? 'Lead' : task ? taskName(task) : agent!.title;
    const back = task ? sentBack(task.id) : 0;
    const questions = run?.status === 'user' && agentKey ? run.questions.filter((q) => q.agent === agentKey).length : 0;
    const status = chipStatus(chip, needs(item) || questions > 0);
    const says = LEGEND.find(([s]) => s === status)![1];
    return (
      <button key={id} type="button" data-flip-id={id} className={`${styles.chip} ${id === selected ? styles.selected : ''}`} title={`${name}: ${says}`} onClick={() => onSelect(item)}>
        {provider ? (
          <AgentBot
            provider={provider}
            color={colors.get(id)!}
            mood={status === 'needs' ? 'waiting' : status === 'working' ? 'working' : 'idle'}
          />
        ) : null}
        <span className={styles.name}>{name}</span>
        {back ? (
          <span className={styles.back} title={`Sent back ${back}×`}>
            ↩{back}
          </span>
        ) : null}
        {questions ? (
          <span className={styles.badge} title={`${questions} question${questions === 1 ? '' : 's'} for you`}>
            {questions}
          </span>
        ) : null}
        <span className={styles.srOnly}>: {says}</span>
        <span className={`${styles.mark} ${styles[status]}`} aria-hidden="true">
          {MARK[status]}
        </span>
      </button>
    );
  };

  const columns = run ? stageColumns(run) : [];
  return (
    <div className={styles.stages}>
      {run ? (
        <div className={styles.matrix}>
          {columns.map(({ stage, label }) => {
            const now = stage === run.stage;
            return (
              <div key={stage} className={`${styles.column} ${now ? styles.now : ''}`} role="group" aria-label={label} aria-current={now ? 'step' : undefined}>
                <div className={styles.head}>{label}</div>
                {chips.filter((c) => c.stage === stage).map(renderChip)}
                {stage === 'review' ? <div className={styles.note}>{run.spec.reviewers.join(', ')}</div> : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {single.length ? (
        <div className={styles.single} role="group" aria-label="Single tasks">
          <div className={styles.head}>Single tasks</div>
          <div className={styles.singles}>{single.map(renderChip)}</div>
        </div>
      ) : null}
      {run || single.length ? (
        <div className={styles.legend}>
          {LEGEND.map(([status, label]) => (
            <span key={status} className={styles.key}>
              <span className={`${styles.mark} ${styles[status]}`} aria-hidden="true">
                {MARK[status]}
              </span>
              {label}
            </span>
          ))}
          <span className={styles.back}>↩ sent back</span>
        </div>
      ) : null}
    </div>
  );
}
