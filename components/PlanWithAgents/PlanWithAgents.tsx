'use client';
// "Plan with agents": turns this chat into its project's lead agent, after a confirm. The page
// does the work and shows failures, because this chat's terminal is replaced on the way.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { getTasks } from '../../lib/client/api';
import { promoteState, replacesLead, type Board, type Chat } from '../../lib/client/promote';
import { useCanLead } from '../../lib/client/models';
import ModelSelect from '../ModelSelect/ModelSelect';
import Button from '../ui/Button/Button';
import Modal from '../ui/Modal/Modal';
import styles from './PlanWithAgents.module.scss';

export type PlanWithAgentsProps = {
  chat: Chat;
  taskPing: number; // bumped each time a task, plan, lead or run changes
  busy: boolean; // a chat is being turned into a lead now
  onPromote: (model: string) => void;
};

export default function PlanWithAgents({ chat, taskPing, busy, onPromote }: PlanWithAgentsProps) {
  const [board, setBoard] = useState<Board | null>(null);
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState('');
  const hintId = useId();
  const asked = useRef(0);
  const load = useCallback(() => {
    const mine = ++asked.current;
    getTasks()
      .then((b) => mine === asked.current && setBoard(b)) // an older reply must not win
      .catch(() => {}); // the button stays off; pointing at it tries again
  }, []);
  useEffect(load, [load, taskPing, chat.status]);

  const { show, blocked } = promoteState(chat, board, useCanLead());
  if (!show || !chat.provider) return null;
  const hint = blocked ?? 'Make this chat the lead agent: it plans the work and suggests agents to do it';
  const replaces = replacesLead(board?.closedLeads, chat.projectId);
  const off = busy || !!blocked;
  return (
    <>
      {/* A lead that closed sends no event, so coming to the button looks again. */}
      <span onMouseEnter={load} onFocus={load}>
        <Button
          variant="chip"
          aria-disabled={off}
          aria-describedby={hintId}
          title={hint}
          onClick={() => !off && setOpen(true)}
        >
          {busy ? 'Reopening…' : 'Plan with agents'}
        </Button>
        <span id={hintId} hidden>
          {hint}
        </span>
      </span>
      <Modal open={open} title="Plan with agents" onClose={() => setOpen(false)}>
        <div className={styles.body}>
          <p className={styles.text}>
            This chat becomes the lead agent of its project. It can then propose a plan and suggest agents. Nothing starts
            until you approve it.
          </p>
          <p className={styles.text}>
            The lead plans and hands out work. Its editing tools are turned off, so changes are made by agents and then
            reviewed.
          </p>
          <p className={styles.text}>
            Its terminal closes and opens again in the same tab. The conversation is kept. Shells you opened beside this
            chat close too, with anything running in them.
          </p>
          {replaces ? <p className={styles.text}>{replaces}</p> : null}
          <label className={styles.model}>
            <span>Model</span>
            <ModelSelect provider={chat.provider} value={model} onChange={setModel} emptyLabel="Keep this chat's model" />
          </label>
          {blocked ? (
            <p className={styles.text} role="status">
              {blocked}
            </p>
          ) : null}
          <div className={styles.actions}>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={off}
              onClick={() => {
                setOpen(false);
                onPromote(model);
              }}
            >
              Close and reopen as lead
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
