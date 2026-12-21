import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCodexStatus } from '../../../src/session/codex-status.js';

// UUIDv7 timestamp 2026-04-01 00:00 UTC.
const threadId = '019d4657-0000-7abc-8def-123456789abc';
const otherId = '019d4657-0000-7abc-8def-123456789abd';
let home: string;

async function rollout(records: unknown[], id = threadId, day = '2026-04-01') {
  const dir = join(home, 'sessions', ...day.split('-'));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `rollout-${day}T00-00-00-${id}.jsonl`),
    records.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n'),
  );
}

function context(tokens: number, limit?: number) {
  return {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: 900000 },
        last_token_usage: { total_tokens: tokens },
        model_context_window: limit,
      },
    },
  };
}

describe('Codex session metadata for /status', () => {
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'codex-status-'));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('reads the selected thread and its last context size, never the session billing total', async () => {
    await rollout([context(125, 500)], otherId);
    await rollout([
      { type: 'turn_context', payload: { model: 'old', effort: 'high' } },
      context(250, 500),
      { type: 'turn_context', payload: { model: 'new', effort: 'extended' } },
      context(17, 1000),
      { type: 'event_msg', payload: { type: 'token_count', info: null } },
      '{"type":"turn_context","payload":',
    ]);
    await expect(getCodexStatus({ threadId, codexHome: home })).resolves.toEqual({
      model: 'new', reasoningEffort: 'extended', contextTokens: 17, contextWindow: 1000,
    });
  });

  it('handles timezone boundaries, respects CODEX_HOME and ignores copied thread settings', async () => {
    vi.stubEnv('CODEX_HOME', home);
    await rollout([
      { type: 'event_msg', payload: {
        type: 'thread_settings_applied', thread_id: threadId,
        thread_settings: { model: 'chosen', reasoning_effort: 'low' },
      } },
      { type: 'event_msg', payload: {
        type: 'thread_settings_applied', thread_id: otherId,
        thread_settings: { model: 'other', reasoning_effort: 'medium' },
      } },
      context(0),
    ], threadId, '2026-03-31');
    await expect(getCodexStatus({ threadId })).resolves.toEqual({
      model: 'chosen', reasoningEffort: 'low', contextTokens: 0,
    });
    await expect(getCodexStatus({ threadId, codexHome: join(home, 'other') })).resolves.toEqual({});
  });

  it('ignores stale usage after compaction and reads a bounded tail even for long sessions', async () => {
    await rollout([
      { type: 'turn_context', payload: { model: 'outside-tail' } },
      { type: 'response_item', payload: { message: 'x'.repeat(2 ** 20) } },
      context(42, 1000),
      { type: 'compacted', payload: {} },
      context(-7, 1000),
    ]);
    await expect(getCodexStatus({ threadId, codexHome: home })).resolves.toEqual({});
  });

  it('does not reuse the previous turn’s context or effort before new data arrives', async () => {
    await rollout([
      { type: 'turn_context', payload: { model: 'old', effort: 'high' } },
      context(12, 1000),
      { type: 'turn_context', payload: { model: 'new' } },
      { type: 'event_msg', payload: {
        type: 'token_count', info: { total_token_usage: { total_tokens: 5000 } },
      } },
    ]);
    await expect(getCodexStatus({ threadId, codexHome: home })).resolves.toEqual({ model: 'new' });
  });

  it('omits missing sessions and invalid ids without looking up unrelated threads', async () => {
    await rollout([context(123, 456)], otherId);
    for (const id of [undefined, '../other', threadId]) {
      await expect(getCodexStatus({ threadId: id, codexHome: home })).resolves.toEqual({});
    }
  });
});
