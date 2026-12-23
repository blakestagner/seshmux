'use client';
// "What it made": the agent's own report, the files its branch changed, and one file's diff.
import { useEffect, useState } from 'react';
import { getAgentFileDiff, type AgentDetails } from '../../lib/client/api';
import { filesLabel, summaryParts } from '../../lib/client/agent-details';
import { parseUnifiedDiff, type DiffLine } from '../../lib/client/diff';
import { DiffView } from '../ChangesPanel/ChangesPanel';
import Modal from '../ui/Modal/Modal';
import styles from './MadeSection.module.scss';

type Props = {
  taskId: string;
  details: AgentDetails;
  diffOf: string | null;
  onDiff: (path: string | null) => void;
};

export default function MadeSection({ taskId, details, diffOf, onDiff }: Props) {
  const { report, work } = details;
  if (!report && !work) return null;
  const parts = report?.summary ? summaryParts(report.summary) : [];
  return (
    <section>
      <h4 className={styles.head}>What it made</h4>

      {report ? (
        <div className={styles.block}>
          <p>
            <span className={`${styles.pill} ${report.status === 'done' ? styles.done : styles.blocked}`}>{report.status}</span>
          </p>
          {parts.length > 1 ? (
            <ul className={styles.list}>
              {parts.map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          ) : parts.length ? (
            <p>{parts[0]}</p>
          ) : null}
          {report.notTested?.length ? (
            <>
              <h5 className={`${styles.sub} ${styles.waiting}`}>Not tested</h5>
              <ul className={`${styles.list} ${styles.waiting}`}>
                {report.notTested.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            </>
          ) : null}
          {report.commands?.length ? (
            <>
              <h5 className={styles.sub}>Checks it named</h5>
              <ul className={styles.rows}>
                {report.commands.map((c) => (
                  <li key={c.checkId}>
                    <code className={styles.command}>{c.command}</code>
                    <span className={styles.expect}>expected to {c.expect}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {report.questions?.length ? (
            <>
              <h5 className={styles.sub}>Questions</h5>
              <ul className={styles.list}>
                {report.questions.map((q, i) => <li key={i}>{q}</li>)}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}

      {work ? (
        <div className={styles.block}>
          <h5 className={styles.sub}>Files changed{work.fileCount ? ` (${work.fileCount})` : ''}</h5>
          {work.gone ? (
            <p className={styles.quiet}>Its branch is gone.</p>
          ) : (
            <>
              {work.files.length ? (
                <ul className={styles.rows}>
                  {work.files.map((f) => (
                    <li key={f.path}>
                      <button type="button" className={styles.file} title={`${f.path} (${f.status}): show the diff`} onClick={() => onDiff(f.path)}>
                        <span className={styles.path}>{f.path}</span>
                        <span className={styles.status}>{f.status}</span>
                        <span className={styles.added}>+{f.added}</span>
                        <span className={styles.removed}>−{f.removed}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.quiet}>No committed changes yet.</p>
              )}
              {work.fileCount > work.files.length ? (
                <p className={styles.quiet}>Showing {work.files.length} of {filesLabel(work.fileCount)}.</p>
              ) : null}
              {work.commitCount ? (
                <>
                  <h5 className={styles.sub}>{work.commitCount} commit{work.commitCount === 1 ? '' : 's'}</h5>
                  <ul className={styles.commits}>
                    {work.commits.map((c) => (
                      <li key={c.hash}>
                        <code className={styles.hash}>{c.hash}</code> {c.subject}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {diffOf ? <FileDiff taskId={taskId} path={diffOf} onClose={() => onDiff(null)} /> : null}
    </section>
  );
}

function FileDiff({ taskId, path, onClose }: { taskId: string; path: string; onClose: () => void }) {
  const [diff, setDiff] = useState<{ lines: DiffLine[]; truncated: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getAgentFileDiff(taskId, path)
      .then((d) => !cancelled && setDiff({ lines: parseUnifiedDiff(d.diff), truncated: d.truncated }))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [taskId, path]);

  return (
    <Modal open wide onClose={onClose} title={path}>
      {!diff ? (
        <p className={styles.quiet}>{failed ? 'The diff is not available right now.' : 'Loading...'}</p>
      ) : diff.lines.length ? (
        <>
          <DiffView lines={diff.lines} lang={null} hl={null} />
          {diff.truncated ? <p className={styles.quiet}>The diff is cut at 200 KB.</p> : null}
        </>
      ) : (
        <p className={styles.quiet}>No lines to show (a binary or empty file).</p>
      )}
    </Modal>
  );
}
