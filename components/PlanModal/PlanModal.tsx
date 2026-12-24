'use client';
// Read, edit and approve a project's plan: the contract its agents work to, and the shared
// branch their reviewed work is combined on, and, for a run, its agents, models and checks.
// Approving saves exactly what is shown here.

import { useState } from 'react';
import { savePlan, type Plan } from '../../lib/client/api';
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

const PLACEHOLDER = `Goal:
Decisions:
Must not change:
Out of scope:
Done when:`;

export default function PlanModal({ project, plan, running, onClose }: PlanModalProps) {
  const [contract, setContract] = useState(plan?.contract ?? '');
  const [branch, setBranch] = useState(plan?.branch ?? '');
  const [spec, setSpec] = useState(plan?.spec);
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
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not save the plan');
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Plan for ${project.name}`} onClose={onClose}>
      <div className={styles.body}>
        <label className={styles.field}>
          <span className={styles.label}>Contract. Every agent and reviewer in this project is given it.</span>
          <TextInput value={contract} onChange={setContract} multiline={14} autoFocus placeholder={PLACEHOLDER} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            {plan?.dir
              ? 'Shared branch. To change it, finish this one first.'
              : 'Shared branch (optional). New agents start from it, and work that passes review is merged into it. Your own branch is never touched.'}
          </span>
          <TextInput value={branch} onChange={setBranch} disabled={!!plan?.dir} placeholder="feature/my-change" />
        </label>
        {spec ? <PlanSpec spec={spec} onChange={setSpec} /> : null}
        {plan?.notChecked?.length ? (
          <Notice tone="warning">
            Not checked: {plan.notChecked.join(', ')}. No check runs these scripts of the project.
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
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || (removing && !plan) || !!unset} onClick={() => void save()}>
            {removing && plan ? 'Remove plan' : spec && !running ? 'Approve and start' : 'Approve plan'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
