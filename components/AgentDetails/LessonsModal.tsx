'use client';
// What earlier runs recorded in a project: the text of its lessons file, as it is.
import { useEffect, useState } from 'react';
import { getLessons } from '../../lib/client/api';
import Modal from '../ui/Modal/Modal';
import styles from './LessonsModal.module.scss';

export default function LessonsModal({ project, onClose }: { project: { id: string; name: string }; onClose: () => void }) {
  const [lessons, setLessons] = useState<Awaited<ReturnType<typeof getLessons>> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      getLessons(project.id)
        .then((l) => !cancelled && setLessons(l))
        .catch(() => {
          if (cancelled) return;
          setFailed(true);
          retry = setTimeout(load, 3000); // such as while the server restarts
        });
    void load();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [project.id]);

  return (
    <Modal open onClose={onClose} title={`Notes and lessons: ${project.name}`}>
      {lessons ? (
        <>
          <p className={styles.quiet}>Notes: what the lead goes on from in each new conversation. You can edit the file.</p>
          {lessons.notes ? (
            <pre className={styles.text} tabIndex={0} aria-label="Notes">{lessons.notes}</pre>
          ) : (
            <p className={styles.quiet}>The lead has not saved any yet.</p>
          )}
          <p className={styles.path}>{lessons.notesPath}</p>
          <p className={styles.quiet}>Lessons: what earlier runs recorded.</p>
          {lessons.text ? (
            <pre className={styles.text} tabIndex={0} aria-label="Lessons">{lessons.text}</pre>
          ) : (
            <p className={styles.quiet}>No run has finished in this project yet.</p>
          )}
          <p className={styles.path}>{lessons.path}</p>
        </>
      ) : (
        <p className={styles.quiet}>{failed ? 'Not available right now. Trying again...' : 'Loading...'}</p>
      )}
    </Modal>
  );
}
