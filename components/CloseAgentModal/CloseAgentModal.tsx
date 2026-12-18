'use client';
// Asks before closing a terminal that a run still needs.

import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import styles from './CloseAgentModal.module.scss';

export type CloseAgentModalProps = { title: string; text: string; onConfirm: () => void; onClose: () => void };

export default function CloseAgentModal({ title, text, onConfirm, onClose }: CloseAgentModalProps) {
  return (
    <Modal open title={title} onClose={onClose}>
      <p className={styles.text}>{text}</p>
      <div className={styles.actions}>
        <Button onClick={onClose}>Keep it open</Button>
        <Button variant="primary" onClick={onConfirm}>
          Close anyway
        </Button>
      </div>
    </Modal>
  );
}
