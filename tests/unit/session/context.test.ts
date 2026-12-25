import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeClaudeSessionFile,
  clearClaudeContextCache,
  compactProducedNewBoundary,
  DEFAULT_CLAUDE_CONTEXT_WINDOW,
  effectiveContextTokens,
  formatCompactResult,
  formatContextStatusLine,
  ONE_MILLION_CONTEXT_WINDOW,
  resolveClaudeContextWindow,
} from '../../../src/session/context.js';

const cleanup: string[] = [];

afterEach(async () => {
  clearClaudeContextCache();
  await Promise.all(
    cleanup.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
    ),
  );
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-context-test-'));
  cleanup.push(dir);
  return dir;
}

function jsonl(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function assistant(
  usage: Record<string, unknown>,
  opts: { timestamp?: string; sidechain?: boolean; model?: string } = {},
): Record<string, unknown> {
  return {
    type: 'assistant',
    ...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
    ...(opts.sidechain ? { isSidechain: true } : {}),
    message: {
      role: 'assistant',
      model: opts.model ?? 'claude-sonnet-4-6',
      usage,
    },
  };
}

function compactBoundary(
  timestamp: string,
  metadata?: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    timestamp,
    ...(metadata ? { compactMetadata: metadata } : {}),
    ...extra,
  };
}

