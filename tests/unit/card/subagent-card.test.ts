import { describe, expect, it } from 'vitest';
import { statusCard, subagentCard } from '../../../src/card/templates.js';

describe('subagent card', () => {
  it('shows the current model and renders switch buttons', () => {
    const card = JSON.stringify(
      subagentCard({
        model: 'claude-sonnet-4-6',
        force: true,
        source: 'settings',
        settingsPath: 'C:\\Users\\demo\\.claude\\settings.json',
      }),
    );
    expect(card).toContain('Subagent 模型');
    expect(card).toContain('claude-sonnet-4-6');
    expect(card).toContain('Sonnet 4.6');
    expect(card).toContain('强制所有 subagent 使用该模型');
    expect(card).toContain('"cmd":"subagent.clear"');
    expect(card).toContain('"cmd":"subagent.use"');
    expect(card).toContain('"arg":"claude-opus-4-7"');
  });

  it('shows the default state and warns when process env overrides settings', () => {
    const card = JSON.stringify(
      subagentCard({
        model: 'claude-opus-4-7',
        force: true,
        source: 'env',
        settingsPath: '/home/demo/.claude/settings.json',
      }),
    );
    expect(card).toContain('进程环境变量');
    expect(card).toContain('CLAUDE_CODE_SUBAGENT_MODEL');

    const unset = JSON.stringify(
      subagentCard({
        force: false,
        source: 'unset',
        settingsPath: '/home/demo/.claude/settings.json',
      }),
    );
    expect(unset).toContain('跟随 Claude Code 默认');
  });

  it('adds a subagent line to /status when provided', () => {
    const base = {
      profileName: 'claude',
      cwd: '/demo',
      sessionId: 'session-demo',
      sessionStale: false,
      agentName: 'Claude Code',
      runtimeAccess: { label: 'permission', value: 'plan' },
      activeRun: false,
      ownerState: 'ok owner=present',
      scope: 'chat-1',
      chatMode: 'p2p' as const,
    };
    const withSubagent = JSON.stringify(
      statusCard({
        ...base,
        subagent: {
          model: 'claude-sonnet-4-6',
          force: true,
          source: 'settings',
          settingsPath: '/demo/.claude/settings.json',
        },
      }),
    );
    expect(withSubagent).toContain('**subagent**');
    expect(withSubagent).toContain('Sonnet 4.6 · 强制');
    expect(JSON.stringify(statusCard(base))).not.toContain('**subagent**');
  });
});
