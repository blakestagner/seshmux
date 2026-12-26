'use client';
// Read, edit and approve a project's plan: the contract its agents work to, and the shared
// branch their reviewed work is combined on, and, for a run, its agents, models and checks.
// Approving saves exactly what is shown here.

import { useState } from 'react';
import { savePlan, type Plan } from '../../lib/client/api';
import { useDraft } from '../../lib/client/use-draft';
import { cleanSpec, missingModel } from '../../lib/client/run-plan';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import Notice from '../ui/Notice/Notice';
import TextInput from '../ui/TextInput/TextInput';
import PlanSpec from './PlanSpec';
import styles from './PlanModal.module.scss';

type PlanModalProps = {
  project: { id: string; name: string };
  plan?: Plan;
  running?: boolean; // the project has an active run
  onClose: () => void;
};

type Edit = { contract: string; branch: string; spec: Plan['spec']; from: string };

const PLACEHOLDER = `Goal:
Decisions:
Must not change:
Out of scope:
Done when:`;

export default function PlanModal({ project, plan, running, onClose }: PlanModalProps) {
  // `from` = the saved plan these edits began with, to notice that the lead saved another one.
  const from = JSON.stringify([plan?.contract, plan?.branch, plan?.spec]);
  const saved: Edit = { contract: plan?.contract ?? '', branch: plan?.branch ?? '', spec: plan?.spec, from };
  const [draft, setDraft] = useDraft(`plan ${project.id}`);
  const [restored, setRestored] = useState(!!draft);
  const [edit, setEdit] = useState<Edit>(() => (draft ? JSON.parse(draft) : saved));
  const { contract, branch, spec } = edit;
  function change(part: Partial<Edit>) {
    const next = { ...edit, ...part };
    setEdit(next);
    setDraft(JSON.stringify(next));
  }
  function showSaved() {
    setEdit(saved);
    setDraft('');
    setRestored(false);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removing = !contract.trim() && !branch.trim();

  const checksEdited = JSON.stringify(spec?.checks) !== JSON.stringify(plan?.spec?.checks);
  const unset = spec && !removing ? missingModel(spec) : null;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await savePlan(project.id, contract, branch, removing || !spec ? undefined : cleanSpec(spec));
      setDraft('');
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not save the plan');
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Plan for ${project.name}`} onClose={onClose}>
      <div className={styles.body}>
        {edit.from !== from && !busy ? (
          <div role="alert">
            <Notice tone="warning">
              The saved plan changed after you opened this one. Approving replaces it with what is shown here.{' '}
              <Button variant="link" onClick={showSaved}>
                Show the saved one
              </Button>
            </Notice>
          </div>
        ) : restored ? (
          <Notice>
            These are your changes from before, not saved yet.{' '}
            <Button variant="link" onClick={showSaved}>
              Discard them
            </Button>
          </Notice>
        ) : null}
        <label className={styles.field}>
          <span className={styles.label}>Contract. Every agent and reviewer in this project is given it.</span>
          <TextInput value={contract} onChange={(v) => change({ contract: v })} multiline={14} autoFocus placeholder={PLACEHOLDER} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            {plan?.dir
              ? 'Shared branch. To change it, finish this one first.'
              : 'Shared branch (optional). New agents start from it, and work that passes review is merged into it. Your own branch is never touched.'}
          </span>
          <TextInput value={branch} onChange={(v) => change({ branch: v })} disabled={!!plan?.dir} placeholder="feature/my-change" />
        </label>
        {spec ? <PlanSpec spec={spec} onChange={(v) => change({ spec: v })} /> : null}
        {plan?.notChecked?.length ? (
          <Notice tone="warning">
            Not checked: {plan.notChecked.join(', ')}. No check runs these scripts of the project without extra options.
            {checksEdited ? ' This is about the plan as it was saved, not your changes to it.' : ''}
          </Notice>
        ) : null}
        {unset ? <div className={styles.line}>Choose a model for {unset} to approve this plan.</div> : null}
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.actions}>
          <Button
            onClick={() => {
              setDraft('');
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || (removing && !plan) || !!unset} onClick={() => void save()}>
            {removing && plan ? 'Remove plan' : spec && !running ? 'Approve and start' : 'Approve plan'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