describe('Claude session context inspection', () => {
  it('reads the latest main-chain assistant usage and compaction metadata', async () => {
    const dir = await tempDir();
    const file = join(dir, 'session.jsonl');
    await writeFile(
      file,
      jsonl([
        assistant(
          {
            input_tokens: 500,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 200,
            output_tokens: 50,
          },
          { timestamp: '2026-01-01T10:00:00Z' },
        ),
        compactBoundary('2026-01-01T09:00:00Z', {
          trigger: 'auto',
          preTokens: 1_000_000,
          postTokens: 12_000,
          cumulativeDroppedTokens: 988_000,
        }),
        {
          type: 'user',
          message: { content: 'noise mentioning "usage" and compact_boundary as text' },
        },
        assistant(
          {
            input_tokens: 100,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 0,
            output_tokens: 30,
          },
          { timestamp: '2026-01-01T11:00:00Z' },
        ),
        assistant(
          { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
          { timestamp: '2026-01-01T11:30:00Z', model: '<synthetic>' },
        ),
        assistant(
          {
            input_tokens: 999_999,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 1,
          },
          { timestamp: '2026-01-01T12:00:00Z', sidechain: true },
        ),
        { type: 'user', message: { content: 'trailing message mentioning "usage"' } },
      ]),
      'utf8',
    );

    const info = await analyzeClaudeSessionFile(file);
    expect(info).not.toBeNull();
    expect(info?.lastUsage).toEqual({
      timestamp: '2026-01-01T11:00:00Z',
      contextTokens: 2100,
      inputTokens: 100,
      cacheReadTokens: 2000,
      cacheCreationTokens: 0,
      outputTokens: 30,
    });
    expect(info?.lastCompact).toEqual({
      timestamp: '2026-01-01T09:00:00Z',
      trigger: 'auto',
      preTokens: 1_000_000,
      postTokens: 12_000,
      cumulativeDroppedTokens: 988_000,
    });
    expect(info?.compactCount).toBe(1);
  });

  it('dedupes compaction boundaries and keeps the newest timestamp', async () => {
    const dir = await tempDir();
    const file = join(dir, 'session.jsonl');
    const newer = compactBoundary('2026-01-02T00:00:00Z', {
      trigger: 'auto',
      preTokens: 900,
      postTokens: 90,
    });
    await writeFile(
      file,
      jsonl([
        newer,
        compactBoundary(
          '2026-01-01T00:00:00Z',
          { trigger: 'manual', preTokens: 800, postTokens: 80 },
          { isSidechain: false },
        ),
        newer,
        compactBoundary('2026-01-01T05:00:00Z', { trigger: 'auto', preTokens: 850 }, {
          isSidechain: true,
        }),
        compactBoundary('2026-01-03T00:00:00Z'),
      ]),
      'utf8',
    );

    const info = await analyzeClaudeSessionFile(file);
    expect(info?.compactCount).toBe(3);
    expect(info?.lastCompact).toEqual({ timestamp: '2026-01-03T00:00:00Z' });
  });

  it('returns null for missing files and invalidates cache after appends', async () => {
    const dir = await tempDir();
    const missing = join(dir, 'missing.jsonl');
    await expect(analyzeClaudeSessionFile(missing)).resolves.toBeNull();

    const file = join(dir, 'session.jsonl');
    await writeFile(
      file,
      jsonl([
        assistant(
          { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 10 },
          { timestamp: '2026-01-01T10:00:00Z' },
        ),
      ]),
      'utf8',
    );
    const first = await analyzeClaudeSessionFile(file);
    expect(first?.lastUsage?.contextTokens).toBe(1000);

    await writeFile(
      file,
      jsonl([
        assistant(
          { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 10 },
          { timestamp: '2026-01-01T10:00:00Z' },
        ),
        assistant(
          { input_tokens: 50, cache_read_input_tokens: 1450, output_tokens: 20 },
          { timestamp: '2026-01-01T10:05:00Z' },
        ),
      ]),
      'utf8',
    );
    const second = await analyzeClaudeSessionFile(file);
    expect(second?.lastUsage?.contextTokens).toBe(1500);
    expect(second?.lastUsage?.timestamp).toBe('2026-01-01T10:05:00Z');
  });

  it('formats a compact status line', () => {
    expect(
      formatContextStatusLine({
        lastUsage: {
          timestamp: '2026-01-02T00:00:00.000Z',
          contextTokens: 420_000,
          inputTokens: 200,
          cacheReadTokens: 419_800,
          cacheCreationTokens: 0,
          outputTokens: 250,
        },
        lastCompact: {
          timestamp: '2026-01-01T01:02:03.000Z',
          trigger: 'auto',
          preTokens: 800_000,
          postTokens: 12_000,
        },
        compactCount: 5,
        windowTokens: ONE_MILLION_CONTEXT_WINDOW,
      }),
    ).toContain('420,000 / 1,000,000（42.0%）');

    const empty = formatContextStatusLine({
      lastUsage: null,
      lastCompact: null,
      compactCount: 0,
      windowTokens: DEFAULT_CLAUDE_CONTEXT_WINDOW,
    });
    expect(empty).toContain('尚无用量记录');
    expect(empty).toContain('未压缩过');
  });

  it('captures the latest local slash-command output for /compact errors', async () => {
    const dir = await tempDir();
    const file = join(dir, 'session.jsonl');
    await writeFile(
      file,
      jsonl([
        {
          type: 'system',
          subtype: 'local_command',
          content:
            '<local-command-stdout>Error during compaction: API Error: 402 Insufficient Balance (request_id: req-demo)</local-command-stdout>',
          timestamp: '2026-01-02T00:00:00Z',
        },
      ]),
      'utf8',
    );
    const info = await analyzeClaudeSessionFile(file);
    expect(info?.lastLocalCommandOutput).toBe(
      'Error during compaction: API Error: 402 Insufficient Balance (request_id: req-demo)',
    );
  });

  it('detects a new manual compaction boundary', () => {
    const before = {
      lastUsage: null,
      lastCompact: {
        timestamp: '2026-01-01T00:00:00Z',
        trigger: 'auto',
        preTokens: 800_000,
        postTokens: 12_000,
      },
      compactCount: 1,
    };
    expect(compactProducedNewBoundary(before, before)).toBe(false);
    expect(compactProducedNewBoundary(before, null)).toBe(false);
    expect(compactProducedNewBoundary(null, null)).toBe(false);
    expect(
      compactProducedNewBoundary(before, {
        ...before,
        lastCompact: {
          timestamp: '2026-01-02T00:00:00Z',
          trigger: 'manual',
          preTokens: 24_182,
          postTokens: 2_000,
        },
        compactCount: 2,
      }),
    ).toBe(true);
    expect(
      compactProducedNewBoundary(before, {
        ...before,
        lastCompact: null,
      }),
    ).toBe(false);
  });

  it('uses postTokens after a compaction until a newer assistant usage arrives', () => {
    const beforeCompaction = {
      lastUsage: {
        timestamp: '2026-01-02T03:51:05.000Z',
        contextTokens: 512_000,
        inputTokens: 100,
        cacheReadTokens: 511_900,
        cacheCreationTokens: 0,
        outputTokens: 50,
      },
      lastCompact: {
        timestamp: '2026-01-02T11:02:15.000Z',
        trigger: 'manual',
        preTokens: 512_500,
        postTokens: 20_000,
        durationMs: 74_542,
      },
      compactCount: 10,
    };
    expect(effectiveContextTokens(beforeCompaction)).toEqual({
      tokens: 20_000,
      afterCompact: true,
    });
    const statusLine = formatContextStatusLine({
      ...beforeCompaction,
      windowTokens: ONE_MILLION_CONTEXT_WINDOW,
    });
    expect(statusLine).toContain('20,000 / 1,000,000（2.0%，压缩后）');
    expect(statusLine).not.toContain('512,000');
    const result = formatCompactResult({
      ...beforeCompaction,
      sessionId: 'session-demo',
      cwd: '/demo',
      windowTokens: ONE_MILLION_CONTEXT_WINDOW,
    });
    expect(result).toContain('当前上下文：20,000 / 1,000,000（2.0%）');

    const afterNextRequest = {
      lastUsage: {
        timestamp: '2026-01-02T11:05:00.000Z',
        contextTokens: 19_100,
        inputTokens: 50,
        cacheReadTokens: 19_050,
        cacheCreationTokens: 0,
        outputTokens: 20,
      },
      lastCompact: beforeCompaction.lastCompact,
      compactCount: 10,
    };
    expect(effectiveContextTokens(afterNextRequest)).toEqual({
      tokens: 19_100,
      afterCompact: false,
    });
  });

  it('formats the /compact result with before/after tokens', () => {
    const text = formatCompactResult({
      sessionId: 'session-demo',
      cwd: '/demo',
      windowTokens: ONE_MILLION_CONTEXT_WINDOW,
      lastUsage: {
        timestamp: '2026-01-02T00:00:00Z',
        contextTokens: 2_000,
        inputTokens: 100,
        cacheReadTokens: 1_900,
        cacheCreationTokens: 0,
        outputTokens: 50,
      },
      lastCompact: {
        timestamp: '2026-01-02T00:00:00Z',
        trigger: 'manual',
        preTokens: 24_182,
        postTokens: 2_000,
        durationMs: 3704,
      },
      compactCount: 2,
    });
    expect(text).toContain('上下文压缩完成');
    expect(text).toContain('24,182 tokens → 压缩后：2,000 tokens');
    expect(text).toContain('释放 22,182');
    expect(text).toContain('手动 · 耗时 3.7s');
    expect(text).toContain('2,000 / 1,000,000（0.2%）');
    expect(text).toContain('/context');
  });
});

describe('Claude context window resolution', () => {
  it('treats the [1m] suffix as a 1M window even for custom model ids', () => {
    expect(resolveClaudeContextWindow('claude-opus-4-7[1m]', 'missing-settings.json')).toBe(
      ONE_MILLION_CONTEXT_WINDOW,
    );
    expect(resolveClaudeContextWindow('custom-model[1M]', 'missing-settings.json')).toBe(
      ONE_MILLION_CONTEXT_WINDOW,
    );
  });

  it('falls back to the 200k window for ordinary model selections', () => {
    expect(resolveClaudeContextWindow('claude-opus-4-7', 'missing-settings.json')).toBe(
      DEFAULT_CLAUDE_CONTEXT_WINDOW,
    );
    expect(resolveClaudeContextWindow(undefined, 'missing-settings.json')).toBe(
      DEFAULT_CLAUDE_CONTEXT_WINDOW,
    );
  });

  it('mirrors the tier env selected in ~/.claude/settings.json for default models', async () => {
    const dir = await tempDir();
    const settingsFile = join(dir, 'settings.json');
    await writeFile(
      settingsFile,
      JSON.stringify({
        model: 'fable',
        env: { ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-1[1m]' },
      }),
      'utf8',
    );
    expect(resolveClaudeContextWindow('default', settingsFile)).toBe(ONE_MILLION_CONTEXT_WINDOW);

    await writeFile(
      settingsFile,
      JSON.stringify({
        model: 'haiku',
        env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5' },
      }),
      'utf8',
    );
    expect(resolveClaudeContextWindow('default', settingsFile)).toBe(DEFAULT_CLAUDE_CONTEXT_WINDOW);
  });
});
