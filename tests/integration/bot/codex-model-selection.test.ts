import type { NormalizedMessage } from '@larksuite/channel';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ModelCatalog, ModelCatalogSnapshot, ModelSelection } from '../../../src/agent/models';
import { startChannel } from '../../../src/bot/channel';
import type { Controls } from '../../../src/commands';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { SessionCatalog } from '../../../src/session/catalog';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

const createLarkChannel = vi.hoisted(() => vi.fn());
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel,
}));

const catalog: ModelCatalogSnapshot = {
  defaultModel: 'cli-model',
  defaultEffort: 'high',
  models: [
    { value: 'cli-model', label: 'CLI', efforts: ['medium', 'high'], defaultEffort: 'medium' },
    { value: 'profile-model', label: 'Bot', efforts: ['low', 'medium'], defaultEffort: 'medium' },
    { value: 'topic-model', label: 'Topic', efforts: ['low', 'high'], defaultEffort: 'low' },
    { value: 'future-model', label: 'Future', efforts: ['high', 'extended'], defaultEffort: 'high' },
  ],
};
const cli = { model: 'cli-model', reasoningEffort: 'high' };
const profile = { model: 'profile-model', reasoningEffort: 'low' };
const topic = { model: 'topic-model', reasoningEffort: 'high' };
const once = { model: 'future-model', reasoningEffort: 'extended' };

it('keeps a pending selection through rejection and other senders, then restores CLI defaults on resume', async () => {
  const h = await setup();
  await h.send('/model once future-model extended');
  h.workspaces.setCwd('oc_chat:omt_a', join(h.tmp.workspace, 'missing'));
  const sent = h.channel.sent.length;
  await h.send('rejected');
  await vi.waitFor(() => expect(h.channel.sent).toHaveLength(sent + 1), waitOptions);
  expect(h.agent.runOptions).toHaveLength(0);
  h.workspaces.removeCwd('oc_chat:omt_a');

  expect(await h.run('omt_a', 'ou_other')).toMatchObject(cli);
  expect(await h.run()).toMatchObject(once);
  // Omitting both arguments here would make exec resume retain the one-shot model.
  expect(await h.run()).toMatchObject({ ...cli, threadId: 'thread-omt_a' });
});

it('uses one-shot, topic and bot preferences in order, with an independent CLI default', async () => {
  const h = await setup(profile);
  await h.send('/model topic-model high');
  await h.send('/model once future-model extended');
  expect(await h.run('omt_b')).toMatchObject(profile);
  expect(await h.run()).toMatchObject(once);
  expect(await h.run()).toMatchObject(topic);
  await h.send('/new');
  expect(await h.run()).toMatchObject({ ...topic, threadId: undefined });
  await h.send('/model default');
  expect(await h.run()).toMatchObject(cli);
  await h.send('/model inherit');
  expect(await h.run()).toMatchObject(profile);
});

it('uses the picked model’s own effort and rejects unsupported or unauthorized changes', async () => {
  const h = await setup();
  await h.send('/model topic-model');
  expect(await h.run()).toMatchObject({ model: 'topic-model', reasoningEffort: 'low' });
  await h.send('/effort high');
  await h.send('/effort extended');
  await h.send('/model missing-model');
  await h.send('/model future-model extended', 'omt_a', 'ou_other');
  expect(h.workspaces.codexSelectionFor('oc_chat:omt_a')).toEqual(topic);
  expect(await h.run()).toMatchObject(topic);
});

it.each(['/model refresh', '/effort medium'])('preserves a queued prompt when %s arrives before flush', async (command) => {
  const h = await setup();
  h.agent.setEvents([{ type: 'done', terminationReason: 'normal' }]);
  await h.queue('keep this pending task');
  expect(h.agent.runOptions).toHaveLength(0);
  await h.send(command);
  await vi.waitFor(() => expect(h.agent.runOptions).toHaveLength(1), waitOptions);
  expect(h.agent.runOptions[0]?.prompt).toContain('keep this pending task');
  expect(h.agent.runOptions[0]?.prompt).not.toContain(command);
});

const waitOptions = { timeout: 3000, interval: 10 };

async function setup(preferences: ModelSelection = {}) {
  const tmp = await createTmpProfile();
  const cfg = createDefaultProfileConfig({
    agentKind: 'codex',
    codex: { binaryPath: join(tmp.root, 'fake-codex') },
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou_admin'], allowedChats: ['oc_chat'] },
    preferences,
  });
  cfg.workspaces.default = tmp.workspace;
  const controls: Controls = {
    profile: 'test', profileConfig: cfg, cfg, configPath: join(tmp.profile, 'config.json'),
    processId: 'proc_test', ownerRefreshState: 'unknown',
    async refreshOwner() {}, async restart() {}, async exit() {},
  };
  const channel = createFakeChannel();
  let receive!: (msg: NormalizedMessage) => Promise<void>;
  Object.assign(channel.rawClient.im.v1.message, { list: async () => ({ data: { items: [] } }) });
  createLarkChannel.mockReturnValue({
    ...channel,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    on: (handlers: { message: typeof receive }) => { receive = handlers.message; },
    connect: async () => {}, disconnect: async () => {},
    addReaction: async () => 'reaction', removeReaction: async () => {},
    getChatMode: async () => 'topic', getAppInfo: async () => ({ ownerId: 'ou_admin' }),
    listChats: async () => [],
  });
  const agent = Object.assign(new FakeAgentAdapter({ id: 'codex' }), {
    createModelCatalog: (): ModelCatalog => ({
      start() {}, stop() {}, peek: () => catalog, get: async () => catalog,
    }),
  });
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const bridge = await startChannel({
    cfg, agent, controls, workspaces,
    sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
    sessionCatalog: new SessionCatalog(join(tmp.profile, 'catalog.json')),
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(async () => {
    vi.useRealTimers();
    await bridge.disconnect();
    createLarkChannel.mockReset();
    await tmp.cleanup();
  });

  let sequence = 0;
  async function queue(content: string, threadId = 'omt_a', senderId = 'ou_admin') {
    await receive({
      messageId: `om_${++sequence}`, chatId: 'oc_chat', chatType: 'group', threadId,
      senderId, mentionedBot: true, content, rawContentType: 'text',
      mentionAll: false, mentions: [], resources: [], createTime: Date.now(),
    });
  }
  async function send(content: string, threadId?: string, senderId?: string) {
    await queue(content, threadId, senderId);
    await vi.advanceTimersByTimeAsync(650);
  }
  async function run(threadId = 'omt_a', senderId?: string) {
    const count = agent.runOptions.length;
    agent.setEvents([
      { type: 'system', threadId: `thread-${threadId}` },
      { type: 'done', terminationReason: 'normal' },
    ]);
    await send('continue', threadId, senderId);
    await vi.waitFor(() => expect(agent.runOptions).toHaveLength(count + 1), waitOptions);
    return agent.runOptions[count];
  }
  return { agent, channel, tmp, workspaces, queue, send, run };
}
