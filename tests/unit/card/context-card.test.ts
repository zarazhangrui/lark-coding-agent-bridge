import { describe, expect, it } from 'vitest';
import { contextCard, statusCard } from '../../../src/card/templates.js';
import type { ClaudeContextSnapshot } from '../../../src/session/context.js';

const snapshot: ClaudeContextSnapshot = {
  sessionId: '01234567-89ab-4cde-8f01-23456789abcd',
  cwd: 'C:\\Users\\demo\\project',
  windowTokens: 1_000_000,
  lastUsage: {
    timestamp: '2026-01-02T03:04:05.000Z',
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
    cumulativeDroppedTokens: 1_234_567,
  },
  compactCount: 5,
};

describe('context card', () => {
  it('renders usage, compaction history, and refresh actions', () => {
    const card = JSON.stringify(contextCard(snapshot, 'claude-sonnet-4-6'));
    expect(card).toContain('上下文状态');
    expect(card).toContain('01234567…');
    expect(card).toContain('claude-sonnet-4-6');
    expect(card).toContain('420,000 / 1,000,000 tokens（42.0%）');
    expect(card).toContain('input 200 + cache_read 419,800 + cache_create 0；output 250');
    expect(card).toContain('已压缩 5 次');
    expect(card).toContain('自动，800,000 → 12,000 tokens');
    expect(card).toContain('"cmd":"context"');
    expect(card).toContain('"cmd":"compact"');
  });

  it('handles sessions that have not compacted yet', () => {
    const card = JSON.stringify(
      contextCard(
        {
          ...snapshot,
          lastUsage: null,
          lastCompact: null,
          compactCount: 0,
        },
        undefined,
      ),
    );
    expect(card).toContain('尚无 assistant 用量记录');
    expect(card).toContain('尚未发生过上下文压缩');
  });

  it('adds the summary line to /status only when context data exists', () => {
    const base = {
      profileName: 'claude',
      cwd: snapshot.cwd,
      sessionId: snapshot.sessionId,
      sessionStale: false,
      agentName: 'Claude Code',
      runtimeAccess: { label: 'permission', value: 'plan' },
      activeRun: false,
      ownerState: 'ok owner=present',
      scope: 'chat-1',
      chatMode: 'p2p' as const,
    };
    expect(JSON.stringify(statusCard({ ...base, context: snapshot }))).toContain(
      '420,000 / 1,000,000（42.0%）',
    );
    expect(JSON.stringify(statusCard(base))).not.toContain('**上下文**');
  });
});
