import type { LarkChannel } from '@larksuite/channel';
import { dirname, join } from 'node:path';
import { CallbackAuth } from '../../card/callback-auth';
import { CallbackNonceStore } from '../../card/callback-store';
import type { ChannelControls, Controls } from '../../commands';
import type { AppPaths } from '../../config/app-paths';
import type { AgentKind } from '../../config/profile-schema';
import type { AppConfig } from '../../config/schema';
import { getMaxConcurrentRuns, getMessageDebounceMs } from '../../config/schema';
import { log, withTrace } from '../../core/logger';
import { reply } from '../../commands/presentation';
import { LarkProfileAuth } from '../../lark-auth/profile-auth';
import { UserTokenProvider } from '../../lark-auth/user-token';
import { keystoreUserTokenStore } from '../../lark-auth/user-token-store';
import { MediaCache } from '../../media/cache';
import { createOwnerRefreshController } from '../../policy/owner';
import { ActiveRuns } from '../../runtime/active-runs';
import type { RuntimeActivity } from '../../runtime/activity';
import type { ExecutionController } from '../../runtime/execution-controller';
import { ProcessPool } from '../../runtime/process-pool';
import { RunExecutor, type RunExecution } from '../../runtime/run-executor';
import { BtwStore } from '../../session/btw-store';
import type { SessionCatalog } from '../../session/catalog';
import type { SessionStore } from '../../session/store';
import type { WorkspaceStore } from '../../workspace/store';
import { BtwManager } from './btw';
import { handleCardAction } from './card-actions';
import { ChatModeCache } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { connectionLogHandlers } from './connection-log';
import { CotClient, type CotPublisher } from './cot';
import { FollowupRouter } from '../../runtime/followup';
import { intakeMessage } from './intake';
import { probeLarkEndpoint, startKeepalive } from './keepalive';
import { startKnownChatsRefresh } from './lark-info';
import { PendingQueue, type PendingMessage } from './pending-queue';
import { UserQuestions } from './question-cards';
import { runAgentBatch, type LarkRunServices } from './run';
import { ScopeRunMemory } from '../../runtime/scope-run-memory';
import { createProfileChannel, reconnectSocket } from './sdk';
import { LarkTurnRunner, type TurnDispatchOptions } from './turn-runner';
import { ConversationTurns } from '../../runtime/turns';
import { LarkUserReads } from './user-read';
import { createLarkWorkflowHost, type LarkWorkflowHost } from './workflow-host';

export interface BridgeChannel {
  channel: LarkChannel;
  disconnect(): Promise<void>;
  /** Optional so test doubles and older channel shims need not report it. */
  activity?(): RuntimeActivity;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  execution: ExecutionController;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
  appPaths?: Pick<AppPaths, 'secretsFile' | 'keystoreSaltFile' | 'mediaDir'>;
  larkAuth?: LarkProfileAuth;
  /** Connect-before-disconnect restarts suppress restore until the old channel stops. */
  restorePending?: boolean;
}

