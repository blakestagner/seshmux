'use client';
// A run waits for a lead agent that can't be reopened: start another one in its place.

import { useState } from 'react';
import type { ClosedLead } from '../../lib/client/api';
import { useCanLead } from '../../lib/client/models';
import ModelSelect from '../ModelSelect/ModelSelect';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import styles from './NewLeadModal.module.scss';

export type NewLeadModalProps = {
  projectName: string;
  old?: ClosedLead; // the lead it replaces, when that is known
  onStart: (model: string) => void;
  onClose: () => void;
};

export default function NewLeadModal({ projectName, old, onStart, onClose }: NewLeadModalProps) {
  const canLead = useCanLead();
  const provider = canLead?.[0]; // the one the server starts
  const [picked, setPicked] = useState<string | null>(null);
  // The old model is a choice only if the new lead is the same agent.
  const model = picked ?? (old?.provider === provider ? old?.model : undefined) ?? '';
  return (
    <Modal open title={`New lead agent for ${projectName}`} onClose={onClose}>
      <div className={styles.body}>
        <p className={styles.text}>
          It takes the place of the lead agent that can&apos;t be reopened. It doesn&apos;t know that conversation, but seshmux
          asks it what the run is waiting for as soon as it is ready.
        </p>
        {provider ? (
          <label className={styles.model}>
            <span>Model</span>
            <ModelSelect provider={provider} value={model} onChange={setPicked} />
          </label>
        ) : null}
        {canLead && !provider ? <p className={styles.text}>No agent on this computer can be a lead.</p> : null}
        <div className={styles.actions}>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!provider} onClick={() => onStart(model)}>
            Start new lead
          </Button>
        </div>
      </div>
    </Modal>
  );
}
