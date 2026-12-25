import { DEFAULT_MODEL, supportedModels } from '../agent/models';
import {
  CLAUDE_SUBAGENT_FORCE_ENV,
  CLAUDE_SUBAGENT_MODEL_ENV,
  type SubagentSetting,
} from '../session/claude-settings';
import {
  effectiveContextTokens,
  formatCompactionTrigger,
  formatContextStatusLine,
  formatContextTimestamp,
  formatTokenCount,
  type ClaudeContextSnapshot,
} from '../session/context';

interface ButtonSpec {
  text: string;
  value: Record<string, unknown>;
  style?: 'primary' | 'danger' | 'default';
}

function button(spec: ButtonSpec): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    type: spec.style ?? 'default',
    value: spec.value,
  };
}

function divMd(content: string): object {
  return { tag: 'div', text: { tag: 'lark_md', content } };
}

function actions(buttons: ButtonSpec[]): object {
  return { tag: 'action', actions: buttons.map(button) };
}

const HR: object = { tag: 'hr' };

function shell(title: string, elements: object[]): object {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: title } },
    elements,
  };
}

export function workspacesCard(current: string | undefined, named: Record<string, string>): object {
  const entries = Object.entries(named);
  const elements: object[] = [];

  elements.push(divMd(`当前 cwd：\`${escapeCode(current ?? '(未设置)')}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('暂无命名工作目录。'));
    elements.push(
      divMd('💡 发送 `/ws save <name>` 把当前 cwd 存为命名工作目录'),
    );
  } else {
    elements.push(HR);
    entries.forEach(([name, path], i) => {
      const marker = path === current ? '  ← 当前' : '';
      elements.push(divMd(`**${escapeMd(name)}** → \`${escapeCode(path)}\`${marker}`));
      elements.push(
        actions([
          { text: '切换到此处', value: { cmd: 'ws.use', name }, style: 'primary' },
          { text: '删除', value: { cmd: 'ws.remove', name }, style: 'danger' },
        ]),
      );
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell('📂 工作目录', elements);
}

