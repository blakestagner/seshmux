// Whether a chat can become its project's lead now ("Plan with agents"). Pure: no store or react
// imports. The server checks all of this again; here it decides what the button says.

import type { ClosedLead, Lead, Task } from './api';
import type { ProviderId } from './types';
import type { NIStatus } from './ws';

export interface Chat {
  projectId: string;
  ptyId: string;
  sessionId?: string;
  provider?: ProviderId;
  status?: NIStatus;
}

export interface Board {
  tasks: Task[];
  leads: Pick<Lead, 'projectId' | 'ptyId'>[];
  closedLeads?: ClosedLead[];
  runs: { projectId: string; status: string }[];
}

/** `board` and `canLead` null = not loaded yet. `blocked` = shown, but off, and why. */
export function promoteState(chat: Chat, board: Board | null, canLead: ProviderId[] | null): { show: boolean; blocked?: string } {
  if (!chat.provider || (canLead && !canLead.includes(chat.provider))) return { show: false };
  if (board?.leads.some((l) => l.ptyId === chat.ptyId) || board?.tasks.some((t) => t.ptyId === chat.ptyId)) {
    return { show: false };
  }
  const here = (x: { projectId: string }) => x.projectId === chat.projectId;
  if (!board || !canLead) return { show: true, blocked: 'Checking this project' };
  if (board.runs.some((r) => here(r) && r.status !== 'stopped' && r.status !== 'ready')) {
    return { show: true, blocked: 'This project already has an active run' };
  }
  if (board.leads.some(here)) return { show: true, blocked: 'This project already has a lead agent' };
  if (!chat.sessionId) return { show: true, blocked: 'Send this chat a message first, so there is a conversation to keep' };
  if (chat.status === 'waiting') return { show: true, blocked: 'This chat is waiting for you. Answer it first.' };
  if (chat.status !== 'idle') return { show: true, blocked: 'This chat is busy. Wait until it is idle.' };
  return { show: true };
}

/** What a new lead does to the project's saved one. undefined = nothing to say: there is none, or
 *  it is lost anyway. */
export function replacesLead(closed: ClosedLead[] | undefined, projectId: string | undefined): string | undefined {
  const old = closed?.find((l) => l.projectId === projectId);
  if (!old || old.reopen === 'no') return undefined;
  return old.reopen === 'unknown'
    ? 'Replaces this project’s lead agent, which may still be running.'
    : 'Replaces this project’s closed lead agent. Its conversation stays in the session list.';
}
