'use client';
// Create a saved task, or edit one that has not started.

import { useState } from 'react';
import { createTask, updateTask, type Task } from '../../lib/client/api';
import type { ProviderId } from '../../lib/client/types';
import { useDetectedProviders } from '../../lib/client/providers';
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
  onClose: () => void;
};

export default function TaskModal({ projects, projectId, task, onClose }: TaskModalProps) {
  const providers = useDetectedProviders();
  const [project, setProject] = useState(projectId ?? projects[0]?.id ?? '');
  const [goal, setGoal] = useState(task?.goal ?? '');
  const [checks, setChecks] = useState(task?.checks.map((c) => c.text).join('\n') ?? '');
  const [provider, setProvider] = useState<ProviderId>(task?.provider ?? providers[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    const fields = { goal, provider, checks: checks.split('\n').map((text) => ({ text, done: false })) };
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
