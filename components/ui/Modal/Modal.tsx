'use client';
// Reusable modal shell: overlay + centered panel + header (title + close) +
// body slot. Extracted so new modals compose one dialog instead of hand-rolling
// a 5th overlay (hard rule 2). Some older modals (Customizations/NewSession/
// Settings) still self-roll.
//
// Drawn at the end of <body>, so nothing around the caller styles or labels it. It takes the
// focus when it opens, keeps Tab inside, and gives the focus back when it closes.
import { useEffect, useRef, useState } from 'react';
// @ts-expect-error @types/react-dom is not installed
import { createPortal } from 'react-dom';
import IconButton from '../IconButton/IconButton';
import styles from './Modal.module.scss';

export type ModalProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  wide?: boolean; // for code, such as a diff
  children: React.ReactNode;
};

const TABBABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

// What had the focus before each dialog, so that a dialog that replaced another one gives the
// focus back to where the first was opened.
const openers = new WeakMap<Element, Element | null>();

function giveFocusBack(panel: Element) {
  // Still there: only React running the effect twice in development.
  if (panel.isConnected) return;
  // Something else has the focus already, such as a terminal that the dialog opened.
  if (document.activeElement && document.activeElement !== document.body) return;
  let to = openers.get(panel);
  while (to && !to.isConnected) {
    const before = to.closest('[role="dialog"]');
    to = before && openers.get(before);
  }
  if (!(to instanceof HTMLElement)) return;
  // A button of a board card is only shown while the card has the focus, so the card gets it first.
  to.closest<HTMLElement>('[data-flip-id]')?.focus();
  to.focus();
}

export default function Modal({ open, ...props }: ModalProps) {
  return open ? createPortal(<Dialog {...props} />, document.body) : null;
}

function Dialog({ onClose, title, wide, children }: Omit<ModalProps, 'open'>) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Read while rendering: by the time an effect runs, an autofocus field has taken the focus.
  const [opener] = useState(() => document.activeElement);

  useEffect(() => {
    const panel = panelRef.current!;
    openers.set(panel, opener);
    if (!panel.contains(document.activeElement)) panel.focus();
    return () => {
      setTimeout(() => giveFocusBack(panel));
    };
  }, [opener]);

  // A dialog that changed into another view may have removed the button that had the focus.
  useEffect(() => {
    if (!panelRef.current!.contains(document.activeElement)) panelRef.current!.focus();
  }, [title]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab') return;
      const panel = panelRef.current!;
      const at = document.activeElement;
      const inside = panel.contains(at);
      // On the body after a click beside the text, or when the focused button was turned off.
      if (!inside && at !== document.body) return;
      const stops = [...panel.querySelectorAll<HTMLElement>(TABBABLE)].filter(
        (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.checkVisibility(),
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (inside && at !== (e.shiftKey ? first : last) && !(e.shiftKey && at === panel)) return;
      e.preventDefault();
      (e.shiftKey ? last : first).focus(); // there is always the close button
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={styles.overlay} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className={wide ? `${styles.modal} ${styles.wide}` : styles.modal} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <div className={styles.header}>
          <h3 className={styles.title}>{title}</h3>
          <IconButton label="Close" onClick={onClose}>
            ×
          </IconButton>
        </div>
        <div className={styles.body}>{children}</div>
      </div>
    </div>
  );
}
