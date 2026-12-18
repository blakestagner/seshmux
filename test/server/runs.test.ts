import { beforeEach, describe, expect, it } from 'vitest';
import { _resetRunsForTest, activeRun, listRuns, saveRun, type Run } from '../../server/lib/runs';

const run = (id: string, projectId: string, over: Partial<Run> = {}) =>
  ({ id, projectId, status: 'running', stage: 'build', ...over }) as Run;

beforeEach(() => _resetRunsForTest());

describe('runs', () => {
  it('keeps one run for each project, also after a restart', async () => {
    await saveRun(run('1', 'a'));
    await saveRun(run('2', 'b'));
    await saveRun(run('1', 'a', { stage: 'review' }));
    _resetRunsForTest();
    expect(await activeRun('a')).toMatchObject({ id: '1', stage: 'review' });
    await saveRun(run('1', 'a', { status: 'stopped' }));
    expect(await activeRun('a')).toBeNull();
    await saveRun(run('3', 'a'));
    expect((await listRuns()).map((r) => r.id).sort()).toEqual(['2', '3']);
  });

  it('a paused, blocked or ready run still holds its project', async () => {
    for (const status of ['paused', 'blocked', 'ready'] as const) {
      await saveRun(run('1', 'a', { status }));
      expect(await activeRun('a')).toMatchObject({ status });
    }
  });
});
