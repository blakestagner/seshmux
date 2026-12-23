'use client';
// The details of one agent of the board: its own task fields at once, what its transcript, its
// reviews and its run say as they arrive. A panel beside the board on a wide screen, a dialog on a
// narrow one. Read-only; "Open terminal" is the card's own handler.
import { useEffect, useRef, useState } from 'react';
import { getAgentDetails, type AgentDetails as Details, type Task } from '../../lib/client/api';
import { formatCount, formatSpan, toolsLine, wayTimeline } from '../../lib/client/agent-details';
import Button from '../ui/Button/Button';
import IconButton from '../ui/IconButton/IconButton';
import Modal from '../ui/Modal/Modal';
import MadeSection from './MadeSection';
import styles from './AgentDetails.module.scss';

const REFRESH_MS = 10_000;

export type AgentDetailsProps = {
  task: Task;
  docked: boolean; // a panel beside the board instead of a dialog
  questions: string[]; // what it waits for the user to say (answered under Needs you)
  modelName?: string; // the model as the board shows it
  onClose: () => void;
  onOpenTerminal?: () => void; // unset = there is no terminal to open
};

export default function AgentDetails({ task, docked, questions, modelName, onClose, onOpenTerminal }: AgentDetailsProps) {
  const [details, setDetails] = useState<Details | null>(null);
  const [failed, setFailed] = useState(false);
  const [diffOf, setDiffOf] = useState<string | null>(null); // the file whose diff is open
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
    // Not while nobody looks, and at once when somebody does again.
    const t = setInterval(() => !document.hidden && void load(), REFRESH_MS);
    const onVisible = () => !document.hidden && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [task.id]);

  // Beside the board it takes the focus, and gives it back when it closes, as the dialog does.
  const panelRef = useRef<HTMLElement>(null);
  // Read while rendering: nothing has moved the focus yet.
  const [opener] = useState(() => document.activeElement);
  useEffect(() => {
    if (!docked) return;
    const panel = panelRef.current!;
    panel.focus();
    return () => {
      setTimeout(() => {
        if (panel.isConnected) return; // only React running the effect twice in development
        if (document.activeElement && document.activeElement !== document.body) return; // it is elsewhere already
        // A card that changed column is a new element: then its card or chip.
        const to = opener?.isConnected ? opener : document.querySelector(`[data-flip-id="${CSS.escape(task.id)}"]`);
        if (to instanceof HTMLElement) to.focus();
      });
    };
  }, [docked, opener, task.id]);

  // The dialog closes itself on Escape. Read in the capture phase: a dialog on top of the panel
  // takes the key, and is still there to be seen.
  useEffect(() => {
    if (!docked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"][aria-modal="true"]')) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [docked, onClose]);

  const stats = details?.stats;
  const span = stats ? formatSpan(stats.startedAt, stats.lastAt) : null;
  const way = wayTimeline(task, details);
  const recent = stats?.recent ?? [];
  const run = details?.run;

  const body = (
    <div className={styles.body}>
      {questions.length ? (
        <section className={styles.asks}>
          <h4 className={styles.head}>It asks you</h4>
          {questions.map((q, i) => <p key={i}>{q}</p>)}
          <p className={styles.quiet}>Answer under Needs you</p>
        </section>
      ) : null}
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

      {details ? <MadeSection taskId={task.id} details={details} diffOf={diffOf} onDiff={setDiffOf} /> : null}

      {stats && stats.byTool.length ? (
        <section>
          <h4 className={styles.head}>Tools used</h4>
          <p className={styles.mono}>{toolsLine(stats.byTool)}</p>
        </section>
      ) : null}

      <section>
        <h4 className={styles.head}>Its way so far</h4>
        <ol className={styles.timeline}>
          {way.map((s, i) => (
            <li key={i} className={`${styles.step} ${styles[s.tone]}`}>
              <span className={styles.stepLabel}>{s.label}</span>
              {s.at != null ? <span className={styles.quiet}> {formatWhen(s.at)}</span> : null}
              {s.problems.length ? (
                <ul className={styles.list}>
                  {s.problems.map((p, j) => <li key={j}>{p}</li>)}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      {run ? (
        <section>
          <h4 className={styles.head}>In a run</h4>
          <dl className={styles.facts}>
            <dt>Role</dt><dd>{run.role}</dd>
            <dt>Phase</dt><dd>{run.phase}</dd>
            <dt>Attempts</dt><dd>{run.attempts}</dd>
          </dl>
          {run.stuck ? <p className={styles.stuck}>stuck: {run.stuck}</p> : null}
          {run.waitsFor ? <p className={styles.quiet}>waits for {run.waitsFor}</p> : null}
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

      {recent.length ? (
        <section>
          <h4 className={styles.head}>Tool calls, newest first</h4>
          <ol className={styles.calls}>
            {recent.map((c, i) => (
              <li key={i}>
                <span className={styles.callTime}>{c.at != null ? formatWhen(c.at) : ''}</span>
                <span className={styles.callName} title={c.name}>{c.name}</span>
                <span className={styles.callText} title={c.summary}>{c.summary}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {onOpenTerminal ? (
        <div className={styles.actions}>
          <Button variant="chip" onClick={onOpenTerminal}>Open terminal</Button>
        </div>
      ) : null}
    </div>
  );

  if (!docked) {
    // Escape reaches both dialogs: while a diff is open on top, it closes only that.
    return (
      <Modal open onClose={diffOf ? () => {} : onClose} title="Agent details">
        {body}
      </Modal>
    );
  }
  return (
    <aside ref={panelRef} className={styles.panel} aria-label="Agent details" tabIndex={-1}>
      <div className={styles.panelHead}>
        <h2 className={styles.panelTitle}>Agent details</h2>
        <IconButton label="Close" onClick={onClose}>×</IconButton>
      </div>
      <div className={styles.panelBody}>{body}</div>
    </aside>
  );
}

/** "11:53" today, "Dec 22, 11:53" before that. */
function formatWhen(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

function Number({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.number}>
      <span className={styles.value}>{value}</span>
      <span className={styles.label}>{label}</span>
    </div>
  );
}
