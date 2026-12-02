import { createLarkChannel, LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { reconnectSocket } from '../../../../src/channels/lark/sdk';

describe('replacing a Lark channel socket in place', () => {
  it('finds the routine in the installed SDK', () => {
    // `reconnectSocket` reaches past the SDK's typed surface, so the compiler
    // cannot tell when an upgrade removes what it calls.
    expect(typeof (LarkChannel.prototype as unknown as { forceReconnect?: unknown }).forceReconnect).toBe('function');
  });

  it('drops the stuck socket and opens a new one on the same channel', async () => {
    const channel = createLarkChannel({ appId: 'cli_0000000000000000', appSecret: 'test-secret' });
    const stuck = { close: vi.fn() };
    const fresh = { close: vi.fn() };
    channel.rawWsClient = stuck as never;
    const internals = channel as unknown as { connectWebSocket(timeoutMs: number): Promise<void> };
    const open = vi.spyOn(internals, 'connectWebSocket').mockImplementation(async () => { channel.rawWsClient = fresh as never; });
    const disconnect = vi.spyOn(channel, 'disconnect');
    const onMessage = vi.fn();
    channel.on('message', onMessage);

    await reconnectSocket(channel);

    expect(stuck.close).toHaveBeenCalledWith({ force: true });
    expect(open).toHaveBeenCalledTimes(1);
    expect(channel.rawWsClient).toBe(fresh);
    expect(fresh.close).not.toHaveBeenCalled();
    // The channel itself is never closed: that would drop its dedup state and handlers.
    expect(disconnect).not.toHaveBeenCalled();
    expect((channel as unknown as { handlers: { message?: unknown } }).handlers.message).toBe(onMessage);
  });

  it('reports a failed handshake to the caller', async () => {
    const channel = createLarkChannel({ appId: 'cli_0000000000000000', appSecret: 'test-secret' });
    const internals = channel as unknown as { connectWebSocket(timeoutMs: number): Promise<void> };
    vi.spyOn(internals, 'connectWebSocket').mockRejectedValue(new Error('WebSocket handshake did not complete within 15000ms'));

    await expect(reconnectSocket(channel)).rejects.toThrow('handshake did not complete');
  });

  it('names an SDK that cannot do it', async () => {
    await expect(reconnectSocket({} as LarkChannel)).rejects.toThrow('forceReconnect');
  });
});
