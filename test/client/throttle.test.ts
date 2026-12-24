import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { throttled } from '../../lib/client/throttle';

describe('throttled', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs at once, then at most once per interval, however often it is asked', async () => {
    const load = vi.fn(async () => {});
    const t = throttled(load, 1000);
    t.request();
    t.request();
    t.request();
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never runs twice at a time, and follows a slow run with exactly one more', async () => {
    let done = () => {};
    const load = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const t = throttled(load, 1000);
    t.request();
    await vi.advanceTimersByTimeAsync(3000);
    t.request();
    t.request();
    expect(load).toHaveBeenCalledTimes(1);
    done();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    done();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('goes on after a failure, and runs nothing once stopped', async () => {
    const load = vi.fn(async () => Promise.reject(new Error('down')));
    const t = throttled(load, 1000);
    t.request();
    await vi.advanceTimersByTimeAsync(1000);
    t.request();
    expect(load).toHaveBeenCalledTimes(2);
    t.request();
    t.stop();
    await vi.advanceTimersByTimeAsync(5000);
    t.request();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('throttled, as the board uses it', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('loads at most twice while 20 status changes arrive within 2 seconds', async () => {
    const load = vi.fn(async () => {});
    const t = throttled(load);
    for (let i = 0; i < 20; i++) {
      t.request();
      await vi.advanceTimersByTimeAsync(99);
    }
    await vi.advanceTimersByTimeAsync(20);
    expect(load.mock.calls.length).toBe(2);
  });
});
