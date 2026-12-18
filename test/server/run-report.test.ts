import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReport } from '../../server/lib/run-report';

const HEAD = 'a'.repeat(40);
const valid = { status: 'done', commit: HEAD, summary: 'built it' };
let root: string;
let dir: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'smx-report-'));
  dir = join(root, 'tree');
  file = join(dir, '.seshmux', 'report.json');
  mkdirSync(join(dir, '.seshmux'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (content: unknown) => {
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return readReport(dir, HEAD);
};

describe('readReport', () => {
  it('reads a report for this commit', async () => {
    expect(await read(valid)).toEqual({ report: { ...valid, notTested: [], questions: [] } });
    const full = {
      ...valid, status: 'blocked', notTested: ['Safari'], questions: ['Keep the old URLs?'],
      commands: [{ checkId: 'unit', command: 'npm test', expect: 'fail' }],
    };
    expect(await read(full)).toEqual({ report: full });
    expect((await read('\uFEFF' + JSON.stringify(valid))).report?.summary).toBe('built it');
  });

  it.each<[string, unknown, RegExp]>([
    ['another commit', { ...valid, commit: 'b'.repeat(40) }, /another commit/],
    ['a short commit', { ...valid, commit: HEAD.slice(0, 8) }, /another commit/],
    ['not JSON', 'done!', /not valid JSON/],
    ['over 64 KB', { ...valid, summary: 'x'.repeat(64 * 1024) }, /64 KB/],
    ['an unknown status', { ...valid, status: 'great' }, /status/],
    ['no summary', { status: 'done', commit: HEAD }, /summary/],
    ['a command with a hidden line', { ...valid, commands: [{ checkId: 'a', command: 'x\ny', expect: 'pass' }] }, /one line/],
    ['two commands for a check', { ...valid, commands: [1, 2].map((n) => ({ checkId: 'a', command: `x${n}`, expect: 'pass' })) }, /two commands/],
  ])('gives a problem for %s', async (_name, content, message) => {
    const got = await read(content);
    expect(got.report).toBeUndefined();
    expect(got.problem).toMatch(message);
  });

  it('gives a problem when it is missing, a folder, or there is no commit', async () => {
    expect((await readReport(dir, HEAD)).problem).toMatch(/no \.seshmux\/report\.json/);
    mkdirSync(file);
    expect((await readReport(dir, HEAD)).problem).toMatch(/could not be read/);
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify({ ...valid, commit: '' }));
    expect((await readReport(dir, '')).problem).toBeTruthy();
  });

  it('does not follow a link out of the worktree', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'report.json'), JSON.stringify(valid));
    rmSync(join(dir, '.seshmux'), { recursive: true });
    symlinkSync(outside, join(dir, '.seshmux'), 'junction'); // needs no rights on Windows
    expect(await readReport(dir, HEAD)).toEqual({ problem: expect.stringMatching(/There is no/) });
  });
});
