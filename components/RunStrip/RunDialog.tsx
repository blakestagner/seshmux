'use client';
// Everything a run asks the user: approve its commands, answer a question, confirm a check,
// decide about what still fails, read the results, or stop it.

import { useId, useState } from 'react';
import { runAction, type Task } from '../../lib/client/api';
import { blockReasons, answerText, checkName, checkRows, mustChoose, notTested, openFailures, reviewLeftovers, runAgents, stuckReviews, type Run } from '../../lib/client/runs';
import MinorNotes from '../ReviewResult/MinorNotes';
import ReviewResult from '../ReviewResult/ReviewResult';
import CheckCommand, { Command, RUNS_AGENT_CODE } from '../PlanModal/CheckCommand';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import Notice from '../ui/Notice/Notice';
import TextInput from '../ui/TextInput/TextInput';
import { CheckResults, Defects } from './RunResults';
import styles from './RunStrip.module.scss';

export type RunAsk = { runId: string; kind: 'commands' | 'question' | 'blocked' | 'exhausted' | 'ready' | 'stop'; questionId?: string };

export type RunDialogProps = {
  ask: RunAsk;
  run: Run;
  tasks: Task[];
  onAsk: (ask: RunAsk) => void;
  onFinishBranch: () => void;
  onRefresh: () => void; // fetch the run again
  onClose: () => void;
};

const TITLE = {
  commands: 'Approve the check commands',
  question: 'The run has a question',
  blocked: 'The run is blocked',
  exhausted: 'Out of repair rounds',
  ready: 'The run is finished',
  stop: 'Stop this run?',
};

const SEND_BACK = 'send-back';

