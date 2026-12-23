'use client';
// The details dialog of one agent of the board: its own task fields at once, what its transcript,
// its reviews and its run say as they arrive. Read-only; "Open terminal" is the card's own handler.
import { useEffect, useState } from 'react';
import { getAgentDetails, type AgentDetails as Details, type Task } from '../../lib/client/api';
import { formatCount, formatSpan, reviewTimeline, toolsLine } from '../../lib/client/agent-details';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import styles from './AgentDetails.module.scss';

const REFRESH_MS = 10_000;

export type AgentDetailsProps = {
  task: Task;
  modelName?: string; // the model as the board shows it
  onClose: () => void;
  onOpenTerminal?: () => void; // unset = there is no terminal to open
};

export default function AgentDetails({ task, modelName, onClose, onOpenTerminal }: AgentDetailsProps) {
  const [details, setDetails] = useState<Details | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      getAgentDetails(task.id)
        .then((d) => {
          if (cancelled) return;
          setDetails(d);
          setFailed(false);
        })
        .catch(() => {
          if (!cancelled) setFailed(true); // quietly: what is shown stays
        });
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [task.id]);

  const stats = details?.stats;
  const span = stats ? formatSpan(stats.startedAt, stats.lastAt) : null;
  const timeline = details ? reviewTimeline(details.reviews) : [];
  const run = details?.run;
  const report = details?.report;

  return (
    <Modal open onClose={onClose} title="Agent details">
      <div className={styles.body}>
        <h3 className={styles.goal}>{task.name ?? task.goal}</h3>
        {task.name ? <p className={styles.sub}>{task.goal}</p> : null}
        <dl className={styles.facts}>
          {task.role ? <><dt>Role</dt><dd>{task.role}</dd></> : null}
          <dt>Model</dt>
          <dd>{modelName ?? task.model ?? 'default'}</dd>
          {task.branch ? <><dt>Branch</dt><dd className={styles.mono}>{task.branch}</dd></> : null}
        </dl>

        {stats ? (
          <div className={styles.numbers}>
            <Number label="Tool calls" value={String(stats.toolCalls)} />
            <Number label="Turns" value={String(stats.turns)} />
            {stats.tokens != null ? <Number label="Tokens" value={formatCount(stats.tokens)} /> : null}
            {span ? <Number label="Ran for" value={span} /> : null}
          </div>
        ) : details ? (
          <p className={styles.quiet}>No transcript yet</p>
        ) : (
          <p className={styles.quiet}>{failed ? 'Details are not available right now.' : 'Loading...'}</p>
        )}

        {stats && stats.byTool.length ? (
          <section>
            <h4 className={styles.head}>Tools used</h4>
            <p className={styles.mono}>{toolsLine(stats.byTool)}</p>
          </section>
        ) : null}

        {timeline.length ? (
          <section>
            <h4 className={styles.head}>Reviews</h4>
            <ol className={styles.timeline}>
              {timeline.map((r, i) => (
                <li key={i}>
                  <span className={r.problems.length || r.label.endsWith('sent back') ? styles.back : styles.passed}>{r.label}</span>
                  {r.problems.length ? (
                    <ul className={styles.list}>
                      {r.problems.map((p, j) => <li key={j}>{p}</li>)}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        {run ? (
          <section>
            <h4 className={styles.head}>In a run</h4>
            <dl className={styles.facts}>
              <dt>Role</dt><dd>{run.role}</dd>
              <dt>Phase</dt><dd>{run.phase}</dd>
              <dt>Attempts</dt><dd>{run.attempts}</dd>
            </dl>
            {run.stuck ? <p className={styles.back}>stuck: {run.stuck}</p> : null}
            {run.waitsFor ? <p className={styles.quiet}>waits for {run.waitsFor}</p> : null}
          </section>
        ) : null}

        {report ? (
          <section>
            <h4 className={styles.head}>Its last report</h4>
            <p><span className={styles.mono}>{report.status}</span>{report.summary ? `: ${report.summary}` : ''}</p>
            {report.questions?.length ? (
              <ul className={styles.list}>
                {report.questions.map((q, i) => <li key={i}>{q}</li>)}
              </ul>
            ) : null}
          </section>
        ) : null}

        {task.owns?.length ? (
          <section>
            <h4 className={styles.head}>Files it owns</h4>
            <p className={styles.mono}>{task.owns.join(' · ')}</p>
          </section>
        ) : null}

        {task.checks.length ? (
          <section>
            <h4 className={styles.head}>Checks</h4>
            <ul className={styles.list}>
              {task.checks.map((c, i) => (
                <li key={i}>{c.done ? '✓ ' : ''}{c.text}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {onOpenTerminal ? (
          <div className={styles.actions}>
            <Button variant="chip" onClick={onOpenTerminal}>Open terminal</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function Number({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.number}>
      <span className={styles.value}>{value}</span>
      <span className={styles.label}>{label}</span>
    </div>
  );
}
