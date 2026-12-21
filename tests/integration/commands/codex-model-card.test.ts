import type { CardActionEvent, LarkChannel } from '@larksuite/channel';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ModelCatalogSnapshot } from '../../../src/agent/models';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ChatModeCache } from '../../../src/bot/chat-mode-cache';
import { PendingQueue } from '../../../src/bot/pending-queue';
import { handleCardAction } from '../../../src/card/dispatcher';
import { forgetManagedCard, isManaged, managedScope } from '../../../src/card/managed';
import { tryHandleCommand, type Controls } from '../../../src/commands';
import { createDefaultProfileConfig, type RootConfig } from '../../../src/config/profile-schema';
import { loadRootConfig, runtimeProfileConfig, saveRootConfig } from '../../../src/config/profile-store';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

// Skip CardKit's form receipt delay. Persistence, dispatch and card updates are real.
vi.mock('node:timers/promises', async (original) => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: async () => {},
}));

const chatId = 'oc_group';
const threadId = 'omt_a';
const scope = `${chatId}:${threadId}`;
const selected = { model: 'new-model', reasoningEffort: 'extended' };
const first = 'om_fake_1';
const second = 'om_fake_2';

it('updates the same topic card in two steps, persists only on save and rejects replay', async () => {
  const h = await setup();
  expect(managedScope(first)).toBe(scope);
  expect(h.channel.sent[0]?.options).toMatchObject({ replyInThread: true });
  const effort = await h.pick();
  expect(h.workspaces.codexSelectionFor(scope)).toBeUndefined();
  const picker = effort.body.elements?.flatMap((e) => e.elements ?? [])
    .find((e) => e.name === 'reasoning_effort');
  expect(picker?.options?.map((option) => option.value)).toEqual(['default', 'high', 'extended']);
  await h.click(effort, 'model.save', { reasoning_effort: 'extended' });
  await h.update(2);
  expect(h.channel.sent).toHaveLength(1);
  expect(isManaged(first)).toBe(false);
  const reloaded = new WorkspaceStore(h.workspacePath);
  await reloaded.load();
  expect(reloaded.codexSelectionFor(scope)).toEqual(selected);
  expect(reloaded.codexSelectionFor(chatId)).toBeUndefined();
  expect(h.controls.profileConfig.preferences.model).toBeUndefined();

  await h.click(effort, 'model.save', { reasoning_effort: 'high' });
  expect(h.lastReply()).toContain('失效');
  expect(h.workspaces.codexSelectionFor(scope)).toEqual(selected);
});

it.each([
  ['omt_b', '失效'],
  ['', '未能识别话题'],
])('rejects a save when the carrier thread resolves to "%s"', async (carrier, message) => {
  const h = await setup();
  const effort = await h.pick();
  h.channel.rawThreadIds.set(first, carrier);
  await h.click(effort, 'model.save', { reasoning_effort: 'extended' });
  expect(h.lastReply()).toContain(message);
  for (const id of [scope, chatId, `${chatId}:omt_b`]) {
    expect(h.workspaces.codexSelectionFor(id)).toBeUndefined();
  }
});

it('rechecks admin access on save even in an allowed group', async () => {
  const h = await setup();
  const effort = await h.pick();
  h.controls.profileConfig.access.admins = [];
  h.get.mockClear();
  await h.click(effort, 'model.save', { reasoning_effort: 'extended' });
  expect(h.get).not.toHaveBeenCalled();
  expect(h.workspaces.codexSelectionFor(scope)).toBeUndefined();
  expect(isManaged(first)).toBe(true);
});

it.each([
  ['model', '当前不可用'],
  ['effort', '不支持此推理强度'],
])('rejects a previously offered %s removed on refresh', async (removed, reason) => {
  const h = await setup();
  const effort = await h.pick();
  h.get.mockImplementation(async (force) => {
    if (force) {
      if (removed === 'model') h.catalog.models.pop();
      else h.catalog.models[1]!.efforts = ['high'];
    }
    return h.catalog;
  });
  await h.click(effort, 'model.refresh');
  await h.update(2);
  expect(h.get.mock.calls.at(-1)?.[0]).toBe(true);
  await h.click(effort, 'model.save', { reasoning_effort: 'extended' });
  expect(h.lastReply()).toContain(reason);
  expect(h.workspaces.codexSelectionFor(scope)).toBeUndefined();
});

