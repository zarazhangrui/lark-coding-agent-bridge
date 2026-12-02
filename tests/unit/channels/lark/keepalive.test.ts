import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startKeepalive } from '../../../../src/channels/lark/keepalive';
import { log } from '../../../../src/core/logger';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Lark keepalive', () => {
  it('uses a fresh probe to detect recovery after the channel transport is stuck', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => {
      throw new Error('stale transport');
    });
    const probe = vi.fn(async () => true);
    const forceReconnect = vi.fn(async () => {});
    const keepalive = startKeepalive({
      channel: disconnectedChannel(),
      domain: 'https://open.feishu.cn',
      request,
      probe,
      forceReconnect,
    });

    await vi.advanceTimersByTimeAsync(45_000);

    expect(probe).toHaveBeenCalledTimes(3);
    expect(request).not.toHaveBeenCalled();
    expect(forceReconnect).toHaveBeenCalledTimes(1);
    keepalive.stop();
  });

  it('reports a tick that came late as a gap, without naming a cause, and starts counting afresh', async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    const probe = vi.fn(async () => true);
    const forceReconnect = vi.fn(async () => {});
    const keepalive = startKeepalive({ channel: disconnectedChannel(), domain: 'https://open.feishu.cn', probe, forceReconnect });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(probe).toHaveBeenCalledTimes(2);
    // Nothing ran for a minute: the clock moved on and no timer fired.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(15_000);

    expect(info).toHaveBeenCalledWith('keepalive', 'late-tick', { gapMs: 75_000 });
    expect(probe).toHaveBeenCalledTimes(2);
    // The two ticks before the gap no longer count towards a forced reconnect.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forceReconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(forceReconnect).toHaveBeenCalledTimes(1);
    keepalive.stop();
  });

  it('does not churn the channel while the fresh probe still reports an outage', async () => {
    vi.useFakeTimers();
    const forceReconnect = vi.fn(async () => {});
    const keepalive = startKeepalive({
      channel: disconnectedChannel(),
      domain: 'https://open.feishu.cn',
      probe: async () => false,
      forceReconnect,
    });

    await vi.advanceTimersByTimeAsync(120_000);

    expect(forceReconnect).not.toHaveBeenCalled();
    keepalive.stop();
  });

  it('lets a reconnect finish before it judges the connection again', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const forceReconnect = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const probe = vi.fn(async () => true);
    const keepalive = startKeepalive({
      channel: disconnectedChannel(),
      domain: 'https://open.feishu.cn',
      probe,
      forceReconnect,
    });

    await vi.advanceTimersByTimeAsync(45_000);
    expect(forceReconnect).toHaveBeenCalledTimes(1);

    // The socket being replaced still reads as down; that must not start a second reconnect.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(forceReconnect).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(3);

    finish();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(forceReconnect).toHaveBeenCalledTimes(2);
    keepalive.stop();
  });

  it('does nothing about a connection once it is stopped, even mid-probe', async () => {
    vi.useFakeTimers();
    let answer!: (reachable: boolean) => void;
    const probe = vi.fn(async () => true);
    const forceReconnect = vi.fn(async () => {});
    const keepalive = startKeepalive({
      channel: disconnectedChannel(),
      domain: 'https://open.feishu.cn',
      probe,
      forceReconnect,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    probe.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probe).toHaveBeenCalledTimes(3);

    keepalive.stop();
    answer(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(forceReconnect).not.toHaveBeenCalled();
  });

  it('leaves alone a socket that came back while the probe was out', async () => {
    vi.useFakeTimers();
    let state = 'reconnecting';
    const channel = { getConnectionStatus: () => ({ state, reconnectAttempts: 1 }) } as unknown as LarkChannel;
    const probe = vi.fn(async () => true);
    const forceReconnect = vi.fn(async () => {});
    const keepalive = startKeepalive({ channel, domain: 'https://open.feishu.cn', probe, forceReconnect });
    await vi.advanceTimersByTimeAsync(30_000);
    probe.mockImplementationOnce(async () => { state = 'connected'; return true; });

    await vi.advanceTimersByTimeAsync(60_000);

    expect(probe).toHaveBeenCalledTimes(3);
    expect(forceReconnect).not.toHaveBeenCalled();
    keepalive.stop();
  });

  it('keeps watching after a reconnect fails', async () => {
    vi.useFakeTimers();
    const forceReconnect = vi.fn(async () => { throw new Error('handshake did not complete'); });
    const keepalive = startKeepalive({
      channel: disconnectedChannel(),
      domain: 'https://open.feishu.cn',
      probe: async () => true,
      forceReconnect,
    });

    await vi.advanceTimersByTimeAsync(90_000);

    expect(forceReconnect).toHaveBeenCalledTimes(2);
    keepalive.stop();
  });
});

function disconnectedChannel(): LarkChannel {
  return {
    getConnectionStatus: () => ({ state: 'disconnected', reconnectAttempts: 3 }),
  } as unknown as LarkChannel;
}
