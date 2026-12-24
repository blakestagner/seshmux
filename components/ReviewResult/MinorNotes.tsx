// Known problems that did not fail a review: counted, and read only by who wants to.
// `old` = the work went on after those reviews.

import styles from './ReviewResult.module.scss';

export default function MinorNotes({ notes, old }: { notes: { text: string; from?: string }[]; old?: boolean }) {
  if (!notes.length) return null;
  return (
    <details>
      <summary className={styles.summary}>
        {notes.length} minor note{notes.length === 1 ? '' : 's'}
        {old ? ' from the reviews along the way' : ''}
      </summary>
      {old ? <div className={styles.meta}>Some of it may be solved since.</div> : null}
      <ul className={styles.notes}>
        {notes.map(({ text, from }, i) => (
          <li key={i} className={styles.line}>
            {text} {from ? <span className={styles.meta}>{from}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
