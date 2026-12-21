import { describe, expect, it } from 'vitest';
import { helpCard, statusCard, type StatusInfo } from '../../../src/card/templates.js';

const info: StatusInfo = {
  profileName: 'agent',
  sessionId: 'abcdef01-private-thread-id',
  sessionStale: false,
  agentName: 'Codex CLI',
  runtimeAccess: { label: 'sandbox', value: 'workspace-write/workspace-write' },
  activeRun: false,
  activeScopes: ['private-scope'],
  scope: 'private-scope',
  ownerState: 'ok',
  chatMode: 'topic',
};

describe('Codex controls in chat', () => {
  it('distinguishes selection from observed values and displays measured context usage', () => {
    const card = JSON.stringify(statusCard({
      ...info,
      codex: {
        device: 'Laptop', model: 'next-model', reasoningEffort: 'high', scopeLabel: '会话设置',
        last: { model: 'previous-model', reasoningEffort: 'low', contextTokens: 2500, contextWindow: 10000 },
      },
    }));
    for (const text of [
      'Laptop · Codex', '当前话题', 'next-model', 'high', '会话设置', '最近执行', 'previous-model',
      'low', '2,500 / 10,000（25%）', '工作区可写', 'abcdef01', '"cmd":"model"',
    ]) expect(card).toContain(text);
    expect(card).not.toMatch(/private-scope|private-thread-id|本机/);
  });

  it('omits missing metrics while keeping explicit zero usage and stale state visible', () => {
    const codex = { device: 'Laptop', scopeLabel: '机器人默认', stale: true };
    const card = JSON.stringify(statusCard({ ...info, codex }));
    expect(card).toContain('Codex 默认');
    expect(card).toContain('暂未刷新');
    expect(card).not.toMatch(/最近执行|上下文/);
    expect(JSON.stringify(statusCard({ ...info, codex: { ...codex, last: { contextTokens: 0 } } })))
      .toContain('0 tokens');
  });

  it('keeps permission limits and hashed comment controls available on the device card', () => {
    const card = JSON.stringify(statusCard({
      ...info,
      codex: { device: 'Laptop', scopeLabel: '机器人默认' },
      runtimeAccess: { label: 'sandbox', value: 'read-only/workspace-write' },
      activeCommentScopes: ['comment:0123456789abcdef'],
      larkCliStatus: 'user-missing',
    }));
    expect(card).toContain('只读（上限为工作区可写）');
    expect(card).toContain('comment:0123456789abcdef');
    expect(card).toContain('用户未授权');
    expect(card).not.toContain('private-scope');
  });

  it('only advertises Codex model controls to Codex users', () => {
    const help = JSON.stringify(helpCard('Codex CLI'));
    expect(help).toContain('/model');
    expect(help).toContain('/effort');
    expect(help).not.toContain('本机');
    expect(JSON.stringify(helpCard('Claude Code'))).not.toMatch(/\/model|\/effort/);
  });
});
