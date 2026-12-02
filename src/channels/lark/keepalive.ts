import type { LarkChannel } from '@larksuite/channel';
import { log, reportMetric } from '../../core/logger';
import type { LarkNetworkConfig } from '../../config/lark-network';
import { LarkNetwork, larkFetch } from '../../lark-auth/network';

/**
 * App-level keepalive loop. Defense-in-depth against silent SDK / network
 * issues that the SDK's internal ping watchdog might miss.
 *
 * Patterns borrowed from notebook bot's `auto_reconnect`:
 *
 *  1. 15s setInterval — independent of SDK's pingInterval (server-pushed,
 *     typically 30-60s). We catch issues earlier and from a different angle.
 *
 *  2. Late tick — a tick that comes more than LATE_TICK_MS after the last one
 *     means nothing ran in between. The tick cannot tell why: the event loop
 *     was blocked or got no CPU (see `process/event-loop-stall` in the log),
 *     or the machine was suspended (laptop lid / hibernate). Reset counters
 *     and bail out for this tick: don't trust state captured before the gap.
 *
 *  3. Timer storm guard — after such a gap, multiple intervals can fire
 *     back-to-back. If less than TIMER_STORM_GUARD_MS since last tick, skip.
 *
 *  4. HTTP probe — before force-reconnecting, hit the Feishu domain over HTTP.
 *     If even HTTP can't reach, it's a network-level outage, not a WS issue,
 *     and force-reconnect won't help. Avoid log spam.
 *
 *  5. Counter-based debounce — only force-reconnect after DEAD_THRESHOLD
 *     consecutive ticks confirm WS is not connected. Defends against
 *     transient state-read races during reconnect.
 */

const KEEPALIVE_INTERVAL_MS = 15_000;
const LATE_TICK_MS = 30_000;
const TIMER_STORM_GUARD_MS = 5_000;
const HTTP_PROBE_TIMEOUT_MS = 5_000;
const DEAD_THRESHOLD = 3;
const NETWORK_DOWN_LOG_EVERY = 20; // log roughly every 5min while network is down

export interface KeepaliveDeps {
  channel: LarkChannel;
  /** HTTP probe target, typically `https://open.feishu.cn` or lark equivalent. */
  domain: string;
  /**
   * One-shot reachability probe. A probe must use a fresh transport so a stale
   * channel/proxy connection pool cannot permanently hide network recovery.
   */
  probe?: () => Promise<boolean>;
  request?: typeof fetch;
  /**
   * Re-establish the WebSocket. It must replace the connection only: runs,
   * queues and workflows on the channel are not part of a connection recovery.
   */
  forceReconnect: () => Promise<void>;
}

export interface KeepaliveHandle {
  stop(): void;
}

export function startKeepalive(deps: KeepaliveDeps): KeepaliveHandle {
  const { channel, domain, forceReconnect } = deps;

  let lastTick = 0;
  let consecutiveDown = 0;
  let networkDownTicks = 0;
  let reconnecting = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const now = Date.now();
    const sinceLast = lastTick > 0 ? now - lastTick : 0;

    // (3) Timer storm — multiple intervals firing at once after a gap.
    if (sinceLast > 0 && sinceLast < TIMER_STORM_GUARD_MS) {
      return;
    }
    // (2) Late tick — the loop was blocked or the machine was suspended.
    if (sinceLast > LATE_TICK_MS) {
      log.info('keepalive', 'late-tick', { gapMs: sinceLast });
      consecutiveDown = 0;
      networkDownTicks = 0;
      lastTick = now;
      return;
    }
    lastTick = now;
    // A reconnect can outlast a tick, and the socket it is replacing reads as
    // down until it finishes; judge the connection again once it has.
    if (reconnecting) return;

    const status = channel.getConnectionStatus();
    if (!status) {
      // Channel not initialized yet (pre-connect). Skip.
      return;
    }
    if (status.state === 'connected') {
      if (consecutiveDown > 0) {
        log.info('keepalive', 'recovered', { afterTicks: consecutiveDown });
      }
      consecutiveDown = 0;
      networkDownTicks = 0;
      return;
    }

    // (4) Probe whether the network can even reach Feishu. If not, it's not
    //     a WS-level problem and force-reconnect won't help.
    let reachable = false;
    try {
      reachable = await (deps.probe
        ? deps.probe()
        : httpProbe(domain, deps.request ?? larkFetch));
    } catch {
      // A probe failure is an outage signal, not a keepalive failure.
    }
    // Stopped while probing: the channel is closed or being replaced, and a
    // socket opened on it now would take events from the channel that follows.
    if (stopped) return;
    // The SDK's own retry got through while probing: nothing is stuck.
    if (channel.getConnectionStatus()?.state === 'connected') return;
    if (!reachable) {
      networkDownTicks++;
      // Rate-limit log: first hit + every NETWORK_DOWN_LOG_EVERY ticks.
      if (networkDownTicks === 1 || networkDownTicks % NETWORK_DOWN_LOG_EVERY === 0) {
        log.warn('network', 'unreachable', { domain, networkDownTicks });
      }
      // Reset WS-side counter — we're blocked by network, not WS.
      consecutiveDown = 0;
      return;
    }
    if (networkDownTicks > 0) {
      log.info('network', 'reachable-again', { afterTicks: networkDownTicks });
      networkDownTicks = 0;
    }

    // Network reachable but WS not connected → WS is stuck.
    consecutiveDown++;
    log.warn('keepalive', 'ws-stuck', {
      state: status.state,
      reconnectAttempts: status.reconnectAttempts,
      consecutiveDown,
    });

    // (5) Counter-based debounce — wait for DEAD_THRESHOLD ticks before
    //     force-reconnecting.
    if (consecutiveDown >= DEAD_THRESHOLD) {
      log.warn('keepalive', 'force-reconnect', { state: status.state });
      reportMetric('ws_reconnect', 1, { kind: 'keepalive' });
      consecutiveDown = 0;
      reconnecting = true;
      try {
        await forceReconnect();
      } catch (err) {
        // A channel closed mid-reconnect abandons the attempt; that is not a failure.
        if (!stopped) log.fail('keepalive', err, { step: 'force-reconnect' });
      } finally {
        reconnecting = false;
      }
    }
  };

  // (1) 15s independent timer, untied from SDK's internal ping cadence.
  const timer = setInterval(() => {
    void tick().catch((err) => log.fail('keepalive', err, { step: 'tick' }));
  }, KEEPALIVE_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Probe through a disposable transport, then release it regardless of outcome. */
export async function probeLarkEndpoint(
  domain: string,
  config: LarkNetworkConfig = {},
): Promise<boolean> {
  const network = new LarkNetwork(config);
  try {
    return await httpProbe(domain, network.request);
  } finally {
    await network.close().catch(() => {});
  }
}

async function httpProbe(domain: string, request: typeof fetch): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HTTP_PROBE_TIMEOUT_MS);
    try {
      // HEAD on root is cheap and harmless; any HTTP response counts as "reachable".
      const res = await request(domain, { method: 'HEAD', signal: ctrl.signal });
      // Even a 4xx/5xx means the host answered → reachable.
      return res.status > 0;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
