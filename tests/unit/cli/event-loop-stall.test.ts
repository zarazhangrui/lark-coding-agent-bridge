import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchEventLoopStalls } from '../../../src/cli/event-loop-stall';
import { log } from '../../../src/core/logger';

let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('event loop stall watch', () => {
  it('logs how long the loop was blocked once it runs again', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    stop = watchEventLoopStalls(100, 20);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const until = performance.now() + 400;
    while (performance.now() < until);

    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('process', 'event-loop-stall', { stalledMs: expect.any(Number) }));
    // On a loaded host the loop may stall by itself as well; the block that was made is among what was logged.
    const stalls = warn.mock.calls.map(([, , fields]) => (fields as { stalledMs: number }).stalledMs);
    expect(Math.max(...stalls)).toBeGreaterThanOrEqual(350);
  });

  it('says nothing while the loop keeps its timers, and nothing after it was stopped', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    stop = watchEventLoopStalls(100, 20);

    vi.advanceTimersByTime(5_000);
    expect(warn).not.toHaveBeenCalled();

    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
