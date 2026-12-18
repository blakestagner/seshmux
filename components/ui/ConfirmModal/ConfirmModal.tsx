'use client';
// Asks before something that can't be undone or that others still need.

import Button from '../Button/Button';
import Modal from '../Modal/Modal';
import styles from './ConfirmModal.module.scss';

export type ConfirmModalProps = {
  title: string;
  text: string;
  confirm: string; // what the button does
  cancel: string;
  onConfirm: () => void;
  onClose: () => void;
};

export default function ConfirmModal({ title, text, confirm, cancel, onConfirm, onClose }: ConfirmModalProps) {
  return (
    <Modal open title={title} onClose={onClose}>
      <p className={styles.text}>{text}</p>
      <div className={styles.actions}>
        <Button onClick={onClose}>{cancel}</Button>
        <Button variant="primary" onClick={onConfirm}>
          {confirm}
        </Button>
      </div>
    </Modal>
  );
}
