import { homedir } from 'node:os';
import { sep } from 'node:path';
import type { CodexStatus } from '../session/codex-status';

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
  codex?: {
    device: string;
    model?: string;
    reasoningEffort?: string;
    scopeLabel: string;
    last?: CodexStatus;
    stale?: boolean;
  };
  /** Session scope (= chatId or chatId:threadId in topic groups). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? ' ⚠️ 旧 cwd，下一条会新建' : ''}`
    : (info.emptySessionText ?? '(无)');
  if (info.codex) return codexStatusCard(info, info.codex, sessionLine);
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

function codexStatusCard(
  info: StatusInfo,
  selection: NonNullable<StatusInfo['codex']>,
  sessionLine: string,
): object {
  const { model, reasoningEffort, last } = selection;
  const scope = { p2p: '当前私聊', group: '当前群聊', topic: '当前话题' }[info.chatMode];
  const lines = [
    `**${scope}**　${info.activeRun ? '执行中' : '空闲'}`,
    `**模型**　${escapeMd(model || 'Codex 默认')}　·　${escapeMd(selection.scopeLabel)}`,
    `**推理强度**　${escapeMd(reasoningEffort || 'Codex 默认')}`,
  ];
  if (selection.stale) lines.push('模型列表暂未刷新，可在「模型设置」中重试。');
  if ((last?.model && last.model !== model) ||
      (last?.reasoningEffort && last.reasoningEffort !== reasoningEffort)) {
    const actual = [last.model, last.reasoningEffort].filter(Boolean).join(' · ');
    lines.push(`**最近执行**　${escapeMd(actual)}`);
  }
  if (last?.contextTokens !== undefined) {
    const count = last.contextTokens.toLocaleString('en-US');
    const limit = last.contextWindow;
    const usage = limit
      ? `${count} / ${limit.toLocaleString('en-US')}（${Math.round(100 * last.contextTokens / limit)}%）`
      : `${count} tokens`;
    lines.push(`**最近上下文**　${usage}`);
  }
  const cwd = info.cwd?.startsWith(homedir() + sep) ? '~' + info.cwd.slice(homedir().length) : info.cwd;
  const [mode, max] = info.runtimeAccess.value.split('/');
  const access: Record<string, string> = {
    'read-only': '只读',
    'workspace-write': '工作区可写',
    'danger-full-access': '完全访问',
  };
  if (cwd) lines.push(`**工作目录**　\`${escapeCode(cwd)}\``);
  const policy = max && max !== mode ? `（上限为${access[max] ?? escapeMd(max)}）` : '';
  if (mode) lines.push(`**执行权限**　${access[mode] ?? escapeMd(mode)}${policy}`);
  if (info.larkCliStatus) {
    const identities = { app: '应用', 'user-ready': '用户', 'user-missing': '用户未授权', 'check-failed': '检查失败' };
    lines.push(`**飞书工具身份**　${identities[info.larkCliStatus]}`);
  }
  if (info.queue) lines.push(`**设备任务**　执行中 ${info.queue.active}/${info.queue.cap}，排队 ${info.queue.waiting}`);
  if (info.activeCommentScopes?.length) {
    lines.push(`**文档评论任务**　${info.activeCommentScopes.map(id => `\`${escapeCode(id)}\``).join('，')}`);
  }
  lines.push(`**session**　${sessionLine}`);
  if (info.ownerState.startsWith('failed')) lines.push('未能确认应用所有者。');

  return shell(`${selection.device} · Codex`, [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '模型设置', value: { cmd: 'model' }, style: 'primary' },
      { text: '新会话', value: { cmd: 'new' } },
      { text: '恢复会话', value: { cmd: 'resume' } },
      { text: '工作目录', value: { cmd: 'ws.list' } },
      { text: '帮助', value: { cmd: 'help' } },
    ]),
  ]);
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

export function helpCard(agentName = 'Agent', isCodex = /codex/i.test(agentName)): object {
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
        ...(isCodex ? [
          '- `/config` — 设置机器人默认模型、推理强度、访问控制和 lark-cli 身份策略',
          '- `/model` — 为当前会话或下一次任务选择模型和推理强度',
          '- `/effort` — 调整当前模型的推理强度',
        ] : ['- `/config` — 调整偏好、访问控制和 lark-cli 身份策略']),
        '- `/status` — 当前状态',
        '- `/stop` — 结束当前正在跑的任务（也可点卡片底部 ⏹ 终止 按钮）',
        '- `/stop comment:<scopeHash>` — 管理员停止云文档评论任务',
        '- `/timeout [N|off|default]` — 当前 session 的探活分钟数,`/config` 改全局默认',
        '- `/timeout comment:<scopeHash> N` — 管理员设置云文档评论任务探活',
        '- `/ps` — 列出执行设备上的机器人，标记当前回复者',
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
      ...(isCodex ? [{ text: '模型设置', value: { cmd: 'model' } }] : []),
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
