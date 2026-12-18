// Known problems that did not fail a review: counted, and read only by who wants to.

import styles from './ReviewResult.module.scss';

export default function MinorNotes({ notes }: { notes: { text: string; name?: string }[] }) {
  if (!notes.length) return null;
  return (
    <details>
      <summary className={styles.summary}>
        {notes.length} minor note{notes.length === 1 ? '' : 's'}
      </summary>
      <ul className={styles.notes}>
        {notes.map(({ text, name }, i) => (
          <li key={i} className={styles.line}>
            {text} {name ? <span className={styles.meta}>{name}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
