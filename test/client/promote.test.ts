import { describe, it, expect } from 'vitest';
import { promoteState as stateOf, replacesLead, type Board, type Chat } from '../../lib/client/promote';
import type { Task } from '../../lib/client/api';

const promoteState = (c: Chat, b: Board | null) => stateOf(c, b, ['claude']);
const chat = { projectId: 'p', ptyId: 'a', sessionId: 's', provider: 'claude' as const, status: 'idle' as const };
const none = { tasks: [] as Task[], leads: [], runs: [] };

describe('promoteState', () => {
  it('follows the server on which agents can lead, and is off until that is known', () => {
    expect(stateOf({ ...chat, provider: 'codex' }, none, ['codex'])).toEqual({ show: true });
    expect(stateOf(chat, none, ['codex'])).toEqual({ show: false });
    expect(stateOf(chat, none, null)).toEqual({ show: true, blocked: 'Checking this project' });
  });
  it('offers it in an idle Claude chat with a conversation', () => {
    expect(promoteState(chat, none)).toEqual({ show: true });
    expect(promoteState(chat, null)).toEqual({ show: true, blocked: 'Checking this project' });
  });
  it('says why it is off', () => {
    const blocked = (c: object, b: object = {}) => promoteState({ ...chat, ...c }, { ...none, ...b }).blocked;
    expect(blocked({ status: 'working' })).toMatch(/busy/);
    expect(blocked({ status: 'waiting' })).toMatch(/waiting for you/);
    expect(blocked({ status: undefined })).toMatch(/busy/);
    expect(blocked({ sessionId: undefined })).toMatch(/Send .* first/);
    expect(blocked({}, { leads: [{ projectId: 'p', ptyId: 'l' }] })).toMatch(/already has a lead/);
    expect(blocked({}, { leads: [{ projectId: 'q', ptyId: 'l' }] })).toBeUndefined();
    expect(blocked({}, { runs: [{ projectId: 'p', status: 'paused' }] })).toMatch(/run/);
    expect(blocked({}, { runs: [{ projectId: 'p', status: 'stopped' }] })).toBeUndefined();
  });
  it('is not offered to an agent that cannot lead, for the lead itself or for an agent working on a task', () => {
    expect(promoteState({ ...chat, provider: 'codex' }, none).show).toBe(false);
    expect(promoteState(chat, { ...none, leads: [{ projectId: 'p', ptyId: 'a' }] }).show).toBe(false);
    expect(promoteState(chat, { ...none, tasks: [{ ptyId: 'a' } as Task] }).show).toBe(false);
  });
});

it('says what happens to the saved lead, and nothing about a lost one', () => {
  expect(replacesLead([{ projectId: 'p' }], 'p')).toMatch(/conversation stays/);
  expect(replacesLead([{ projectId: 'p', reopen: 'unknown' }], 'p')).toMatch(/may still be running/);
  expect(replacesLead([{ projectId: 'p', reopen: 'no' }], 'p')).toBeUndefined();
  expect(replacesLead([{ projectId: 'q' }], 'p')).toBeUndefined();
  expect(replacesLead(undefined, undefined)).toBeUndefined();
});
