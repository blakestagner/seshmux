'use client';
// 3-way finish prompt for a workspace session (Spec 1): Merge / Keep / Discard.
// Never silent-discard uncommitted work — Discard with a dirty tree requires a
// typed confirm, same posture as any other destructive-action affordance.

import { useState } from 'react';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import Notice from '../ui/Notice/Notice';
import TextInput from '../ui/TextInput/TextInput';
import OptionRow from '../ui/OptionRow/OptionRow';
import ReviewResult from '../ReviewResult/ReviewResult';
import type { Task, WorkspaceFinishMode } from '../../lib/client/api';
import styles from './WorkspaceFinishPrompt.module.scss';

export type WorkspaceFinishPromptProps = {
  open: boolean;
  branch: string;
  filesChanged: number;
  busy?: boolean;
  error?: string | null;
  task?: Task; // the saved task this workspace belongs to
  blocked?: string; // why it can't be finished now; then nothing is offered
  note?: string; // something to know before choosing
  // Set once it is finished and there is something to read about it: only that shows, until closed.
  result?: string;
  // force is true only for a discard past the typed-confirm gate (dirty tree) —
  // the caller passes it straight through to the server's own dirty guard.
  onFinish: (mode: WorkspaceFinishMode, force: boolean) => void;
  onClose: () => void;
};

const CONFIRM_WORD = 'discard';

export default function WorkspaceFinishPrompt({
  open,
  branch,
  filesChanged,
  busy,
  error,
  task,
  blocked,
  note,
  result,
  onFinish,
  onClose,
}: WorkspaceFinishPromptProps) {
  const [confirmText, setConfirmText] = useState('');
  // The server also asks for the confirmation when commits would be lost, which only it can tell.
  const dirty = filesChanged > 0;
  const mustConfirm = dirty || /requires force/i.test(error ?? '');

  if (!open) return null;

  const discardReady = !mustConfirm || confirmText.trim().toLowerCase() === CONFIRM_WORD;

  if (result) {
    return (
      <Modal open title="Workspace finished" onClose={onClose}>
        <div className={styles.meta}>{branch}</div>
        <Notice tone="warning" className={styles.result}>
          {result}
        </Notice>
        <div className={styles.foot}>
          <Button onClick={onClose}>Close</Button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open title="Finish workspace" onClose={() => !busy && onClose()}>
      <div className={styles.meta}>
        {branch} · {filesChanged} file{filesChanged === 1 ? '' : 's'} changed
      </div>

      {task ? (
        <div className={styles.review}>
          {task.review ? null : <div className={styles.unreviewed}>This work has not been reviewed.</div>}
          <ReviewResult task={task} open />
        </div>
      ) : null}

      {blocked ? <div className={styles.note}>{blocked}</div> : null}
      {blocked ? null : (
        <>
          {note ? <div className={styles.note}>{note}</div> : null}

          <OptionRow
            icon="⇄"
            title="Merge into your project"
            desc="into the branch your project folder is on now · git merge --no-ff · removes the worktree"
            disabled={busy}
            onClick={() => onFinish('merge', false)}
          />

          <OptionRow
            icon="⎇"
            title="Keep branch, remove worktree"
            desc="branch survives · come back to it later"
            disabled={busy}
            onClick={() => onFinish('keep', false)}
          />

          <OptionRow
            icon="✕"
            title="Discard everything"
            desc="deletes the branch AND the worktree — cannot be undone"
            danger
            disabled={busy || !discardReady}
            onClick={() => onFinish('discard', mustConfirm)}
          />

          {mustConfirm ? (
            <label className={styles.confirmRow}>
              <span className={styles.confirmLabel}>
                {dirty ? 'Uncommitted changes' : 'Work on this branch only'} — type “{CONFIRM_WORD}” to enable discard
              </span>
              <TextInput value={confirmText} onChange={setConfirmText} placeholder={CONFIRM_WORD} />
            </label>
          ) : null}
        </>
      )}

      {error ? (
        <div className={styles.error} role="alert">
          {error}
        </div>
      ) : null}

      <div className={styles.foot}>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
      </div>
    </Modal>
  );
}
