import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_MODEL, normalizeModelSelection } from '../agent/models';
import { claudeSettingsPath } from './claude-settings';
import { claudeProjectDir, formatRelTime } from './history';

export const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000;
export const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;

export interface ClaudeContextUsage {
  timestamp?: string;
  contextTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
}

export interface ClaudeCompactionInfo {
  timestamp?: string;
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  cumulativeDroppedTokens?: number;
  durationMs?: number;
}

export interface ClaudeSessionContext {
  lastUsage: ClaudeContextUsage | null;
  lastCompact: ClaudeCompactionInfo | null;
  compactCount: number;
  /** Plain-text stdout of the most recent local slash command (e.g. /compact error). */
  lastLocalCommandOutput?: string;
}

export interface ClaudeContextSnapshot extends ClaudeSessionContext {
  sessionId: string;
  cwd: string;
  windowTokens: number;
}

export interface ClaudeContextInspectOptions {
  cwd: string;
  sessionId: string;
  modelPreference?: string;
  settingsFile?: string;
}

interface ContextFileCacheEntry {
  size: number;
  mtimeMs: number;
  info: ClaudeSessionContext;
}

const contextFileCache = new Map<string, ContextFileCacheEntry>();

/** Visible for tests that reuse temporary file paths across cases. */
export function clearClaudeContextCache(): void {
  contextFileCache.clear();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Read a Claude Code session transcript to recover the current context size
 * and compaction history. Only lines that can contain usage or compaction
 * metadata are parsed, so multi-hundred-MB transcripts stay cheap to scan.
 */
export async function analyzeClaudeSessionFile(
  filePath: string,
): Promise<ClaudeSessionContext | null> {
  let st;
  try {
    st = await stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  const cached = contextFileCache.get(filePath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.info;

  let lastCompact: ClaudeCompactionInfo | null = null;
  let compactCount = 0;
  let lastLocalCommandOutput: string | undefined;
  const seenCompacts = new Set<string>();
  const usageCandidates: string[] = [];
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (
        !line.includes('compact_boundary') &&
        !line.includes('"usage"') &&
        !line.includes('local_command')
      ) {
        continue;
      }

      if (line.includes('local_command')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = undefined;
        }
        const obj = asRecord(parsed);
        if (obj?.type === 'system' && obj.subtype === 'local_command' && obj.isSidechain !== true) {
          const content = stringValue(obj.content);
          if (content) {
            const match = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(content);
            const text = (match?.[1] ?? content).trim();
            if (text) lastLocalCommandOutput = text;
          }
          continue;
        }
      }

      if (line.includes('compact_boundary')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = undefined;
        }
        const obj = asRecord(parsed);
        if (obj?.type === 'system' && obj.subtype === 'compact_boundary' && obj.isSidechain !== true) {
          const meta = asRecord(obj.compactMetadata) ?? {};
          const timestamp = stringValue(obj.timestamp);
          const trigger = stringValue(meta.trigger);
          const preTokens = finiteNumber(meta.preTokens);
          const postTokens = finiteNumber(meta.postTokens);
          const cumulativeDroppedTokens = finiteNumber(meta.cumulativeDroppedTokens);
          const durationMs = finiteNumber(meta.durationMs);
          const dedupeKey = `${timestamp ?? ''}|${preTokens ?? ''}|${postTokens ?? ''}|${cumulativeDroppedTokens ?? ''}`;
          if (!seenCompacts.has(dedupeKey)) {
            seenCompacts.add(dedupeKey);
            compactCount += 1;
          }
          const tsMs = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
          const prevMs =
            lastCompact?.timestamp === undefined
              ? Number.NEGATIVE_INFINITY
              : Date.parse(lastCompact.timestamp);
          if (!lastCompact || (Number.isFinite(tsMs) && tsMs >= prevMs)) {
            lastCompact = {
              ...(timestamp !== undefined ? { timestamp } : {}),
              ...(trigger !== undefined ? { trigger } : {}),
              ...(preTokens !== undefined ? { preTokens } : {}),
              ...(postTokens !== undefined ? { postTokens } : {}),
              ...(cumulativeDroppedTokens !== undefined ? { cumulativeDroppedTokens } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            };
          }
          continue;
        }
      }

      if (line.includes('"usage"')) {
        usageCandidates.push(line);
        if (usageCandidates.length > 64) usageCandidates.shift();
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  let lastUsage: ClaudeContextUsage | null = null;
  for (let i = usageCandidates.length - 1; i >= 0; i -= 1) {
    const candidate = usageCandidates[i];
    if (candidate === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const obj = asRecord(parsed);
    if (!obj || obj.isSidechain === true || obj.type !== 'assistant') continue;
    const msg = asRecord(obj.message);
    if (!msg || msg.role !== 'assistant' || msg.model === '<synthetic>') continue;
    const usage = asRecord(msg.usage);
    if (!usage) continue;
    const inputTokens = finiteNumber(usage.input_tokens) ?? 0;
    const cacheReadTokens = finiteNumber(usage.cache_read_input_tokens) ?? 0;
    const cacheCreationTokens = finiteNumber(usage.cache_creation_input_tokens) ?? 0;
    const contextTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
    if (contextTokens <= 0) continue;
    const outputTokens = finiteNumber(usage.output_tokens) ?? 0;
    const timestamp = stringValue(obj.timestamp);
    lastUsage = {
      ...(timestamp !== undefined ? { timestamp } : {}),
      contextTokens,
      inputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      outputTokens,
    };
    break;
  }

  const info: ClaudeSessionContext = {
    lastUsage,
    lastCompact,
    compactCount,
    ...(lastLocalCommandOutput !== undefined ? { lastLocalCommandOutput } : {}),
  };
  contextFileCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, info });
  if (contextFileCache.size > 16) {
    const oldest = contextFileCache.keys().next();
    if (!oldest.done) contextFileCache.delete(oldest.value);
  }
  return info;
}

/**
 * Best-effort context window for a Claude Code model selection. The explicit
 * `[1m]` suffix means 1M; otherwise use Claude Code's default 200k window.
 * For "follow default" selections, mirror Claude Code by checking the tier
 * env var selected in ~/.claude/settings.json.
 */
export function resolveClaudeContextWindow(
  modelPreference: string | undefined,
  settingsFile: string = claudeSettingsPath(),
): number {
  if (typeof modelPreference === 'string' && /\[1m\]/i.test(modelPreference)) {
    return ONE_MILLION_CONTEXT_WINDOW;
  }
  const normalized = normalizeModelSelection('claude', modelPreference);
  if (/\[1m\]/i.test(normalized)) return ONE_MILLION_CONTEXT_WINDOW;
  if (normalized !== DEFAULT_MODEL) return DEFAULT_CLAUDE_CONTEXT_WINDOW;

  try {
    const settings = asRecord(JSON.parse(readFileSync(settingsFile, 'utf8')));
    const env = asRecord(settings?.env) ?? {};
    const modelSetting =
      typeof settings?.model === 'string' ? settings.model.trim().toLowerCase() : '';
    const tierEnv: Record<string, string> = {
      fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
      opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
      sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
      haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    };
    const keys: string[] = [];
    const tierKey = modelSetting ? tierEnv[modelSetting] : undefined;
    if (tierKey !== undefined) keys.push(tierKey);
    keys.push(
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    );
    for (const key of keys) {
      const value = env[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      return /\[1m\]/i.test(value)
        ? ONE_MILLION_CONTEXT_WINDOW
        : DEFAULT_CLAUDE_CONTEXT_WINDOW;
    }
  } catch {
    // Missing or unreadable settings — fall back to Claude Code's default window.
  }
  return DEFAULT_CLAUDE_CONTEXT_WINDOW;
}

export async function inspectClaudeSessionContext(
  options: ClaudeContextInspectOptions,
): Promise<ClaudeContextSnapshot | null> {
  const filePath = join(claudeProjectDir(options.cwd), `${options.sessionId}.jsonl`);
  const info = await analyzeClaudeSessionFile(filePath);
  if (!info) return null;
  return {
    ...info,
    sessionId: options.sessionId,
    cwd: options.cwd,
    windowTokens: resolveClaudeContextWindow(options.modelPreference, options.settingsFile),
  };
}

export function formatTokenCount(tokens: number | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '?';
  return Math.round(tokens).toLocaleString('en-US');
}

export function formatContextTimestamp(timestamp: string | undefined): string {
  const ms = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return '时间未知';
  let absolute: string;
  try {
    absolute = new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    absolute = new Date(ms).toISOString();
  }
  return `${absolute} · ${formatRelTime(ms)}`;
}

export function formatCompactionTrigger(trigger: string | undefined): string {
  if (trigger === 'auto') return '自动';
  if (trigger === 'manual') return '手动';
  return trigger ?? '未知';
}

/**
 * Current context size. After a compaction but before the next model request,
 * the last assistant usage still describes the pre-compaction prompt, so use
 * the boundary's postTokens instead.
 */
export function effectiveContextTokens(
  context: Pick<ClaudeSessionContext, 'lastUsage' | 'lastCompact'>,
): { tokens: number; afterCompact: boolean } | null {
  const compact = context.lastCompact;
  const usage = context.lastUsage;
  if (compact && typeof compact.postTokens === 'number') {
    const compactMs = compact.timestamp === undefined ? Number.NaN : Date.parse(compact.timestamp);
    const usageMs = usage?.timestamp === undefined ? Number.NaN : Date.parse(usage.timestamp);
    const newer =
      usage === null ||
      (Number.isFinite(compactMs) && (!Number.isFinite(usageMs) || compactMs >= usageMs));
    if (newer) return { tokens: compact.postTokens, afterCompact: true };
  }
  if (usage) return { tokens: usage.contextTokens, afterCompact: false };
  return null;
}

export function formatContextStatusLine(
  snapshot: ClaudeSessionContext & { windowTokens: number },
): string {
  const parts: string[] = [];
  const current = effectiveContextTokens(snapshot);
  if (current) {
    const pct =
      snapshot.windowTokens > 0
        ? ((current.tokens / snapshot.windowTokens) * 100).toFixed(1)
        : '?';
    parts.push(
      `当前 ${formatTokenCount(current.tokens)} / ${formatTokenCount(snapshot.windowTokens)}（${pct}%${current.afterCompact ? '，压缩后' : ''}）`,
    );
  } else {
    parts.push('尚无用量记录');
  }
  if (snapshot.lastCompact) {
    parts.push(
      `已压缩 ${snapshot.compactCount} 次，最近 ${formatContextTimestamp(snapshot.lastCompact.timestamp)}`,
    );
  } else {
    parts.push('未压缩过');
  }
  return `🧠 **上下文**: ${parts.join(' · ')}`;
}

export function compactProducedNewBoundary(
  before: ClaudeSessionContext | null,
  after: ClaudeSessionContext | null,
): boolean {
  const next = after?.lastCompact;
  if (!next) return false;
  const prev = before?.lastCompact;
  if (!prev) return true;
  return (
    prev.timestamp !== next.timestamp ||
    prev.preTokens !== next.preTokens ||
    prev.postTokens !== next.postTokens
  );
}

export function formatCompactResult(snapshot: ClaudeContextSnapshot): string {
  const lines = ['✅ **上下文压缩完成**'];
  const compact = snapshot.lastCompact;
  if (compact) {
    const pre = formatTokenCount(compact.preTokens);
    const post = formatTokenCount(compact.postTokens);
    const released =
      typeof compact.preTokens === 'number' && typeof compact.postTokens === 'number'
        ? formatTokenCount(Math.max(0, compact.preTokens - compact.postTokens))
        : '?';
    lines.push(`• 压缩前：${pre} tokens → 压缩后：${post} tokens（释放 ${released}）`);
    const meta = [formatCompactionTrigger(compact.trigger)];
    if (typeof compact.durationMs === 'number') {
      meta.push(`耗时 ${(compact.durationMs / 1000).toFixed(1)}s`);
    }
    lines.push(`• 触发：${meta.join(' · ')}`);
  }
  const current = effectiveContextTokens(snapshot);
  if (current) {
    const pct =
      snapshot.windowTokens > 0
        ? ((current.tokens / snapshot.windowTokens) * 100).toFixed(1)
        : '?';
    lines.push(
      `• 当前上下文：${formatTokenCount(current.tokens)} / ${formatTokenCount(snapshot.windowTokens)}（${pct}%）`,
    );
  }
  lines.push('', '发送 `/context` 查看完整状态；较早的对话已折叠为摘要。');
  return lines.join('\n');
}
