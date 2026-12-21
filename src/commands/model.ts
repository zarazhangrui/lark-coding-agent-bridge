import { type ModelSelection, DEFAULT_MODEL } from '../agent/models';
import { setTimeout as delay } from 'node:timers/promises';
import { deviceLabel, modelFor, nextKey, profileSelection } from '../bot/codex-settings';
import { forgetManagedCard, managedScope, sendManagedCard, updateManagedCard } from '../card/managed';
import { codexSelectionLabel, modelCard, type ModelCardOpts } from '../card/model-card';
import { saveCodexDefaults } from '../config/config-ops';
import { log } from '../core/logger';
import type { CommandContext } from './index';

type Target = ModelCardOpts['target'];

export async function handleModel(args: string, ctx: CommandContext): Promise<void> {
  // Acknowledge CardKit before doing RPC or waiting for form submission to settle.
  if (ctx.fromCardAction) {
    void configure(args, ctx, false).catch(() => log.warn('command', 'model-card-failed'));
    return;
  }
  await configure(args, ctx, false);
}

export async function handleEffort(args: string, ctx: CommandContext): Promise<void> {
  await configure(args, ctx, true);
}

async function configure(args: string, ctx: CommandContext, effortOnly: boolean): Promise<void> {
  const { controls, channel, msg, scope, workspaces, fromCardAction } = ctx;
  const replyOpts = {
    replyTo: msg.messageId,
    ...(ctx.chatMode === 'topic' && msg.threadId ? { replyInThread: true } : {}),
  };
  const reply = async (markdown: string) => {
    await channel.send(msg.chatId, { markdown }, replyOpts);
  };
  if (controls.profileConfig.agentKind !== 'codex') return reply('此命令仅支持 Codex。');
  if (ctx.chatMode === 'topic' && !msg.threadId) return reply('未能识别话题，请在原话题中重新发送 /model。');

  const words = args ? args.split(/\s+/) : [];
  const action = fromCardAction ? words.shift() : undefined;
  let target: Target = 'scope';
  let modelId: string | undefined;
  let level: string | undefined;
  let refresh = false;
  const cardScope = fromCardAction && managedScope(msg.messageId);
  const expired = () => reply('设置卡已失效，请重新打开 /model 或 /config。');
  if (action) {
    const value = words.shift();
    if (value !== 'once' && value !== 'scope' && value !== 'profile') return expired();
    target = value;
    if (cardScope !== scope && !(action === 'open' && target === 'profile' && !cardScope)) return expired();
    if (action === 'pick') {
      const field = ctx.formValue?.model;
      if (typeof field !== 'string' || !field) return expired();
      modelId = field;
    } else if (action === 'save') {
      modelId = words.shift();
      const field = ctx.formValue?.reasoning_effort;
      if (!modelId || typeof field !== 'string' || !field) return expired();
      level = field;
    } else if (action === 'refresh') refresh = true;
    else if (action !== 'open') return expired();
    if (words.length) return expired();
  } else if (effortOnly) {
    if (words.length > 1) return reply('用法：/effort [档位或 default]');
    level = words.shift();
  } else {
    if (words[0] === 'once') {
      target = 'once';
      words.shift();
    }
    if (words.length > 2) return reply('用法：/model [once] [模型] [推理强度]');
    modelId = words.shift();
    level = words.shift();
    if (modelId === 'refresh' && !level) {
      refresh = true;
      modelId = undefined;
    }
  }

  const key = nextKey(scope, msg.senderId);
  const local = workspaces.codexSelectionFor(scope);
  const once = target === 'once' ? controls.nextCodexModels?.get(key) : undefined;
  const current = once ?? (target !== 'profile' && local ? local : profileSelection(controls));
  const scopeLabel = ctx.chatMode === 'topic' ? '当前话题' : ctx.chatMode === 'group' ? '当前群聊' : '当前会话';
  const device = deviceLabel(controls);
  const show = async (card: object, done = false) => {
    if (cardScope === scope) {
      // Feishu may otherwise overwrite the updated card with its form receipt.
      if (ctx.formValue) await delay(1000);
      try {
        await updateManagedCard(channel, msg.messageId, card);
        if (done) forgetManagedCard(msg.messageId);
        return;
      } catch {
        forgetManagedCard(msg.messageId);
      }
    }
    if (done) await channel.send(msg.chatId, { card }, replyOpts);
    else await sendManagedCard(channel, msg.chatId, card, { ...replyOpts, scope });
  };

  const inherit = modelId === 'inherit';
  if (inherit && (target === 'profile' || level)) return reply('使用 /model inherit 恢复机器人设置。');
  const cwd = target === 'profile' ? undefined : workspaces.cwdFor(scope);
  const catalog = await controls.codexCatalog?.get(refresh, cwd) ?? { models: [], stale: true };
  if (effortOnly) modelId = current.model ?? DEFAULT_MODEL;
  const model = modelId === DEFAULT_MODEL ? undefined : modelId;
  const option = modelFor(catalog, model);
  if (!inherit && model && !option) return reply('该模型当前不可用，请用 /model refresh 刷新列表。');
  const reasoningEffort = level === 'default' ? undefined : level;
  if (reasoningEffort && !option?.efforts.includes(reasoningEffort)) {
    return reply('该模型不支持此推理强度，请用 /model 查看可选档位。');
  }

  if (!inherit && (!modelId || (!level && (action === 'pick' || effortOnly)))) {
    const selection = !modelId || current.model === model ? current : { model };
    return show(modelCard({
      catalog, target, selection, device, scopeLabel,
      step: modelId ? 'effort' : 'model',
      inherited: target === 'scope' && !local,
    }));
  }

  const choice: ModelSelection = { model, reasoningEffort };
  if (target === 'profile') {
    try {
      await saveCodexDefaults(controls, choice);
    } catch {
      return reply('机器人默认设置保存失败，请重新打开 /config。');
    }
  } else if (target === 'once') {
    if (inherit) controls.nextCodexModels?.delete(key);
    else (controls.nextCodexModels ??= new Map()).set(key, choice);
  } else {
    workspaces.setCodexSelection(scope, inherit ? undefined : choice);
    await workspaces.flush();
  }
  const title = target === 'once' ? '仅下一次任务' : target === 'profile' ? '机器人默认' : scopeLabel;
  const summary = inherit
    ? target === 'once' ? '已取消单次设置' : '已恢复跟随机器人设置'
    : codexSelectionLabel(choice);
  const markdown = `**${device} · ${title}**\n${summary}`;
  if (!fromCardAction) return reply(markdown);
  await show({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: markdown }] } }, true);
}
