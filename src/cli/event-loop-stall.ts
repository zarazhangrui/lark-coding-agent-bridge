import { log } from '../core/logger';

const CHECK_MS = 500;
const STALL_MS = 1_000;

/**
 * Logs one line whenever the event loop ran nothing for `stallMs` or longer: synchronous work held it, or the
 * process got no CPU. Everything else waits behind such a stall (answers to local calls, heartbeats, lock renewals),
 * and what then goes wrong shows up elsewhere and later; the line says when it was and how long.
 *
 * A timer due every `checkMs` measures how late it ran, so `stalledMs` is the least the stall can have been and up to
 * `checkMs` short of it. The monotonic clock is used: setting the wall clock is not a stall, and a suspended machine
 * shows as one only where that clock runs on while it is suspended.
 */
export function watchEventLoopStalls(stallMs = STALL_MS, checkMs = CHECK_MS): () => void {
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - checkMs;
    last = now;
    if (late >= stallMs) log.warn('process', 'event-loop-stall', { stalledMs: Math.round(late) });
  }, checkMs);
  timer.unref();
  return () => clearInterval(timer);
}