export interface StatusInfo {
  profileName: string;
  cwd?: string;
  sessionId?: string;
  emptySessionText?: string;
  sessionStale: boolean;
  context?: ClaudeContextSnapshot;
  subagent?: SubagentSetting;
  agentName: string;
  runtimeAccess: {
    label: string;
    value: string;
  };
  larkCliStatus?: 'app' | 'user-ready' | 'user-missing' | 'check-failed';
  activeRun: boolean;
  activeScopes?: string[];
  activeCommentScopes?: string[];
  queue?: { active: number; waiting: number; cap: number };
  ownerState: string;
  /** Session scope (= chatId or chatId:threadId in topic groups). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? ' ⚠️ 旧 cwd，下一条会新建' : ''}`
    : (info.emptySessionText ?? '(无)');
  // For topic groups, surface that the scope is per-topic so the user
  // knows /cd / /new only affect this topic.
  const scopeLine =
    info.chatMode === 'topic'
      ? `\`${escapeCode(info.scope)}\` _（话题独立 session）_`
      : `\`${escapeCode(info.scope)}\``;
  const cwdLine = info.cwd ? `\`${escapeCode(info.cwd)}\`` : '(未设置)';
  const queueLine = info.queue
    ? `${info.queue.active}/${info.queue.cap} active, ${info.queue.waiting} waiting`
    : 'unknown';
  const lines = [
    `🧭 **scope**: ${scopeLine}`,
    `🧩 **profile**: ${escapeMd(info.profileName)}`,
    `📁 **cwd**: ${cwdLine}`,
    `🔗 **session**: ${sessionLine}`,
    ...(info.context ? [formatContextStatusLine(info.context)] : []),
    ...(info.subagent
      ? [
          `🧬 **subagent**: ${escapeMd(subagentModelLabel(info.subagent.model))}${
            info.subagent.model
              ? info.subagent.force
                ? ' · 强制'
                : ' · 不强制'
              : ''
          }${info.subagent.source === 'env' ? ' _（进程环境变量）_' : ''}`,
        ]
      : []),
    `🤖 **agent**: ${escapeMd(info.agentName)}`,
    `🛡 **${escapeMd(info.runtimeAccess.label)}**: ${escapeMd(info.runtimeAccess.value)}`,
    ...(info.larkCliStatus ? [`🔐 **lark-cli**: ${info.larkCliStatus}`] : []),
    `🏃 **active run**: ${info.activeRun ? 'yes' : 'no'}`,
    ...(info.activeScopes && info.activeScopes.length > 0
      ? [
          `🏃 **active scopes**: ${info.activeScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    ...(info.activeCommentScopes && info.activeCommentScopes.length > 0
      ? [
          `📝 **comment runs**: ${info.activeCommentScopes.map((scope) => `\`${escapeCode(scope)}\``).join(', ')}`,
        ]
      : []),
    `🚦 **queue**: ${queueLine}`,
    `👤 **owner API**: ${escapeMd(info.ownerState)}`,
  ];
  return shell('📊 当前状态', [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '🆕 新会话', value: { cmd: 'new' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '💡 帮助', value: { cmd: 'help' } },
    ]),
  ]);
}

export function contextCard(snapshot: ClaudeContextSnapshot, modelLabel?: string): object {
  const lines = [
    `🔗 **session**: \`${snapshot.sessionId.slice(0, 8)}…\`${modelLabel ? ` · ${escapeMd(modelLabel)}` : ''}`,
    `📁 **cwd**: \`${escapeCode(snapshot.cwd)}\``,
  ];
  const current = effectiveContextTokens(snapshot);
  if (current) {
    const pct =
      snapshot.windowTokens > 0
        ? ((current.tokens / snapshot.windowTokens) * 100).toFixed(1)
        : '?';
    lines.push(
      `🧠 **当前上下文**: ${formatTokenCount(current.tokens)} / ${formatTokenCount(snapshot.windowTokens)} tokens（${pct}%）${current.afterCompact ? '（压缩后估算）' : ''}`,
    );
    const u = snapshot.lastUsage;
    if (u) {
      lines.push(
        `　└ input ${formatTokenCount(u.inputTokens)} + cache_read ${formatTokenCount(u.cacheReadTokens)} + cache_create ${formatTokenCount(u.cacheCreationTokens)}；output ${formatTokenCount(u.outputTokens)}`,
      );
      lines.push(
        `　└ 上次请求${current.afterCompact ? '（压缩前）' : ''}：${formatContextTimestamp(u.timestamp)}`,
      );
    }
  } else {
    lines.push('🧠 **当前上下文**: 尚无 assistant 用量记录');
  }
  if (snapshot.lastCompact) {
    const c = snapshot.lastCompact;
    let detail = formatCompactionTrigger(c.trigger);
    if (typeof c.preTokens === 'number' && typeof c.postTokens === 'number') {
      detail += `，${formatTokenCount(c.preTokens)} → ${formatTokenCount(c.postTokens)} tokens`;
    } else if (typeof c.preTokens === 'number') {
      detail += `，压缩前 ${formatTokenCount(c.preTokens)} tokens`;
    }
    lines.push(
      `🗜 **压缩**: 已压缩 ${snapshot.compactCount} 次；最近一次 ${formatContextTimestamp(c.timestamp)}（${detail}）`,
    );
  } else {
    lines.push('🗜 **压缩**: 尚未发生过上下文压缩');
  }
  lines.push('');
  lines.push(
    'ℹ️ 上下文由 Claude Code `--resume` 保存并在接近上限时自动压缩；也可发送 `/compact` 手动压缩；`/new` 可重开新会话。',
  );
  return shell('🧠 上下文状态', [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '🔄 刷新', value: { cmd: 'context' }, style: 'primary' },
      { text: '🗜 压缩', value: { cmd: 'compact' } },
      { text: '🆕 新会话', value: { cmd: 'new' } },
      { text: '📊 状态', value: { cmd: 'status' } },
    ]),
  ]);
}

function subagentModelLabel(model: string | undefined): string {
  if (!model) return '跟随默认（未单独设置）';
  return supportedModels('claude').find((m) => m.value === model)?.label ?? model;
}

function compactSubagentButtonLabel(label: string): string {
  const base = label.split('→')[0]?.trim() || label;
  const chars = Array.from(base);
  return chars.length > 16 ? `${chars.slice(0, 15).join('')}…` : base;
}

export function subagentCard(setting: SubagentSetting): object {
  const options = supportedModels('claude').filter((m) => m.value !== DEFAULT_MODEL);
  const current = setting.model;
  const lines = [
    `**当前**: ${
      current
        ? `\`${escapeCode(current)}\`（${escapeMd(subagentModelLabel(current))}）`
        : '跟随 Claude Code 默认（未单独设置）'
    }`,
    `**强制所有 subagent 使用该模型**: ${
      current ? (setting.force ? '开' : '关') : '—'
    }`,
    `**来源**: ${
      setting.source === 'env'
        ? '进程环境变量'
        : setting.source === 'settings'
          ? `\`${escapeCode(setting.settingsPath)}\``
          : '未设置'
    }`,
    '',
    '**可选模型**',
    `0. 跟随默认（移除 \`${CLAUDE_SUBAGENT_MODEL_ENV}\` / \`${CLAUDE_SUBAGENT_FORCE_ENV}\`）${
      current ? '' : '  ← 当前'
    }`,
    ...options.map(
      (m, i) =>
        `${i + 1}. ${escapeMd(m.label)} — \`${escapeCode(m.value)}\`${m.value === current ? '  ← 当前' : ''}`,
    ),
  ];
  if (setting.source === 'env') {
    lines.push(
      '',
      '⚠️ 当前值来自进程环境变量，优先于 settings.json；如需用 `/subagent` 切换，请先从启动环境移除 `CLAUDE_CODE_SUBAGENT_MODEL`。',
    );
  }
  lines.push(
    '',
    `修改会写入 Claude Code 的 \`settings.json\`（选模型时同时写入 \`${CLAUDE_SUBAGENT_FORCE_ENV}=1\`），下一条消息生效。`,
  );

  const buttons: ButtonSpec[] = [
    { text: '跟随默认', value: { cmd: 'subagent.clear' } },
    ...options.map((m): ButtonSpec => ({
      text: compactSubagentButtonLabel(m.label),
      value: { cmd: 'subagent.use', arg: m.value },
      ...(m.value === current ? { style: 'primary' as const } : {}),
    })),
  ];
  const rows: object[] = [];
  for (let i = 0; i < buttons.length; i += 4) {
    rows.push(actions(buttons.slice(i, i + 4)));
  }
  return shell('🧬 Subagent 模型', [divMd(lines.join('\n')), HR, ...rows]);
}

export interface ResumeEntry {
  sessionId: string;
  displayId?: string;
  preview: string;
  relTime: string;
  lineCount?: number;
  detail?: string;
  current?: boolean;
}

export function resumeCard(cwd: string, entries: ResumeEntry[]): object {
  const elements: object[] = [];
  elements.push(divMd(`当前 cwd：\`${escapeCode(cwd)}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('此 cwd 下没有历史会话。'));
    return shell('🔁 恢复历史会话', elements);
  }

  elements.push(HR);
  entries.forEach((e, i) => {
    const marker = e.current ? '  ← 当前' : '';
    const detail = e.detail ?? `${e.lineCount ?? 0} 条`;
    const displayId = e.displayId ?? e.sessionId;
    elements.push(
      divMd(
        `**${i + 1}.** ${escapeMd(e.preview)}${marker}\n\`${displayId.slice(0, 8)}…\` · ${e.relTime} · ${escapeMd(detail)}`,
      ),
    );
    elements.push(
      actions([
        {
          text: e.current ? '已是当前会话' : '▸ 恢复此会话',
          value: { cmd: 'resume.use', arg: e.sessionId },
          style: e.current ? 'default' : 'primary',
        },
      ]),
    );
    if (i < entries.length - 1) elements.push(HR);
  });

  return shell('🔁 恢复历史会话', elements);
}

export function helpCard(agentName = 'Agent'): object {
  const escapedAgentName = escapeMd(agentName);
  return shell('💡 使用帮助', [
    divMd(
      [
        '**命令列表**',
        '',
        '- `/new` `/reset` — 清空当前 chat 的会话',
        '- `/new chat [name]` — 新建群+新会话，自动拉你进群',
        '- `/resume [N]` — 列出并恢复历史会话（最多 N 条）',
        '- `/cd <path>` — 切换工作目录（会重置 session）',
        '- `/ws list|save <name>|use <name>|remove <name>` — 工作目录',
        '- `/account` — 查看当前应用；`/account change` 换 appId/secret 并重连',
        '- `/config` — 调整偏好、访问控制和 lark-cli 身份策略',
        '- `/status` — 当前状态',
        '- `/context` — 当前上下文用量与压缩状态',
        '- `/compact [指令]` — 手动压缩当前 Claude Code 会话上下文（可选自定义摘要指令）',
        '- `/subagent` — 查看或切换 Claude Code subagent 模型',
        '- `/stop` — 结束当前正在跑的任务（也可点卡片底部 ⏹ 终止 按钮）',
        '- `/stop comment:<scopeHash>` — 管理员停止云文档评论任务',
        '- `/timeout [N|off|default]` — 当前 session 的探活分钟数,`/config` 改全局默认',
        '- `/timeout comment:<scopeHash> N` — 管理员设置云文档评论任务探活',
        '- `/ps` — 列出本机所有 bot,标识当前正在回复的那个',
        '- `/exit <id|#>` — 关掉指定 bot(用 `/ps` 看 id/序号)',
        '- `/reconnect` — 强制重连 WebSocket(网络抖动后 bot 没反应时用)',
        `- \`/doctor [描述]\` — 把日志和描述交给 ${escapedAgentName} 自助诊断`,
        '- `/help` — 本帮助',
        '',
        `其他内容直接交给 ${escapedAgentName}。`,
      ].join('\n'),
    ),
    HR,
    actions([
      { text: '📊 状态', value: { cmd: 'status' }, style: 'primary' },
      { text: '🔁 恢复会话', value: { cmd: 'resume' } },
      { text: '📂 工作目录', value: { cmd: 'ws.list' } },
      { text: '🆕 新会话', value: { cmd: 'new' } },
    ]),
  ]);
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(s: string): string {
  return s.replace(/`/g, "'");
}
