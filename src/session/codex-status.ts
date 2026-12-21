import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface CodexStatus {
  model?: string;
  reasoningEffort?: string;
  contextTokens?: number;
  contextWindow?: number;
}

const MAX_TAIL_BYTES = 1024 * 1024;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * codex exec reports billing totals for the turn. For the context gauge we
 * need the last individual model request, available in the thread rollout.
 * Keep /status passive and tolerate versions that don't store this metadata.
 */
export async function getCodexStatus({
  threadId,
  codexHome,
}: {
  threadId?: string;
  codexHome?: string;
}): Promise<CodexStatus> {
  if (!threadId || !THREAD_ID.test(threadId)) return {};
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  // Codex uses the local creation date. Search that day first, then the
  // surrounding UTC dates in case the device changed time zones.
  const created = Number.parseInt(threadId.slice(0, 13).replace('-', ''), 16);
  const local = created - new Date(created).getTimezoneOffset() * 60000;
  const dates = [local, created, created - 86400000, created + 86400000];
  for (const day of new Set(dates.map((ms) => new Date(ms).toISOString().slice(0, 10)))) {
    const dir = join(home, 'sessions', ...day.split('-'));
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const match = entries.find((entry) =>
        entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${threadId}.jsonl`),
      );
      if (!match) continue;
      const file = await open(join(dir, match.name), 'r');
      try {
        const { size } = await file.stat();
        const length = Math.min(size, MAX_TAIL_BYTES);
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
        const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
        if (length < size) lines.shift(); // The tail may start inside a message.
        return readStatus(lines, threadId);
      } finally {
        await file.close();
      }
    } catch {
      // Missing, archived, or unreadable. Never log a rollout path or contents.
    }
  }
  return {};
}

function readStatus(lines: string[], threadId: string): CodexStatus {
  const status: CodexStatus = {};
  for (const line of lines) {
    if (!/turn_context|thread_settings_applied|token_count|compacted|task_started/.test(line)) continue;
    try {
      const record = JSON.parse(line);
      const event = record?.type === 'event_msg' ? record.payload : undefined;
      if (record?.type === 'compacted' || record?.type === 'turn_context' || event?.type === 'task_started') {
        delete status.contextTokens;
        delete status.contextWindow;
      }
      const settings = record?.type === 'turn_context'
        ? record.payload
        : event?.type === 'thread_settings_applied' && (!event.thread_id || event.thread_id === threadId)
          ? event.thread_settings
          : undefined;
      if (typeof settings?.model === 'string') {
        const effort = settings.effort ?? settings.reasoning_effort;
        if (record.type === 'turn_context' || settings.model !== status.model) {
          delete status.reasoningEffort;
        }
        status.model = settings.model;
        if (typeof effort === 'string') status.reasoningEffort = effort;
      }
      if (event?.type !== 'token_count') continue;
      const used = event.info?.last_token_usage?.total_tokens;
      const limit = event.info?.model_context_window;
      if (Number.isSafeInteger(used) && used >= 0) {
        status.contextTokens = used;
        status.contextWindow = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
      }
    } catch {
      // A concurrently appended line may be incomplete.
    }
  }
  return status;
}