export async function startLarkChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, execution, sessions, sessionCatalog, workspaces, controls } = deps;
  const stateDir = deps.appPaths?.mediaDir ? dirname(deps.appPaths.mediaDir) : undefined;
  const statePath = (name: string) => stateDir ? join(stateDir, name) : undefined;
  const resolveAgent = (scope: string, agentKind?: AgentKind) => execution.get(scope, agentKind);
  const resolveAgentKind = (scope: string) => execution.kindFor(scope);
  const activeRuns = new ActiveRuns();
  const followups = new FollowupRouter();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));
  const executor = new RunExecutor({
    resolveAgent,
    resolveModelProvider: (agentKind, model) => execution.resolveModelProvider(agentKind, model),
    pool,
    activeRuns,
  });

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const larkAuth = deps.larkAuth ?? new LarkProfileAuth(cfg, deps.appPaths);
  controls.larkAuth = larkAuth;
  const { appSecret } = await larkAuth.credentials();
  // Read-path fallback on the operator's user identity (see
  // `lark-channel-bridge auth user-login`). The provider checks the keystore
  // lazily, so a grant stored later takes effect without restarting the
  // channel. Writes always stay on the app identity.
  const userReads = await createUserReads(cfg, appSecret, deps.appPaths);
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache(userReads);
  const callbackNonceStore = stateDir ? new CallbackNonceStore(statePath('callback-nonces.json')!) : undefined;
  await callbackNonceStore?.load();
  const callbackAuth = callbackNonceStore
    ? new CallbackAuth({
        keys: await larkAuth.callbackKeys(),
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const tenantTokens = await larkAuth.tenantTokens();
  const cotClient = new CotClient({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    appSecret,
    tenantTokens,
    request: larkAuth.request,
  });
  const preparedCots = new Map<string, CotPublisher>();
  const channel = createProfileChannel(cfg, larkAuth, appSecret);
  const media = new MediaCache(channel, deps.appPaths?.mediaDir, userReads);
  const conversation = { channel, controls, executor, activeRuns, sessions, sessionCatalog, workspaces, userReads };

  const btwStore = new BtwStore(statePath('btw.json'));
  await btwStore.load();
  const btw = new BtwManager(btwStore, channel);

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once the configured quiet window has passed *after the run*).
  const pending = new PendingQueue(
    () => getMessageDebounceMs(controls.cfg),
    (scope, batch) => {
      const firstMsg = batch[0];
      if (!firstMsg) return;
      const preparedCot = preparedCots.get(scope);
      preparedCots.delete(scope);
      const turn = turns.claim(scope);
      void turn.run(signal => runner.runConversationTurn(scope, batch, signal, { preparedCot }))
        .catch(err => log.fail('flush', err));
    },
    statePath('pending-queue.json'),
  );
  const turns = new ConversationTurns(pending, activeRuns);
  if (deps.restorePending === false) {
    pending.suspend();
    pending.holdPersistence();
  }
  await pending.load();

  const userQuestions = new UserQuestions({ channel, auth: callbackAuth, activeRuns, followups,
    pending, catalog: sessionCatalog });

  const runServices: LarkRunServices = { ...conversation, media, cotClient, callbackAuth, userQuestions,
    memory: new ScopeRunMemory() };
  const dispatch = async (scope: string, batch: PendingMessage[], options: TurnDispatchOptions): Promise<RunExecution | undefined> => {
    const first = batch[0];
    if (!first) return undefined;
    const mode = first.threadId ? 'topic' : await chatModeCache.resolve(channel, first.chatId);
    const agentKind = resolveAgentKind(scope);
    const agent = resolveAgent(scope, agentKind);
    return runAgentBatch(runServices, {
      workflows: workflows.current, workflowOrigins: workflows.origins,
      scope, batch, mode, agentKind, agent, ...options });
  };
  const workflows: LarkWorkflowHost = createLarkWorkflowHost({ channel, executor, controls, sessions, sessionCatalog, workspaces,
    stateDir, turns, pending, resolveAgentKind, dispatch,
    steer: (scope, messageId, text) => followups.deliver({ scope, messageId, activeRuns, internal: true, prepare: async () => text }) });
  const runner = new LarkTurnRunner({ channel, turns, stateDir,
    resolveAgentKind, dispatch });

  const channelControls: ChannelControls = {
    workflow: () => workflows.control(),
    btw,
    scopeAgents: {
      defaultKind: () => execution.defaultAgentKind,
      adapter: (scope, kind) => execution.get(scope, kind),
      select: (scope, kind) => execution.setScopeKind(scope, kind),
    },
    cancelPendingInput: (scope) => {
      turns.cancel(scope);
      const preparedCot = preparedCots.get(scope);
      preparedCots.delete(scope);
      void preparedCot?.finish('cancelled');
      return pending.cancel(scope).length;
    },
    flushPendingInput: () => pending.flushPersistence(),
    pausePendingInput: () => pending.suspend(),
    resumePendingInput: () => pending.resume(),
    detachPendingInput: () => pending.detach(),
    reloadPendingInput: async () => { await pending.reload(); await workflows.start(); await runner.resumeInterrupted(); },
    onConfigApplied: () => pool.refresh(),
  };
  controls.channel = channelControls;

  const connectionLog = connectionLogHandlers();
  channel.on({
    message: async (msg) => {
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          followups,
          recordFollowup: (scope, message) => runner.recordFollowup(scope, message),
          userQuestions,
          ...conversation,
          media,
          resolveAgent,
          resolveAgentKind,
          pending,
          msg,
          chatModeCache,
          pool,
          cotClient,
          preparedCots,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: async (evt) => {
      return withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        return handleCardAction({
          ...conversation,
          evt,
          resolveAgent,
          resolveAgentKind,
          processPool: pool,
          runExecutor: executor,
          pending,
          chatModeCache,
          callbackAuth,
          userQuestions,
          callbackPolicyFingerprintForScope: (scope) => runServices.memory.policyFingerprint(scope),
        });
      }).catch((err) => log.fail('cardAction', err));
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({
          ...conversation,
          evt,
          resolveAgent,
          resolveAgentKind,
        }).catch((err) => log.fail('comment', err));
      }).catch((err) => log.fail('comment', err));
    },
    ...connectionLog,
  });

  await channel.connect();
  const ownerRefresh = createOwnerRefreshController({
    controls,
    source: channel,
    appId: cfg.accounts.app.id,
  });
  await ownerRefresh.start();
  const knownChatsRefresh = startKnownChatsRefresh(
    channel,
    chats => { controls.knownChats = chats; },
    userReads,
  );

  const identity = channel.botIdentity;
  controls.botIdentity = identity;
  // Late-bind the bot's own IM identity into the agent adapter so the system
  // prompt can state "this open_id is you" with the real value. Covers both
  // initial start and credential-swap reconnects (both go through here).
  if (identity?.openId) {
    execution.setBotIdentity({
      openId: identity.openId,
      ...(identity.name ? { name: identity.name } : {}),
    });
  }
  if (deps.restorePending !== false) { await workflows.start(); await runner.resumeInterrupted(); pending.resume(); }
  const defaultAgent = execution.defaultAgent();
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${defaultAgent.displayName} (${defaultAgent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('正在监听消息。按 Ctrl+C 退出。\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    // Never probe through the same long-lived dispatcher as the channel: a
    // timed-out proxy/socket can otherwise make recovery invisible forever.
    probe: () => probeLarkEndpoint(probeDomain, cfg.channels?.lark?.network),
    // Recovery replaces the socket under everything that runs on this channel.
    // Rebuilding the channel (`controls.restart`) would stop every run and
    // workflow for what is only a dropped connection.
    forceReconnect: async () => {
      await reconnectSocket(channel);
      connectionLog.reconnected();
    },
  });

  return {
    channel,
    activity: () => {
      const workflow = workflows.activity();
      return {
        runs: activeRuns.snapshot().length,
        turns: turns.activeCount(),
        queuedMessages: pending.queuedMessageCount(),
        sideQuestions: btw.activeCount(),
        workflowScripts: workflow.scripts,
        workflowTasks: workflow.tasks,
        newRunsPaused: activeRuns.newRunsPaused(),
      };
    },
    disconnect: async () => {
      activeRuns.pauseNewRuns('bridge-disconnect');
      if (controls.channel === channelControls) controls.channel = closingChannelControls(channelControls);
      const workflowsClosed = workflows.close();
      turns.close();
      const btwClosed = btw.close();
      ownerRefresh.stop();
      knownChatsRefresh.stop();
      keepalive.stop();
      for (const preparedCot of preparedCots.values()) {
        void preparedCot.finish('cancelled');
      }
      preparedCots.clear();
      userQuestions.close();
      const turnsSettled = settleWithin(turns.settled(), TURN_SETTLE_TIMEOUT_MS).then(() => runner.closeJournal());
      const flushes: Array<[string, Promise<unknown> | undefined]> = [
        ['pending', pending.flushPersistence()],
        ['sessions', sessions.flush()],
        ['session-catalog', sessionCatalog?.flush()],
        ['callback-nonces', callbackNonceStore?.flush()],
        ['workspaces', workspaces.flush()],
        ['btw', btwClosed],
        ['workflow-progress-cards', workflowsClosed.progress],
        ['workflows', workflowsClosed.runtime],
        ['turns', turnsSettled],
      ];
      const [disconnectResult, stopAllResult, ...flushResults] = await Promise.allSettled([
        channel.disconnect(),
        activeRuns.stopAll('shutdown'),
        ...flushes.map(([, work]) => work),
      ]);
      if (stopAllResult.status === 'rejected') {
        log.fail('disconnect', stopAllResult.reason, { step: 'stopAll' });
      }
      for (const [idx, result] of flushResults.entries()) {
        if (result.status === 'rejected') {
          log.fail('disconnect', result.reason, { step: `flush-${flushes[idx]![0]}` });
        }
      }
      if (!deps.larkAuth) await larkAuth.close();
      if (disconnectResult.status === 'rejected') {
        throw disconnectResult.reason;
      }
    },
  };
}

