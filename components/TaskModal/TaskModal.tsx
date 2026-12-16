'use client';
// Create a saved task, or edit one that has not started.

import { useState } from 'react';
import { createTask, updateTask, type Task } from '../../lib/client/api';
import type { ProviderId } from '../../lib/client/types';
import { useDetectedProviders } from '../../lib/client/providers';
import Checkbox from '../ui/Checkbox/Checkbox';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import Segmented from '../ui/Segmented/Segmented';
import Select from '../ui/Select/Select';
import TextInput from '../ui/TextInput/TextInput';
import { PROV } from '../ui/ProviderBadge/ProviderBadge';
import styles from './TaskModal.module.scss';

export type TaskModalProps = {
  projects: { id: string; name: string }[];
  projectId?: string; // preselected
  task?: Task; // set = edit
  tasks: Task[]; // every saved task, to choose what this one waits for
  onClose: () => void;
};

export default function TaskModal({ projects, projectId, task, tasks, onClose }: TaskModalProps) {
  const providers = useDetectedProviders();
  const [project, setProject] = useState(projectId ?? projects[0]?.id ?? '');
  const [goal, setGoal] = useState(task?.goal ?? '');
  const [checks, setChecks] = useState(task?.checks.map((c) => c.text).join('\n') ?? '');
  const [owns, setOwns] = useState(task?.owns?.join('\n') ?? '');
  const [after, setAfter] = useState<string[]>(task?.after ?? []);
  // Done ones only while already chosen, so saving an edit doesn't drop them.
  const others = tasks.filter(
    (t) => t.projectId === (task?.projectId ?? project) && t.id !== task?.id && (t.state !== 'done' || after.includes(t.id)),
  );
  const [provider, setProvider] = useState<ProviderId>(task?.provider ?? providers[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    const fields = { goal, provider, checks: checks.split('\n').map((text) => ({ text, done: false })), owns: owns.split('\n'), after: others.map((t) => t.id).filter((id) => after.includes(id)) };
    try {
      await (task ? updateTask(task.id, fields) : createTask({ projectId: project, ...fields }));
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not save the task');
      setBusy(false);
    }
  }

  return (
    <Modal open title={task ? 'Edit task' : 'New task'} onClose={onClose}>
      <div className={styles.body}>
        {task ? null : (
          <label className={styles.field}>
            <span className={styles.label}>Project</span>
            <Select
              options={projects.map((p) => ({ value: p.id, label: p.name }))}
              value={project}
              onChange={setProject}
            />
          </label>
        )}
        <label className={styles.field}>
          <span className={styles.label}>Goal</span>
          <TextInput value={goal} onChange={setGoal} multiline={5} autoFocus placeholder="What should the agent do?" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Done when (one check per line, optional)</span>
          <TextInput
            value={checks}
            onChange={setChecks}
            multiline={4}
            placeholder={'All tests pass\nThe README covers the new option'}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>May change only (one file or folder per line, optional)</span>
          <TextInput value={owns} onChange={setOwns} multiline={2} placeholder={'server/routes\nREADME.md'} />
        </label>
        {others.length ? (
          <div className={styles.field}>
            <span className={styles.label}>Start only after these are done (optional)</span>
            <div className={styles.others}>
              {others.map((t) => (
                <label key={t.id} className={styles.other}>
                  <Checkbox
                    checked={after.includes(t.id)}
                    label={t.goal}
                    onChange={(on) => setAfter((cur) => (on ? [...cur, t.id] : cur.filter((id) => id !== t.id)))}
                  />
                  <span className={styles.otherGoal}>{t.goal}</span>
                </label>
              ))}
            </div>
          </div>
        ) : null}
        {providers.length > 1 ? (
          <div className={styles.field}>
            <span className={styles.label}>Agent</span>
            <Segmented
              options={providers.map((p) => ({ id: p, label: `${PROV[p].glyph} ${PROV[p].name}` }))}
              value={provider}
              onChange={(id) => setProvider(id as ProviderId)}
            />
          </div>
        ) : null}
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.actions}>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || !goal.trim()} onClick={() => void save()}>
            {task ? 'Save' : 'Add task'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
