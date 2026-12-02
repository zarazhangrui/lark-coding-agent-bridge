import type { LarkChannel } from '@larksuite/channel';
import type { KnownChat } from '../../commands/types';
import { log } from '../../core/logger';
import { userFirst, type LarkUserReads } from './user-read';

async function listKnownChats(channel: LarkChannel, reads?: LarkUserReads): Promise<KnownChat[]> {
  const summaries = await userFirst(reads, 'lark-info',
    () => reads!.listChats({ pageSize: 100, maxPages: 5 }),
    () => channel.listChats({ pageSize: 100, maxPages: 5 }),
  );
  const chats: KnownChat[] = summaries.map((c) => ({
    id: c.id,
    name: c.name || '(无名)',
  }));
  log.info('lark-info', 'chats-fetched', { count: chats.length });
  return chats;
}

const failureReason = (err: unknown): string => err instanceof Error ? err.message : String(err);

export async function fetchKnownChats(
  channel: LarkChannel,
  reads?: LarkUserReads,
): Promise<KnownChat[]> {
  try {
    return await listKnownChats(channel, reads);
  } catch (err) {
    log.warn('lark-info', 'chats-fetch-failed', { err: failureReason(err) });
    return [];
  }
}

/** Refreshes the bot's group list every 30 minutes, publishing only non-empty results. */
export function startKnownChatsRefresh(
  channel: LarkChannel,
  publish: (chats: KnownChat[]) => void,
  reads?: LarkUserReads,
): { stop(): void } {
  // A standing cause (a scope the app lacks) fails every refresh the same way;
  // it is reported when it appears or changes, not every half hour.
  let reported: string | undefined;
  const refresh = async (): Promise<void> => {
    try {
      const chats = await listKnownChats(channel, reads);
      reported = undefined;
      if (chats.length > 0) publish(chats);
    } catch (err) {
      const reason = failureReason(err);
      if (reason !== reported) log.warn('lark-info', 'chats-fetch-failed', { err: reason });
      reported = reason;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), 30 * 60 * 1000);
  return { stop: () => clearInterval(timer) };
}
