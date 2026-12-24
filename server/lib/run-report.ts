// What a run agent says when it finishes or is stuck: .seshmux/report.json in its worktree.
// The agent writes it, so nothing in it is trusted: it must be a small regular file inside the
// worktree, in the expected shape, and about the commit the worktree is on now.

import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveContained } from './git-stats';
import { parseCommand, PLAN_CHECKS_MAX } from './run-spec';
import { clean } from './task-agents';

export const REPORT_FILE = '.seshmux/report.json';
const REPORT_MAX = 64 * 1024;

const command = z.string().transform((s, ctx) => {
  try {
    return parseCommand(s, 'A command');
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: (e as Error).message });
    return z.NEVER;
  }
});
const line = z.string().transform(clean);
const lines = z
  .array(line)
  .default([])
  .transform((all) => all.filter(Boolean));

const Report = z.object({
  status: z.enum(['done', 'blocked']),
  commit: z.string(),
  summary: line,
  notTested: lines,
  questions: lines,
  commands: z
    .array(z.object({ checkId: z.string().min(1).max(40), command, expect: z.enum(['pass', 'fail']) }))
    .max(PLAN_CHECKS_MAX)
    .refine((all) => new Set(all.map((c) => c.checkId)).size === all.length, 'a check has two commands')
    .optional(),
});

export type AgentReport = z.output<typeof Report>;

async function readSmall(file: string): Promise<Buffer | null> {
  if (!(await stat(file)).isFile()) return null; // opening a pipe would wait forever
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(REPORT_MAX + 1);
    let size = 0;
    for (let n = 1; n && size < buf.length; size += n) ({ bytesRead: n } = await fh.read(buf, size, buf.length - size));
    return buf.subarray(0, size);
  } finally {
    await fh.close();
  }
}

/** The report about `head`, the commit its worktree is on, or why there is none that counts. */
export async function readReport(dir: string, head: string): Promise<{ report?: AgentReport; problem?: string }> {
  const file = await resolveContained(dir, REPORT_FILE);
  if (!file) return { problem: `There is no ${REPORT_FILE} in its worktree` };
  const raw = await readSmall(file).catch(() => null);
  if (!raw) return { problem: `${REPORT_FILE} could not be read` };
  if (raw.length > REPORT_MAX) return { problem: `${REPORT_FILE} is over 64 KB` };
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); // PowerShell writes a BOM
  } catch {
    return { problem: `${REPORT_FILE} is not valid JSON` };
  }
  const parsed = Report.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { problem: `${REPORT_FILE} is not valid: ${issue.path.join('.')} ${issue.message}`.slice(0, 300) };
  }
  if (!head || parsed.data.commit !== head) {
    return { problem: `${REPORT_FILE} is about another commit than ${head.slice(0, 8)}` };
  }
  return { report: parsed.data };
}
