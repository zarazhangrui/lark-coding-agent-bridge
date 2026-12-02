import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchKnownChats, startKnownChatsRefresh } from '../../../../src/channels/lark/lark-info';
import type { KnownChat } from '../../../../src/commands/types';
import { log } from '../../../../src/core/logger';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const denied = () => new Error('Request failed with status code 400 (API code 99991672: Access denied.)');

function channelAnswering(results: Array<Error | Array<{ id: string; name: string }>>): LarkChannel {
  return {
    async listChats() {
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as LarkChannel;
}

describe('the list of chats the bot is in', () => {
  it('is refreshed every 30 minutes, reporting a failure when it appears or changes', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    vi.spyOn(log, 'info').mockImplementation(() => {});
    const published: KnownChat[][] = [];
    const refresh = startKnownChatsRefresh(
      channelAnswering([denied(), denied(), new Error('timeout of 30000ms exceeded'), [{ id: 'oc_1', name: '' }], denied(), denied()]),
      chats => published.push(chats),
    );

    await vi.advanceTimersByTimeAsync(5 * 30 * 60 * 1000);
    refresh.stop();

    expect(published).toEqual([[{ id: 'oc_1', name: '(无名)' }]]);
    expect(warn.mock.calls.map(([, event, fields]) => `${event}: ${String(fields?.err)}`)).toEqual([
      'chats-fetch-failed: Request failed with status code 400 (API code 99991672: Access denied.)',
      'chats-fetch-failed: timeout of 30000ms exceeded',
      'chats-fetch-failed: Request failed with status code 400 (API code 99991672: Access denied.)',
    ]);
  });

  it('reports every failure of a lookup someone asked for', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const channel = channelAnswering([denied(), denied()]);

    expect(await fetchKnownChats(channel)).toEqual([]);
    expect(await fetchKnownChats(channel)).toEqual([]);

    expect(warn).toHaveBeenCalledTimes(2);
  });
});