export default function RunDialog({ ask, run, tasks, onAsk, onFinishBranch, onRefresh, onClose }: RunDialogProps) {
  const radio = useId();
  // The commands as they were when this opened: they may not change under the reader's eyes, and
  // their fingerprint is what gets approved.
  const [read, setRead] = useState(run);
  const [option, setOption] = useState('');
  const [note, setNote] = useState('');
  const [reasonFor, setReasonFor] = useState<string | null>(null); // the failure being accepted, or SEND_BACK
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(action: Parameters<typeof runAction>[1], body?: object, stay = false) {
    setBusy(true);
    setError(null);
    try {
      await runAction(run.id, action, body);
      if (!stay) onClose();
      setReasonFor(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'something went wrong');
    }
    setBusy(false);
    onRefresh();
  }

  const question = run.questions.find((q) => q.id === ask.questionId);
  const changed = ask.kind === 'commands' && run.commandsOffered !== read.commandsOffered;
  const commands = read.commands.filter((c) => c.command);
  const judged = read.commands.length - commands.length;
  const hasHarness = run.spec.agents.some((a) => a.role === 'harness'); // only it can offer new ones
  const failures = openFailures(run);
  const reasons = blockReasons(run, tasks);
  const leftovers = reviewLeftovers(run, tasks);
  const untested = notTested(run, tasks);
  const agentName = question?.agent ? runAgents(run, tasks).find((a) => a.key === question.agent)?.name : undefined;
  const stop = (
    <Button disabled={busy} onClick={() => onAsk({ runId: run.id, kind: 'stop' })}>
      Stop the run
    </Button>
  );

  return (
    <Modal open title={TITLE[ask.kind]} onClose={onClose}>
      <div className={styles.body}>
        {ask.kind === 'commands' ? (
          <>
            <Notice tone="warning">{RUNS_AGENT_CODE}</Notice>
            {read.spec.setup ? (
              <div className={styles.row}>
                <div>Setup, before the checks in a fresh copy of the project:</div>
                <Command text={read.spec.setup} />
              </div>
            ) : null}
            <ul className={styles.list}>
              {commands.map((c) => (
                <li key={c.id} className={styles.row}>
                  <CheckCommand check={c} />
                </li>
              ))}
            </ul>
            {judged ? <div className={styles.dim}>{judged} more without a command. A reviewer judges those.</div> : null}
            <div className={styles.dim}>
              If a command or one of the harness agent&apos;s files changes later, you are asked again.
            </div>
            {reasonFor === SEND_BACK ? (
              <label className={styles.field}>
                <span>What must change?</span>
                <span className={styles.dim}>
                  The harness agent gets this and will offer new commands. None of these runs, and you are asked again.
                </span>
                <TextInput value={note} onChange={setNote} multiline={3} autoFocus />
              </label>
            ) : null}
            {changed ? (
              <div role="alert">
                <Notice tone="warning">
                  The commands changed while you were reading.{' '}
                  <Button
                    variant="link"
                    onClick={() => {
                      setRead(run);
                      setError(null);
                    }}
                  >
                    Show the current ones
                  </Button>
                </Notice>
              </div>
            ) : null}
          </>
        ) : null}

        {ask.kind === 'question' && question ? (
          <>
            {question.check ? <div>{checkName(run, question.check.id)}</div> : null}
            {agentName ? <div className={styles.dim}>From {agentName}</div> : null}
            <div className={styles.prose}>{question.text}</div>
            {question.recommendation ? <div className={styles.prose}>Recommended: {question.recommendation}</div> : null}
            {question.options.length ? (
              <div className={styles.list} role="radiogroup" aria-label="Answer">
                {question.options.map((o) => (
                  <label key={o} className={styles.option}>
                    <input type="radio" name={radio} checked={option === o} onChange={() => setOption(o)} />
                    <span>{o}</span>
                  </label>
                ))}
              </div>
            ) : null}
            <label className={styles.field}>
              <span className={styles.dim}>
                {mustChoose(question) ? 'Note (optional)' : question.options.length ? 'Or answer in your own words, or add to it' : 'Answer'}
              </span>
              <TextInput value={note} onChange={setNote} multiline={3} />
            </label>
          </>
        ) : null}
        {ask.kind === 'question' && !question ? <div>This question is no longer open.</div> : null}

        {ask.kind === 'blocked' ? (
          <>
            <div className={styles.prose}>{reasons.join('\n')}</div>
            <ul className={styles.list}>
              {stuckReviews(run, tasks).map(({ agent, review, refused }) => {
                const key = `${agent.key} ${review.commit}`; // a newer review closes the form
                return (
                  <li key={key} className={styles.failure}>
                    <h4 className={styles.heading}>{agent.name}</h4>
                    <ReviewResult task={{ review, reviewStale: agent.task.reviewStale }} open />
                    {refused ? (
                      <div className={styles.dim}>{refused}</div>
                    ) : reasonFor === key ? (
                      <>
                        <label className={styles.field}>
                          <span>Why is this acceptable?</span>
                          <span className={styles.dim}>
                            The work is merged with these known problems. They stay listed at the end, with your reason.
                          </span>
                          <TextInput value={note} onChange={setNote} multiline={2} autoFocus />
                        </label>
                        <div className={styles.actions}>
                          <Button disabled={busy} onClick={() => setReasonFor(null)}>
                            Don&apos;t accept
                          </Button>
                          <Button
                            disabled={busy || !note.trim()}
                            title={`Accept the work of ${agent.name}`}
                            onClick={() =>
                              void send('accept-review', { agent: agent.key, commit: review.commit, reason: note.trim() }, reasons.length > 1)
                            }
                          >
                            Accept as it is
                          </Button>
                        </div>
                      </>
                    ) : (
                      <div>
                        <Button
                          variant="chip"
                          disabled={busy}
                          title={`Accept the work of ${agent.name}`}
                          onClick={() => {
                            setReasonFor(key);
                            setNote('');
                          }}
                        >
                          Accept as it is…
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className={styles.dim}>The run is paused until you decide, also if an agent is working in its terminal. Before you choose Try again, put right what went wrong. The run then goes on from the same step.</div>
          </>
        ) : null}

        {ask.kind === 'exhausted' ? (
          <>
            {run.note ? <div className={styles.prose}>{run.note}</div> : null}
            <ul className={styles.list}>
              {failures.map(({ target, row, defects }) => {
                const key = 'checkId' in target ? target.checkId : target.defectId;
                const name = row?.check.name ?? `${checkName(run, defects[0].check)}, ${defects[0].location}`;
                return (
                  <li key={key} className={styles.failure}>
                    {row ? <CheckResults rows={[row]} /> : null}
                    <Defects run={run} tasks={tasks} defects={defects} />
                    {reasonFor === key ? (
                      <>
                        <label className={styles.field}>
                          <span className={styles.dim}>Why is this acceptable? The reason is kept with the results.</span>
                          <TextInput value={note} onChange={setNote} multiline={2} autoFocus />
                        </label>
                        <div className={styles.actions}>
                          <Button disabled={busy} onClick={() => setReasonFor(null)}>
                            Don&apos;t accept
                          </Button>
                          <Button
                            disabled={busy || !note.trim()}
                            title={`Accept ${name}`}
                            onClick={() => void send('accept', { reason: note.trim(), ...target }, failures.length > 1)}
                          >
                            Accept as it is
                          </Button>
                        </div>
                      </>
                    ) : (
                      <div>
                        <Button
                          variant="chip"
                          disabled={busy}
                          title={`Accept ${name}`}
                          onClick={() => {
                            setReasonFor(key);
                            setNote('');
                          }}
                        >
                          Accept…
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className={styles.dim}>The run goes on by itself once everything here is accepted.</div>
          </>
        ) : null}

        {ask.kind === 'ready' ? (
          <>
            <h4 className={styles.heading}>Checks</h4>
            <CheckResults rows={checkRows(run)} />
            <h4 className={styles.heading}>Open risks and accepted findings</h4>
            {run.defects.length ? <Defects run={run} tasks={tasks} defects={run.defects} /> : null}
            {leftovers.accepted.length ? (
              <ul className={styles.list}>
                {leftovers.accepted.map((a, i) => (
                  <li key={i} className={styles.row}>
                    <div>
                      <span className={styles.warn}>accepted by you</span> {a.text} <span className={styles.dim}>{a.name}</span>
                    </div>
                    <div className={styles.dim}>Reason: {a.reason}</div>
                  </li>
                ))}
              </ul>
            ) : null}
            {run.defects.length || leftovers.accepted.length || leftovers.minor.length ? null : <div>None</div>}
            <MinorNotes notes={leftovers.minor} />
            <h4 className={styles.heading}>Not tested</h4>
            {untested.length ? (
              <ul className={styles.list}>
                {untested.map((u, i) => (
                  <li key={i} className={styles.row}>
                    {u.text} <span className={styles.dim}>{u.name}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div>The agents reported nothing.</div>
            )}
          </>
        ) : null}

        {ask.kind === 'stop' ? (
          <div className={styles.prose}>
            No more agents start, and nothing more is checked or merged. Terminals stay open and nothing is deleted: the
            shared branch and every agent&apos;s work stay where they are. A stopped run cannot be
            resumed. Approving the plan again starts a new one.
          </div>
        ) : null}

        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}

        <div className={styles.actions}>
          <Button onClick={onClose}>{ask.kind === 'ready' ? 'Close' : 'Cancel'}</Button>
          {ask.kind === 'blocked' || ask.kind === 'exhausted' ? stop : null}
          {ask.kind === 'commands' && reasonFor === SEND_BACK ? (
            <Button
              variant="primary"
              disabled={busy || changed || !note.trim()}
              onClick={() => void send('send-back-commands', { reason: note.trim() })}
            >
              Send back
            </Button>
          ) : null}
          {ask.kind === 'commands' && reasonFor !== SEND_BACK ? (
            <>
              {hasHarness ? (
                <Button disabled={busy || changed} onClick={() => setReasonFor(SEND_BACK)}>
                  Send back…
                </Button>
              ) : null}
              <Button
                variant="primary"
                disabled={busy || changed || !read.commandsOffered}
                onClick={() => void send('approve-commands', { hash: read.commandsOffered })}
              >
                Approve and run
              </Button>
            </>
          ) : null}
          {ask.kind === 'question' && question ? (
            <Button
              variant="primary"
              disabled={busy || (mustChoose(question) ? !option : !answerText(option, note))}
              onClick={() => void send('answer', { questionId: question.id, text: answerText(option, note) })}
            >
              Send answer
            </Button>
          ) : null}
          {ask.kind === 'blocked' ? (
            <Button variant="primary" disabled={busy || run.status !== 'blocked'} onClick={() => void send('resume')}>
              Try again
            </Button>
          ) : null}
          {ask.kind === 'exhausted' ? (
            <>
              <Button variant="primary" disabled={busy} onClick={() => void send('retry')}>
                One more round
              </Button>
            </>
          ) : null}
          {ask.kind === 'ready' ? (
            <Button variant="primary" onClick={onFinishBranch}>
              Finish branch
            </Button>
          ) : null}
          {ask.kind === 'stop' ? (
            <Button variant="primary" disabled={busy} onClick={() => void send('stop')}>
              Stop the run
            </Button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
