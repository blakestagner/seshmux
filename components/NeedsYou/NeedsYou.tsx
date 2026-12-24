'use client';
// One list of everything that needs the user, above the boards. Each row has one action.

import type { Need } from '../../lib/client/needs-you';
import Button from '../ui/Button/Button';
import Card from '../ui/Card/Card';
import styles from './NeedsYou.module.scss';

export type NeedsYouProps = {
  needs: Need[];
  elsewhere: number; // needs the project filter hides
  projectName: (projectId: string) => string;
  busy: Set<string>; // task and project ids
  onAct: (need: Need) => void;
  onShowAll: () => void;
};

const ACTION: Partial<Record<Need['kind'], string>> = {
  plan: 'Review',
  commands: 'Review',
  question: 'Answer',
  unverified: 'Decide',
  exhausted: 'Decide',
  lead: 'Reopen it',
  ready: 'Read',
  waiting: 'Send goal',
  start: 'Start',
};

function actionFor(need: Need): string {
  if (need.newLead) return 'Start a new one';
  if (need.kind === 'blocked' && need.runId) return 'Try again…';
  return need.ptyId ? 'Open' : (ACTION[need.kind] ?? 'Show');
}

export default function NeedsYou({ needs, elsewhere, projectName, busy, onAct, onShowAll }: NeedsYouProps) {
  if (!needs.length && !elsewhere) return null;
  return (
    <section className={styles.needs} aria-label="Needs you">
      <Card title="Needs you" note={`(${needs.length})`}>
        {needs.length ? (
          <ul className={styles.list}>
            {needs.map((need) => (
              <li key={need.id} className={styles.row}>
                <span className={styles.project}>{projectName(need.projectId)}</span>
                <span className={styles.text} title={need.text}>{need.text}</span>
                <Button
                  variant="chip"
                  aria-disabled={busy.has(need.taskId ?? need.projectId)} // not disabled: that drops the focus
                  onClick={() => !busy.has(need.taskId ?? need.projectId) && onAct(need)}
                >
                  {actionFor(need)}
                  <span className={styles.srOnly}>
                    : {projectName(need.projectId)}, {need.text}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {elsewhere ? (
          <div className={styles.more}>
            <Button variant="link" title="Show all projects" onClick={onShowAll}>
              {elsewhere} more in other projects
            </Button>
          </div>
        ) : null}
      </Card>
    </section>
  );
}
