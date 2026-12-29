// The lead agent of each project: an ordinary session, plus tools to start other agents
// (as saved tasks), see them and message them. The tools come from an MCP config file that
// is passed to that one session, so nothing is added to the user's own agent config.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { configDir } from '../daemon-client';
import { AGENT_ENV, bridgeCommand } from './bridge/registry';
import { createJsonStore, type JsonStore } from './json-store';
import { moveSession } from './live-ledger';
import { getProviders, type AgentProvider, type ProviderId } from './providers/types';

export const LEAD_ENV = 'SESHMUX_LEAD';
export const LEAD_SERVER = 'seshmux-lead';

/** A lead needs its tools at launch, none that change files, and a known session id to be recognised by. */
export const canLead = (p: AgentProvider): boolean =>
  !!p.commands.withMcpConfig && !!p.commands.withoutEditing && !!p.commands.withSessionId;

export interface Lead {
  token: string; // proves to the server which lead is calling
  projectId: string;
  sessionId: string;
  model?: string; // what the user started it on; a resume uses it again
  provider?: ProviderId; // these two are missing on leads saved before they could be resumed here
  cwd?: string; // a session can only be resumed from the folder it ran in
}

type LeadFile = { v: 1; leads: Lead[] };
const empty = (): LeadFile => ({ v: 1, leads: [] });

let store: JsonStore<LeadFile> | null = null;
function getStore(): JsonStore<LeadFile> {
  if (!store) store = createJsonStore<LeadFile>(path.join(configDir(), 'leads.json'), empty);
  return store;
}

const leadsOf = (file: LeadFile): Lead[] => (Array.isArray(file?.leads) ? file.leads : []);

/** Where the lead's hook says which conversation its terminal is on. */
export const leadSessionFile = (token: string): string => path.join(configDir(), 'leads', `${token}.session.json`);

async function sessionNow({ token, sessionId }: Lead): Promise<string> {
  try {
    const now = JSON.parse(await readFile(leadSessionFile(token), 'utf8')).sessionId;
    return typeof now === 'string' && /^[0-9a-f-]{36}$/i.test(now) ? now : sessionId;
  } catch {
    return sessionId; // a lead without the hook, or one that never started
  }
}

export async function listLeads(): Promise<Lead[]> {
  const leads = leadsOf(await getStore().read());
  const now = await Promise.all(leads.map(sessionNow));
  const moved = leads.flatMap((l, i) => (now[i] === l.sessionId ? [] : [{ ...l, was: l.sessionId, sessionId: now[i] }]));
  if (!moved.length) return leads;
  // After /clear the terminal has another conversation. The terminal's own record moves first: the
  // lead is found by it, and when this stops halfway the next call does both again.
  for (const { was, sessionId } of moved) await moveSession(was, sessionId);
  const idOf = new Map(moved.map((l) => [l.token, l.sessionId]));
  const follow = (l: Lead): Lead => ({ ...l, sessionId: idOf.get(l.token) ?? l.sessionId });
  await getStore().update((cur) => ({ v: 1, leads: leadsOf(cur).map(follow) }));
  return leads.map(follow);
}

/** A project has one lead: saving a new one takes the old one's tools away. */
export async function saveLead(lead: Lead): Promise<void> {
  await getStore().update((cur) => ({
    v: 1,
    leads: [...leadsOf(cur).filter((l) => l.projectId !== lead.projectId), lead],
  }));
}

export async function removeLead(token: string): Promise<void> {
  await getStore().update((cur) => ({ v: 1, leads: leadsOf(cur).filter((l) => l.token !== token) }));
}

/** How long the lead's conversation is and what makes it smaller. null = can't tell, or can't be done. */
export async function leadContext(projectId: string, providers = getProviders): Promise<{ tokens: number; command: string } | null> {
  const lead = (await listLeads()).find((l) => l.projectId === projectId);
  if (!lead) return null;
  const provider = (await providers()).find((p) => (lead.provider ? p.id === lead.provider : canLead(p)));
  if (!provider?.compactCommand) return null;
  const ctx = await provider.readCtx(projectId, lead.sessionId); // the same number as the ctx meter
  return ctx && { tokens: ctx.tokens, command: provider.compactCommand };
}

export const newLeadToken = (): string => randomUUID();

/** Writes the MCP config that gives a session the lead tools. Rewritten on every launch, so a
 *  moved seshmux install never leaves a lead with a dead command. */
export async function writeLeadConfig(token: string, provider: ProviderId): Promise<string> {
  const file = path.join(configDir(), 'leads', `${token}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  const env = { [AGENT_ENV]: provider, [LEAD_ENV]: token, SESHMUX_CONFIG_DIR: configDir() };
  // `npm run dev` sets no SESHMUX_BIN, and `npx seshmux` would be the installed release: its tools
  // may not match this server's. The dev server runs from the repo, so use the repo's own.
  const own = path.resolve('bin', 'seshmux.js');
  const command =
    !process.env.SESHMUX_BIN && existsSync(own) ? { command: process.execPath, args: [own, 'mcp-bridge'] } : bridgeCommand();
  const config = { mcpServers: { [LEAD_SERVER]: { ...command, env } } };
  await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return file;
}

export function _resetLeadsForTest(): void {
  store = null;
}