it('opens a separate picker from /config and saves the profile without editing the topic', async () => {
  const h = await setup('/config');
  await h.click(h.sentCard(0), 'model.open');
  await vi.waitFor(() => expect(managedScope(second)).toBe(scope));
  expect(h.channel.sent[1]?.options).toMatchObject({ replyTo: first, replyInThread: true });
  const effort = await h.pick(second);
  await h.click(effort, 'model.save', { reasoning_effort: 'extended' }, second);
  await h.update(2);
  expect(isManaged(first)).toBe(true);
  expect(isManaged(second)).toBe(false);
  const root = await loadRootConfig(h.controls.configPath);
  expect(root?.profiles.test?.preferences).toMatchObject({ ...selected, messageReply: 'card' });
  expect(h.controls.cfg.preferences).toMatchObject(selected);
  expect(h.workspaces.codexSelectionFor(scope)).toBeUndefined();
});

// Click the rendered button, including its actual target and model arguments.
type Element = {
  name?: string;
  options?: { value: string }[];
  elements?: Element[];
  columns?: Element[];
  behaviors?: { value: { cmd: string; arg: string } }[];
};
type Card = { body: Element };
function button(element: Element, cmd: string): { cmd: string; arg: string } | undefined {
  const own = element.behaviors?.find((b) => b.value.cmd === cmd);
  if (own) return own.value;
  for (const child of element.elements ?? element.columns ?? []) {
    const found = button(child, cmd);
    if (found) return found;
  }
}

async function setup(command = '/model') {
  const tmp = await createTmpProfile();
  const cfg = createDefaultProfileConfig({
    agentKind: 'codex', codex: { binaryPath: 'codex' },
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    preferences: { messageReply: 'card' },
    access: { admins: ['ou_admin'], allowedChats: [chatId] },
  });
  cfg.workspaces.default = tmp.workspace;
  const root: RootConfig = {
    schemaVersion: 2, activeProfile: 'test', profiles: { test: cfg }, preferences: {},
  };
  const configPath = join(tmp.root, 'config.json');
  await saveRootConfig(root, configPath);
  const catalog: ModelCatalogSnapshot = {
    defaultModel: 'base-model',
    models: [
      { value: 'base-model', label: 'Base', efforts: ['low'] },
      { value: 'new-model', label: 'New', efforts: ['high', 'extended'] },
    ],
  };
  const get = vi.fn(async (_force?: boolean) => catalog);
  const controls: Controls = {
    profile: 'test', profileConfig: cfg, cfg: runtimeProfileConfig(root, 'test'), configPath,
    processId: 'proc_test', ownerRefreshState: 'unknown',
    async refreshOwner() {}, async restart() {}, async exit() {},
    codexCatalog: { get, peek: () => catalog },
  };
  const channel = Object.assign(createFakeChannel(), {
    getChatMode: async () => 'topic', listChats: async () => [],
  });
  const updates = vi.spyOn(channel, 'updateCardById');
  const workspacePath = join(tmp.profile, 'workspaces.json');
  const workspaces = new WorkspaceStore(workspacePath);
  const deps = {
    channel: channel as unknown as LarkChannel, controls, workspaces,
    sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
    activeRuns: new ActiveRuns(), agent: new FakeAgentAdapter({ id: 'codex' }),
    pending: new PendingQueue(60_000, () => {}), chatModeCache: new ChatModeCache(),
  };
  onTestFinished(async () => {
    deps.pending.cancelAll();
    for (const id of [first, second]) forgetManagedCard(id);
    await workspaces.flush();
    await tmp.cleanup();
  });
  await tryHandleCommand({
    ...deps, scope, chatMode: 'topic',
    msg: {
      chatId, threadId, chatType: 'group', messageId: 'om_command', content: command,
      senderId: 'ou_admin', mentionedBot: true, rawContentType: 'text', mentionAll: false,
      mentions: [], resources: [], createTime: Date.now(),
    },
  });
  for (const id of [first, second]) channel.rawThreadIds.set(id, threadId);

  function sentCard(index: number) {
    return (channel.sent[index]?.content as { card: Card }).card;
  }
  async function click(card: Card, cmd: string, fields?: Record<string, string>, messageId = first) {
    const value = button(card.body, cmd);
    expect(value, cmd).toBeDefined();
    const evt = {
      chatId, messageId, operator: { openId: 'ou_admin' }, action: { value },
      raw: fields && { action: { form_value: fields } },
    } as unknown as CardActionEvent;
    await handleCardAction({ ...deps, evt });
  }
  async function update(sequence: number) {
    await vi.waitFor(() => expect(updates).toHaveBeenCalledTimes(sequence), { interval: 5, timeout: 3000 });
    return updates.mock.calls[sequence - 1]![1] as Card;
  }
  async function pick(messageId = first) {
    await click(sentCard(channel.sent.length - 1), 'model.pick', { model: selected.model }, messageId);
    return update(1);
  }
  const lastReply = () => (channel.sent.at(-1)?.content as { markdown?: string }).markdown;
  return { channel, catalog, controls, get, workspaces, workspacePath, sentCard, pick, click, update, lastReply };
}
