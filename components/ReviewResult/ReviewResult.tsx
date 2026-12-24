'use client';
// What a reviewer found in a task's work. Shown on the task's card and again at merge time.

import { useState } from 'react';
import type { Task } from '../../lib/client/api';
import Button from '../ui/Button/Button';
import { PROV } from '../ui/ProviderBadge/ProviderBadge';
import MinorNotes from './MinorNotes';
import styles from './ReviewResult.module.scss';

type ReviewResultProps = {
  task: Pick<Task, 'review' | 'reviewStale' | 'reviewing' | 'reviewNote'>;
  open?: boolean; // start with the evidence showing
};

export default function ReviewResult({ task, open: startOpen = false }: ReviewResultProps) {
  const [open, setOpen] = useState(startOpen);
  const { review, reviewStale, reviewing, reviewNote } = task;
  if (!review && !reviewing && !reviewNote) return null;

  const unverified = review?.checks.filter((c) => c.result === 'unverified').length ?? 0;
  const problems = review
    ? review.defects.length + review.checks.filter((c) => c.result === 'not met').length
    : 0;
  return (
    <div className={styles.review}>
      {reviewing ? (
        <div className={styles.line}>
          {reviewing === 'fixing' ? 'Sent back. Waiting for a fix…' : 'A reviewer is reading the work…'}
        </div>
      ) : null}
      {review ? (
        <div className={styles.head}>
          <span className={reviewStale ? styles.stale : styles[review.verdict]}>
            {review.verdict === 'pass' ? 'Review passed' : `Review found ${problems} problem${problems === 1 ? '' : 's'}`}
          </span>
          {review.accepted?.length ? <span className={styles.accepted}>{review.accepted.length} accepted by you</span> : null}
          {unverified ? <span className={styles.stale}>{unverified} unverified</span> : null}
          <Button variant="link" onClick={() => setOpen(!open)}>
            {open ? 'Hide' : 'Show'} evidence
          </Button>
        </div>
      ) : null}
      {review && reviewStale ? <div className={styles.line}>Out of date: the work changed after this review.</div> : null}
      {review && open ? (
        <>
          <div className={styles.meta}>
            {PROV[review.provider].name} read {review.commit.slice(0, 8)}, review {review.attempt}
          </div>
          {review.checks.map((c, i) => (
            <div key={i} className={styles.line}>
              <span className={c.result === 'met' ? styles.pass : c.result === 'not met' ? styles.defects : styles.stale}>
                {c.result}
              </span>{' '}
              {c.text}
              {c.evidence ? <div className={styles.evidence}>{c.evidence}</div> : null}
            </div>
          ))}
          {review.defects.map((d, i) => (
            <div key={i} className={styles.line}>
              <span className={styles.defects}>defect</span> {d}
            </div>
          ))}
          {review.accepted?.map((a, i) => (
            <div key={i} className={styles.line}>
              <span className={styles.accepted}>accepted by you</span> {a.text}
              <div className={styles.evidence}>Reason: {a.reason}</div>
            </div>
          ))}
        </>
      ) : null}
      <MinorNotes notes={(review?.minor ?? []).map((text) => ({ text }))} />
      {reviewNote && !reviewing ? <div className={styles.line}>{reviewNote}</div> : null}
    </div>
  );
}