/** Shutdown waits this long for stopped turns to record whether they must be replayed. */
const TURN_SETTLE_TIMEOUT_MS = 10_000;

function settleWithin(work: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * What a disconnecting channel still offers: queued input keeps working
 * until it is gone, while workflows and side questions are no longer
 * available.
 */
function closingChannelControls(live: ChannelControls): ChannelControls {
  return {
    ...live,
    workflow: () => undefined,
    btw: {
      enqueue: (_question, ctx) => reply(ctx, '当前入口暂不支持 /btw。'),
      excludes: () => false,
      reset: () => {},
      cancel: () => {},
    },
    onConfigApplied: () => {},
  };
}

async function createUserReads(
  cfg: AppConfig,
  appSecret: string,
  appPaths: Pick<AppPaths, 'secretsFile' | 'keystoreSaltFile'> | undefined,
): Promise<LarkUserReads> {
  const { app } = cfg.accounts;
  const store = keystoreUserTokenStore(app.id, appPaths);
  // Only a local keystore read here, for the startup log line. Refreshing at
  // startup would put a network round-trip (and its timeout) on the connection
  // path; the first read that needs the token refreshes it, and failures
  // degrade to the app identity. Returning the reader even without a grant is
  // what makes a later `auth user-login` take effect without a restart.
  const stored = await store.load().catch(() => undefined);
  log.info('lark-auth', 'user-reads', { enabled: Boolean(stored), hot: true, appId: app.id });
  const tokens = new UserTokenProvider({
    tenant: app.tenant,
    appId: app.id,
    appSecret,
    store,
  });
  return new LarkUserReads({ tenant: app.tenant, tokens });
}
