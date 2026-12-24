'use client';
// One line per project with a run: its stages, what it is doing, and Pause and Stop. Selecting a
// stage shows its agents, check results and findings.

import { useState } from 'react';
import type { Task } from '../../lib/client/api';
import { blockReasons, checkRows, runAgents, stagesOf, type Run, type Stage } from '../../lib/client/runs';
import CheckCommand from '../PlanModal/CheckCommand';
import Button from '../ui/Button/Button';
import { CheckResults, Defects } from './RunResults';
import styles from './RunStrip.module.scss';

export type RunStripProps = {
  run: Run;
  tasks: Task[];
  models: string; // the models it uses, for people
  working: number;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onOpenTerminal: (ptyId: string) => void;
};

const STATUS: Record<Run['status'], string> = {
  running: 'running',
  'approve-commands': 'waiting for you to approve the check commands',
  lead: 'the lead agent is deciding',
  user: 'waiting for your answer',
  paused: 'paused. Agents already working go on, but nothing new starts.',
  blocked: 'paused until you decide',
  exhausted: 'out of repair rounds',
  ready: 'ready',
  stopped: 'stopped',
};
const PHASE = {
  todo: 'not started',
  working: 'working',
  review: 'in review',
  merging: 'being merged',
  blocked: 'blocked',
  merged: 'merged',
};

export default function RunStrip({ run, tasks, models, working, busy, onPause, onResume, onStop, onOpenTerminal }: RunStripProps) {
  const [open, setOpen] = useState<Stage | null>(null);
  const agents = runAgents(run, tasks).filter((a) => a.role === (open === 'build' ? 'builder' : open));
  const note = run.status === 'blocked' ? blockReasons(run, tasks).join(' · ') : run.note;
  const panelId = `run-${run.id}`;

  return (
    <div className={styles.strip}>
      <div className={styles.stages} role="group" aria-label="Stages of this run">
        {stagesOf(run).map(({ stage, label, state, detail }) => (
          <Button
            key={stage}
            className={`${styles.stage} ${state === 'done' ? styles.done : ''} ${state === 'now' ? styles.now : ''}`}
            aria-expanded={open === stage}
            aria-controls={open === stage ? panelId : undefined}
            aria-current={state === 'now' ? 'step' : undefined}
            onClick={() => setOpen(open === stage ? null : stage)}
          >
            <span>
              {state === 'done' ? '✓ ' : ''}
              {detail ? `${label} ${detail}` : label}
            </span>
            <span className={styles.state}>{state === 'done' ? 'done' : state === 'now' ? 'now' : ''}</span>
          </Button>
        ))}
        <span className={styles.controls}>
          {run.status === 'paused' ? (
            <Button variant="chip" disabled={busy} onClick={onResume}>
              Resume
            </Button>
          ) : run.status === 'ready' ? null : (
            <Button variant="chip" disabled={busy} title="Agents already working go on. Nothing new starts or merges." onClick={onPause}>
              Pause
            </Button>
          )}
          <Button variant="chip" disabled={busy} onClick={onStop}>
            Stop
          </Button>
        </span>
      </div>
      <div className={styles.dim}>
        {[models, `${working} working`, STATUS[run.status]].filter(Boolean).join(' · ')}
        {note && run.status !== 'ready' ? ` · ${note}` : ''}
      </div>
      {open ? (
        <div id={panelId} className={styles.panel}>
          {agents.length ? (
            <ul className={styles.list}>
              {agents.map(({ key, name, task, state }) => (
                <li key={key} className={styles.row}>
                  <div className={styles.agent}>
                    <span>{name}</span>
                    <span className={styles.dim}>{PHASE[state?.phase ?? 'todo']}</span>
                    {task?.ptyId ? (
                      <Button variant="link" title={`Open the terminal of ${name}`} onClick={() => onOpenTerminal(task.ptyId!)}>
                        Open
                      </Button>
                    ) : null}
                  </div>
                  {state?.stuck ? <div className={styles.bad}>{state.stuck}</div> : null}
                  {state?.report?.summary ? <div>{state.report.summary}</div> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {open === 'harness' ? (
            <ul className={styles.list}>
              {run.commands.map((c) => (
                <li key={c.id} className={styles.row}>
                  <CheckCommand check={c} />
                </li>
              ))}
            </ul>
          ) : null}
          {open === 'integrate' ? (
            <>
              <CheckResults rows={checkRows(run)} />
              <Defects run={run} tasks={tasks} defects={run.defects.filter((d) => d.failedCheck)} />
            </>
          ) : null}
          {open === 'review' ? (
            <>
              <div className={styles.dim}>Reviewers: {run.spec.reviewers.join(', ')}</div>
              <Defects run={run} tasks={tasks} defects={run.defects.filter((d) => !d.failedCheck)} />
              {run.defects.some((d) => !d.failedCheck) ? null : <div className={styles.dim}>No findings so far.</div>}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
