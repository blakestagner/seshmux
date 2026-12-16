'use client';
// Read, edit and approve a project's plan: the contract its agents work to, and the shared
// branch their reviewed work is combined on. Approving saves exactly the text shown here.

import { useState } from 'react';
import { savePlan, type Plan } from '../../lib/client/api';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import TextInput from '../ui/TextInput/TextInput';
import styles from './PlanModal.module.scss';

type PlanModalProps = {
  project: { id: string; name: string };
  plan?: Plan;
  onClose: () => void;
};

const PLACEHOLDER = `Goal:
Decisions:
Must not change:
Out of scope:
Done when:`;

export default function PlanModal({ project, plan, onClose }: PlanModalProps) {
  const [contract, setContract] = useState(plan?.contract ?? '');
  const [branch, setBranch] = useState(plan?.branch ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removing = !contract.trim() && !branch.trim();

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await savePlan(project.id, contract, branch);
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
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.actions}>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || (removing && !plan)} onClick={() => void save()}>
            {removing && plan ? 'Remove plan' : 'Approve plan'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
