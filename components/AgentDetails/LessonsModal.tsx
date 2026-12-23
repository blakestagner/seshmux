'use client';
// What earlier runs recorded in a project: the text of its lessons file, as it is.
import { useEffect, useState } from 'react';
import { getLessons } from '../../lib/client/api';
import Modal from '../ui/Modal/Modal';
import styles from './LessonsModal.module.scss';

export default function LessonsModal({ project, onClose }: { project: { id: string; name: string }; onClose: () => void }) {
  const [lessons, setLessons] = useState<{ text: string | null; path: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getLessons(project.id)
      .then((l) => !cancelled && setLessons(l))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  return (
    <Modal open onClose={onClose} title={`What earlier runs recorded: ${project.name}`}>
      {lessons ? (
        <>
          {lessons.text ? (
            <pre className={styles.text} tabIndex={0} aria-label="Lessons">{lessons.text}</pre>
          ) : (
            <p className={styles.quiet}>No run has finished in this project yet.</p>
          )}
          <p className={styles.path}>{lessons.path}</p>
        </>
      ) : (
        <p className={styles.quiet}>{failed ? 'The lessons are not available right now.' : 'Loading...'}</p>
      )}
    </Modal>
  );
}
