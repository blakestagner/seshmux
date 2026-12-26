'use client';
// Everything a run asks the user: approve its commands, answer a question, confirm a check,
// decide about what still fails, read the results, or stop it.

import { useId, useState } from 'react';
import { ConnectionLost, runAction, type Task } from '../../lib/client/api';
import type { LeadState } from '../../lib/client/needs-you';
import { useDraft } from '../../lib/client/use-draft';
import { blockReasons, answerText, checkName, checkRows, mustChoose, notTested, openFailures, reviewLeftovers, runAgents, stuckReviews, userAnswers, type Run } from '../../lib/client/runs';
import MinorNotes from '../ReviewResult/MinorNotes';
import ReviewResult from '../ReviewResult/ReviewResult';
import CheckCommand, { Command, RUNS_AGENT_CODE } from '../PlanModal/CheckCommand';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import Notice from '../ui/Notice/Notice';
import TextInput from '../ui/TextInput/TextInput';
import { Answers, CheckResults, Defects, PolicyDecisions } from './RunResults';
import styles from './RunStrip.module.scss';

export type RunAsk = { runId: string; kind: 'commands' | 'question' | 'blocked' | 'exhausted' | 'ready' | 'stop'; questionId?: string };

export type RunDialogProps = {
  ask: RunAsk;
  run: Run;
  projectName: string;
  tasks: Task[];
  offline: boolean; // the server does not answer now
  lead: LeadState;
  onReopenLead: () => Promise<void>;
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
const CHANGE_MAX = 4000; // the server's limit

export default function RunDialog({ ask, run, projectName, tasks, offline, lead, onReopenLead, onAsk, onFinishBranch, onRefresh, onClose }: RunDialogProps) {
  const radio = useId();
  // The commands as they were when this opened: they may not change under the reader's eyes, and
  // their fingerprint is what gets approved.
  const [read, setRead] = useState(run);
  const [option, setOption] = useState('');
  const [reasonFor, setReasonFor] = useState<string | null>(null); // the failure being accepted, or SEND_BACK
  // Which stop of the run this is, as it was opened: a later one must not show what was typed for this one.
  const [stopId] = useState(ask.questionId ?? (ask.kind === 'commands' ? run.commandsOffered : `${run.stage} ${run.note ?? ''}`));
  const [note, setNote] = useDraft(`run ${run.id} ${ask.kind} ${stopId} ${reasonFor ?? ''}`);
  const [sending, setBusy] = useState(false);
  const busy = sending || offline;
  const [unsure, setUnsure] = useState(false); // sent, but no answer came back
  const [error, setError] = useState<string | null>(null);

  const send = (action: Parameters<typeof runAction>[1], body?: object, stay = false) =>
    attempt(async () => {
      await runAction(run.id, action, body);
      setNote(''); // it arrived
    }, stay);

  async function attempt(action: () => Promise<unknown>, stay: boolean) {
    setBusy(true);
    setError(null);
    setUnsure(false);
    try {
      await action();
      if (!stay) onClose();
      setReasonFor(null);
    } catch (e) {
      if (e instanceof ConnectionLost) setUnsure(true);
      else setError(e instanceof Error ? e.message : 'something went wrong');
    }
    setBusy(false);
    onRefresh();
  }

  const open = run.questions.find((q) => q.id === ask.questionId);
  // Kept as it was: an answered question leaves the run, and with it what was typed here would go.
  const [asked] = useState(open);
  const question = open ?? asked;
  const changed = ask.kind === 'commands' && run.commandsOffered !== read.commandsOffered;
  const commands = read.commands.filter((c) => c.command);
  const judged = read.commands.length - commands.length;
  const hasHarness = run.spec.agents.some((a) => a.role === 'harness'); // only it can offer new ones
  const failures = openFailures(run);
  const reasons = blockReasons(run, tasks);
  const leftovers = reviewLeftovers(run, tasks);
  const answers = userAnswers(run);
  const byPolicy = (run.decisions ?? []).filter((d) => d.by === 'policy');
  const movedOn = ask.kind === 'ready' && run.status !== 'ready'; // such as when a change was asked for
  const untested = notTested(run, tasks);
  const agentName = question?.agent ? runAgents(run, tasks).find((a) => a.key === question.agent)?.name : undefined;
  const stop = (
    <Button disabled={busy} onClick={() => onAsk({ runId: run.id, kind: 'stop' })}>
      Stop the run
    </Button>
  );

  return (
    <Modal open title={`${projectName}: ${TITLE[ask.kind]}`} onClose={onClose}>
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
        {ask.kind === 'question' && !open ? (
          <div role="status">
            {unsure
              ? 'Your answer arrived, or the question was answered elsewhere: it is no longer open.'
              : 'This question is no longer open.'}
          </div>
        ) : null}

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
                          onClick={() => setReasonFor(key)}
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
                          onClick={() => setReasonFor(key)}
                        >
                          Accept…
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {failures.length ? <div className={styles.dim}>The run goes on by itself once everything here is accepted.</div> : null}
          </>
        ) : null}

        {ask.kind === 'ready' ? (
          <>
            <div className={styles.prose}>
              The work is on {run.branch}. Your own branch was not changed. &quot;Finish branch&quot; lets you merge it or keep it for later.
            </div>
            {byPolicy.length ? (
              <>
                <h4 className={styles.heading}>Decided without asking you</h4>
                <PolicyDecisions list={byPolicy} />
              </>
            ) : null}
            <h4 className={styles.heading}>Checks</h4>
            <CheckResults rows={checkRows(run)} />
            <h4 className={styles.heading}>Open risks and accepted findings</h4>
            {run.notChecked?.length ? (
              <div>
                <span className={styles.warn}>Not checked:</span> {run.notChecked.join(', ')}. No check runs these scripts of the project without extra options, so whether all of what they cover works is not known.
              </div>
            ) : run.notChecked ? (
              <div>No build, lint, typecheck or test script of the project is left out of the checks.</div>
            ) : (
              <div>Only the checks above ran. Whether anything else works, such as a build they don&apos;t include, is not known.</div>
            )}
            {run.unsigned ? (
              <div>
                <span className={styles.warn}>Not signed:</span> {run.unsigned} {run.unsigned === 1 ? 'merge' : 'merges'} on this branch, although the project signs its commits. The signing program did not answer. A repository that requires signatures refuses them.
              </div>
            ) : null}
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
            {run.defects.length || leftovers.accepted.length || leftovers.minor.length ? null : (
              <div>The reviews left no findings.</div>
            )}
            <MinorNotes
              old
              notes={leftovers.minor.map(({ name, text, commit, at }) => ({
                text,
                from: `${name}, on ${commit.slice(0, 8)}, ${new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`,
              }))}
            />
            {answers.unsure.length ? (
              <>
                <h4 className={styles.heading}>Your answers after the checks</h4>
                <div className={styles.dim}>It is not known whether these were carried out. If one was not, ask for it below.</div>
                <Answers list={answers.unsure} />
              </>
            ) : null}
            {answers.others.length ? (
              <details>
                <summary className={styles.summary}>
                  {answers.others.length} {answers.unsure.length ? 'other ' : ''}answer{answers.others.length === 1 ? '' : 's'} of yours
                </summary>
                <Answers list={answers.others} />
              </details>
            ) : null}
            {untested.length ? (
              <details>
                <summary className={styles.summary}>
                  {untested.length} note{untested.length === 1 ? '' : 's'} from the agents, written before the final checks
                </summary>
                <div className={styles.dim}>What each agent had not tested in its own work. Some of it may be solved since.</div>
                <ul className={styles.notes}>
                  {untested.map((u, i) => (
                    <li key={i} className={styles.row}>
                      <div>
                        <span className={styles.dim}>{u.name}:</span> {u.text}
                      </div>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            <h4 className={styles.heading}>Should something still change?</h4>
            {movedOn ? (
              <div role="status">
                {unsure ? 'Your change arrived: the run goes on.' : 'The run goes on, so it is not finished now.'} Its results come back here when it is ready again.
              </div>
            ) : null}
            <label className={styles.field}>
              <span className={styles.dim}>
                Want something changed? Describe it here, or ask the lead in its terminal. An agent makes the change, the checks run again, and the run comes back to Ready.
              </span>
              <TextInput value={note} onChange={setNote} multiline={3} placeholder="What should change?" />
            </label>
            {note.trim().length > CHANGE_MAX ? (
              <div className={styles.warn}>
                At most {CHANGE_MAX} characters. This has {note.trim().length}.
              </div>
            ) : null}
            {movedOn || lead === 'running' ? null : (
              <div className={styles.row}>
                <div>
                  {lead === 'closed'
                    ? 'The lead agent is closed, so nothing happens until it is open again.'
                    : lead === 'unknown'
                      ? "seshmux can't tell whether the lead agent is still running. If it is not, nothing happens until you reopen it."
                      : 'The lead agent is closed and can’t be reopened. Once you ask for the change, Needs you offers to start a new one.'}
                </div>
                {lead === 'gone' ? null : (
                  <div>
                    <Button variant="chip" disabled={busy} onClick={() => void attempt(onReopenLead, true)}>
                      Reopen lead
                    </Button>
                  </div>
                )}
              </div>
            )}
            <div className={styles.actions}>
              <Button
                disabled={busy || movedOn || !note.trim() || note.trim().length > CHANGE_MAX}
                onClick={() => void send('ask-change', { text: note.trim() })}
              >
                Ask for a change
              </Button>
            </div>
          </>
        ) : null}

        {ask.kind === 'stop' ? (
          <div className={styles.prose}>
            No more agents start, and nothing more is checked or merged. Terminals stay open and nothing is deleted: the
            shared branch and every agent&apos;s work stay where they are. A stopped run cannot be
            resumed. Approving the plan again starts a new one.
          </div>
        ) : null}

        {offline ? (
          <Notice tone="warning">The connection to seshmux is lost. Trying again… What you typed is kept.</Notice>
        ) : unsure && (ask.kind !== 'question' || open) && !movedOn ? (
          <Notice tone="warning">The connection was lost while sending, so this may not have arrived. Send it again if it is still asked here.</Notice>
        ) : null}
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}

        <div className={styles.actions}>
          <Button
            onClick={() => {
              if (ask.kind !== 'ready') setNote('');
              onClose();
            }}
          >
            {ask.kind === 'ready' ? 'Close' : 'Cancel'}
          </Button>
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
          {ask.kind === 'question' && open ? (
            <Button
              variant="primary"
              disabled={busy || (mustChoose(open) ? !option : !answerText(option, note))}
              onClick={() => void send('answer', { questionId: open.id, text: answerText(option, note) })}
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
            <Button variant="primary" disabled={movedOn} onClick={onFinishBranch}>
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
