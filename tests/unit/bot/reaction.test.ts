import { describe, expect, it, vi } from 'vitest';
import { addSteerReaction, addWorkingReaction } from '../../../src/bot/reaction';
import type { LarkChannel } from '@larksuite/channel';

function fakeChannel(addReaction: (messageId: string, emojiType: string) => Promise<string>): LarkChannel {
  return { addReaction } as unknown as LarkChannel;
}

describe('reaction helpers', () => {
  it('adds the Typing reaction for a working message', async () => {
    const addReaction = vi.fn(async () => 'reaction-1');
    await expect(addWorkingReaction(fakeChannel(addReaction), 'om_1')).resolves.toBe('reaction-1');
    expect(addReaction).toHaveBeenCalledWith('om_1', 'Typing');
  });

  it('marks a steered message with the JIAYI (+1) reaction', async () => {
    const addReaction = vi.fn(async () => 'reaction-2');
    await expect(addSteerReaction(fakeChannel(addReaction), 'om_2')).resolves.toBe('reaction-2');
    expect(addReaction).toHaveBeenCalledWith('om_2', 'JIAYI');
  });

  it('swallows reaction failures', async () => {
    const addReaction = vi.fn(async () => {
      throw new Error('rate limited');
    });
    await expect(addSteerReaction(fakeChannel(addReaction), 'om_3')).resolves.toBeUndefined();
  });
});
