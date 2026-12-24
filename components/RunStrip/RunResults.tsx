// A run's check results and findings, shown under its strip and when it is ready or stuck.

import { checkName, runAgents, type CheckRow, type Decision, type Defect, type Run } from '../../lib/client/runs';
import type { Task } from '../../lib/client/api';
import styles from './RunStrip.module.scss';

const BY = { command: 'by its command', reviewer: 'by a reviewer', user: 'by you' };
const TONE = { passed: styles.good, failed: styles.bad, accepted: styles.warn, 'not run': styles.dim };

export function CheckResults({ rows }: { rows: CheckRow[] }) {
  return (
    <ul className={styles.list}>
      {rows.map(({ check, state, result, reason }) => (
        <li key={check.id} className={styles.row}>
          <div>
            <span className={TONE[state]}>
              {result?.broken ? 'could not run' : state === 'accepted' ? 'failed' : state}
              {state === 'accepted' ? ', accepted by you' : ''}
            </span> {check.name}
            {result ? (
              <span className={styles.dim}>
                {' '}
                {BY[result.by]}, on {result.commit.slice(0, 8)}
              </span>
            ) : null}
          </div>
          {reason ? <div className={styles.dim}>Reason: {reason}</div> : null}
          {result?.output ? (
            <details>
              <summary className={styles.summary}>Output of {check.name}</summary>
              <pre className={styles.output}>{result.output}</pre>
            </details>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function Defects({ run, tasks, defects }: { run: Run; tasks: Task[]; defects: Defect[] }) {
  const agents = runAgents(run, tasks);
  return (
    <ul className={styles.list}>
      {defects.map((d) => (
        <li key={d.id} className={styles.row}>
          <div>
            <span className={d.accepted ? styles.warn : styles.bad}>{d.accepted ? `accepted by ${d.accepted.by === 'user' ? 'you' : 'the lead'}` : 'open'}</span>{' '}
            {checkName(run, d.check)} <span className={styles.dim}>{d.location}</span>
          </div>
          <div>Expected: {d.expected}</div>
          <div>Actual: {d.actual}</div>
          <div className={styles.dim}>
            {agents.find((a) => a.key === d.owner)?.name ?? d.owner}
            {d.kind === 'other' ? '' : `, ${d.kind}`}
            {d.repeat ? '. It came back after a repair.' : ''}
          </div>
          {d.accepted ? <div className={styles.dim}>Reason: {d.accepted.reason}</div> : null}
        </li>
      ))}
    </ul>
  );
}

export function PolicyDecisions({ list }: { list: Decision[] }) {
  return (
    <ul className={styles.notes}>
      {list.map((d, i) => (
        <li key={i} className={styles.row}>
          <div className={styles.prose}>{d.question}</div>
          <div>Decided: {d.answer}</div>
          {d.why ? <div className={styles.dim}>{d.why}</div> : null}
        </li>
      ))}
    </ul>
  );
}

export function Answers({ list }: { list: Decision[] }) {
  return (
    <ul className={styles.notes}>
      {list.map((d) => (
        <li key={d.at} className={styles.row}>
          <div className={styles.dim}>{d.question}</div>
          <div>You: {d.answer}</div>
        </li>
      ))}
    </ul>
  );
}
