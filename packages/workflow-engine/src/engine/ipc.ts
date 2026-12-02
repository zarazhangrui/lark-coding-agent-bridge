import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { WorkflowCaller } from './types';

const MAX_BODY = 512_000;
/**
 * Operations that answer only after the engine has finished work of its own; the others answer at once.
 * submit_work waits for the rebase and the precheck in its caller's worktree as long as the caller asked, an hour at
 * most, and then says that they are still running. configure_landing waits for the train in progress and for the new checks it tries on the branch, which may each
 * run for hours on a loaded host; six hours keeps that wait inside the worker's own tool deadline, which the scheduler
 * bounds at seven.
 */
const LONG_CALLS: Record<string, number> = { submit_work: 6 * 3_600_000, configure_landing: 6 * 3_600_000,
  // Checking out a worktree for each member it adds, or removing those of the members it cleans up, takes longer than
  // the others are given even for one member of a large repository. The caller that gave up was told nothing of an
  // addition that then went through, and its repeated call was refused while the first was still at work.
  staff_swarm: 3_600_000 };
const CALL_TIMEOUT_MS = 15_000;
/**
 * How long a call that is safe to repeat goes on being asked of a controller that is running and does not answer:
 * its process was busy for half a minute at a time in production, and an agent's shell call that names no limit of
 * its own is given at least three minutes.
 */
const UNANSWERED_WAIT_MS = 60_000;
/** Operations that only read, so that asking again changes nothing. */
const READ_CALLS = new Set(['status', 'read_context', 'read_artifact', 'read_checkpoint', 'read_board', 'search_board', 'worker_messages', 'work_status', 'search_work']);
/**
 * Operations whose operationId does not make a repeat return the first answer. tell_worker (from the main agent),
 * reply_main, withdraw_work and expedite_work do not go by one and act again. A claim_work that is repeated while the
 * first call still moves the worktree answers without saying where the worktree is. The record of a run_script
 * answers only while the workflow it started is the bound one: repeated after that workflow ended, it starts another.
 */
const UNREPEATABLE_CALLS = new Set(['tell_worker', 'reply_main', 'withdraw_work', 'expedite_work', 'claim_work', 'run_script']);
/** While a long call is pending the response sends whitespace this often, which keeps the client's idle timers from firing. */
const KEEPALIVE_MS = 20_000;
/** How long a caller waits for a controller that is restarting before its call fails. */
const RESTART_WAIT_MS = 10 * 60_000;

/** The controller cannot answer now and its successor can: the caller repeats the call. */
class Restarting extends Error {
  constructor() { super('Workflow controller is restarting; repeat the same call'); }
}

function workflowTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Tokens are per run, carried in environment only, and never accepted from request parameters.
 * Only their hashes are kept, so a worker that outlives this process can be rebound by hash.
 */
export class WorkflowIpc {
  private readonly bindings = new Map<string, { caller: WorkflowCaller; expiresAt: number }>();
  private readonly server: Server;
  private endpoint = '';
  private closing = false;
  private interrupt!: () => void;
  /** Rejects when the service starts to close, for calls that would otherwise hold their connection open. */
  private readonly interrupted = new Promise<never>((_, reject) => { this.interrupt = () => reject(new Restarting()); });

  /**
   * `endpointFile` publishes the current endpoint to workers started by an earlier process, whose environment names its port.
   * `awaited` tells whether a token belongs to such a worker that this controller has yet to continue.
   */
  constructor(call: (caller: WorkflowCaller, method: string, args: Record<string, unknown>) => Promise<unknown>, private readonly cliPath?: string,
    private readonly endpointFile?: string, private readonly awaited?: (tokenHash: string) => boolean) {
    this.interrupted.catch(() => {});
    this.server = createServer(async (request, response) => {
      response.setHeader('Content-Type', 'application/json');
      let keepalive: NodeJS.Timeout | undefined;
      let method: string | undefined;
      try {
        if (request.method !== 'POST' || request.url !== '/workflow') throw new Error('Invalid workflow endpoint');
        const tokenHash = workflowTokenHash(request.headers.authorization?.replace(/^Bearer /, '') ?? '');
        const binding = this.bindings.get(tokenHash);
        if (!binding || binding.expiresAt <= Date.now()) {
          // A worker that outlives its controller keeps its token: the replay binds it again when it reaches the turn.
          if (!binding && (this.closing || this.awaited?.(tokenHash))) throw new Restarting();
          response.statusCode = 403;
          throw new Error('Workflow run binding is missing, expired or revoked');
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > MAX_BODY) throw new Error('Workflow request exceeds size limit');
          chunks.push(Buffer.from(chunk));
        }
        if (this.bindings.get(tokenHash) !== binding) throw new Error('Workflow binding revoked');
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: unknown; args?: unknown };
        if (typeof body.method !== 'string' || !body.args || typeof body.args !== 'object' || Array.isArray(body.args)) throw new Error('Expected method and args object');
        method = body.method;
        const pending = call(binding.caller, body.method, body.args as Record<string, unknown>);
        let result: unknown;
        if (Object.hasOwn(LONG_CALLS, body.method)) {
          keepalive = setInterval(() => { response.write(' '); }, KEEPALIVE_MS);
          keepalive.unref();
          // A caller that outlives this process would keep the connection, and with it the shutdown, waiting for the
          // work to end. The work itself is stopped by the service that runs it.
          pending.catch(() => {});
          result = await Promise.race([pending, this.interrupted]);
        } else result = await pending;
        response.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        // What a closing service refuses or cuts short is asked again of the next one.
        const retry = this.closing || error instanceof Restarting;
        if (response.statusCode === 200 && !response.headersSent) response.statusCode = retry ? 503 : 400;
        // A message that is empty is no answer at all: the caller could not tell this from a killed process.
        const message = error instanceof Error ? error.message : String(error);
        response.end(JSON.stringify({ ok: false, ...(retry ? { retry: true } : {}),
          error: message.trim() ? message : `Workflow request failed without an error message (route POST /workflow${method ? `, method ${method}` : ''})` }));
      } finally {
        clearInterval(keepalive);
      }
    });
    this.server.requestTimeout = 15_000;
    this.server.headersTimeout = 10_000;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.off('error', reject); resolve(); });
    });
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/workflow`;
    if (this.endpointFile) {
      const temporary = `${this.endpointFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ endpoint: this.endpoint }), { mode: 0o600 });
      renameSync(temporary, this.endpointFile);
    }
  }

  /** With `tokenHash`, accepts the token a still-running process already holds instead of issuing one. */
  bind(caller: WorkflowCaller, expiresAt: number, tokenHash?: string): { env: Record<string, string>; tokenHash: string; release(): void } {
    if (!this.endpoint) throw new Error('Workflow IPC is not listening');
    const token = tokenHash ? undefined : randomBytes(32).toString('hex');
    const key = tokenHash ?? workflowTokenHash(token!);
    const binding = { caller, expiresAt };
    this.bindings.set(key, binding);
    return {
      env: { AGENT_WORKFLOW_ENDPOINT: this.endpoint, ...(token ? { AGENT_WORKFLOW_TOKEN: token } : {}),
        ...(this.endpointFile ? { AGENT_WORKFLOW_ENDPOINT_FILE: this.endpointFile } : {}),
        ...(this.cliPath ? { AGENT_WORKFLOW_CLI: this.cliPath } : {}) },
      tokenHash: key,
      release: () => { if (this.bindings.get(key) === binding) this.bindings.delete(key); },
    };
  }

  /** Answers calls in flight and yet to come with a request to repeat them, so no caller holds the shutdown up. */
  beginClose(): void {
    this.closing = true;
    this.interrupt();
  }

  async close(): Promise<void> {
    this.beginClose();
    this.bindings.clear();
    // A caller that outlives this process keeps its connection open after its call was answered.
    const idle = setInterval(() => this.server.closeIdleConnections(), 50);
    try {
      await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    } finally { clearInterval(idle); }
  }
}

/** The published endpoint wins: the one in the environment belongs to the process that started this worker. */
function workflowEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  if (env.AGENT_WORKFLOW_ENDPOINT_FILE) {
    try {
      const { endpoint } = JSON.parse(readFileSync(env.AGENT_WORKFLOW_ENDPOINT_FILE, 'utf8')) as { endpoint?: unknown };
      if (typeof endpoint === 'string' && endpoint) return endpoint;
    } catch { /* not published yet; use the environment */ }
  }
  return env.AGENT_WORKFLOW_ENDPOINT;
}

export interface WorkflowCallOptions {
  /** How long to keep repeating a call that a restarting controller cannot answer. Defaults to ten minutes. */
  restartWaitMs?: number;
  /** How long one attempt waits for the answer to a call that is not a long one. Defaults to 15 seconds. */
  timeoutMs?: number;
  /** How long to keep repeating a call that a running controller does not answer. Defaults to one minute. */
  unansweredWaitMs?: number;
  /** Called once, when the call starts to wait for the controller. */
  onWait?(reason: string): void;
}

/**
 * Whether a call that may have reached the controller can be sent again without acting twice: it only reads, or it
 * names the operationId under which the controller keeps its answer and returns that answer to a repeat.
 */
export function repeatsSafely(method: string, args: unknown): boolean {
  if (READ_CALLS.has(method)) return true;
  const operationId = (args as { operationId?: unknown } | null)?.operationId;
  return typeof operationId === 'string' && operationId !== '' && !UNREPEATABLE_CALLS.has(method);
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * The error of a call that got no answer: what happened, and what the caller can rely on when it calls again.
 * `taken` is whether the controller may have begun the call.
 */
function unanswered(method: string, args: unknown, happened: string, taken: boolean): Error {
  const advice = !taken ? 'The controller never took the call, so nothing was applied: call it again once the controller is back.'
    : READ_CALLS.has(method) ? 'The call only reads: call it again.'
    : repeatsSafely(method, args) ? 'The call may have been applied. Repeating it with the same operationId and the same input is safe: the controller applies it only once.'
    : `The call may have been applied, and ${UNREPEATABLE_CALLS.has(method) ? `an operationId does not make a repeat of ${method} safe` : 'it names no operationId'}, so a repeat could act twice. `
      + 'Read how things stand (status, read_context, work_status, read_board) before you call it again.';
  return new Error(`${happened} ${advice}`);
}

/**
 * Calls the controller of this run, and repeats a call that got no answer wherever a repeat cannot act twice.
 * - A worker can outlive its controller. While the controller is down, or has not yet taken the worker's turn up
 *   again, the call is repeated against the published endpoint: a connection that was refused delivered nothing,
 *   and a closing controller asks for the repeat itself.
 * - A controller that is running may not answer in time, or the connection may break, after the call reached it. It
 *   may have applied the call or may yet apply it, so only a call that `repeatsSafely` is sent again; any other
 *   fails and says that its outcome is unknown.
 * A long call waits as long as its work may take and is repeated as it always was.
 */
export async function callWorkflow(method: string, args: unknown, env = process.env, options: WorkflowCallOptions = {}): Promise<unknown> {
  const token = env.AGENT_WORKFLOW_TOKEN;
  const long = Object.hasOwn(LONG_CALLS, method);
  const timeoutMs = long ? LONG_CALLS[method]! : options.timeoutMs ?? CALL_TIMEOUT_MS;
  const repeatable = long || repeatsSafely(method, args);
  // Only a published endpoint moves to the next controller; without one there is nothing to wait for.
  const restartWaitMs = env.AGENT_WORKFLOW_ENDPOINT_FILE ? options.restartWaitMs ?? RESTART_WAIT_MS : 0;
  const started = Date.now();
  // Each wait starts when its cause is first met, however long the call had been running by then.
  let goneUntil: number | undefined;
  let unansweredUntil: number | undefined;
  let taken = false;
  let waiting = false;
  for (let delay = 250, attempt = 1; ; delay = Math.min(delay * 2, 5_000), attempt++) {
    const endpoint = workflowEndpoint(env);
    if (!endpoint || !token) throw new Error('This command requires a bridge-managed workflow run');
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/workflow' || url.username || url.password) throw new Error('Invalid local workflow endpoint');
    let failure: Error | undefined;
    let timedOut = false;
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args }) });
      const body = await response.json() as { ok: boolean; result?: unknown; error?: string; retry?: boolean };
      if (body.ok) return body.result;
      // An empty message is no answer at all: name the method and the route so the caller can tell it apart from a killed call.
      const message = typeof body.error === 'string' ? body.error : '';
      failure = new Error(message.trim() ? message : `Workflow request failed without an error message (method ${method}, route POST /workflow, HTTP ${response.status})`);
      if (!body.retry) throw failure;
      // A closing controller asks for the call again, whether it refused it or cut it short.
      taken = true;
    } catch (error) {
      // The controller answered.
      if (error === failure) throw error;
      timedOut = (error as Error)?.name === 'TimeoutError';
      // A long call has waited as long as its work may take.
      if (timedOut && long) throw error;
      const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
      // A refused connection delivered nothing; anything else may have left the call with the controller.
      if (cause?.code !== 'ECONNREFUSED') {
        taken = true;
        if (!repeatable) {
          throw unanswered(method, args, (timedOut ? `The workflow controller did not answer ${method} within ${seconds(timeoutMs)}: its process is running, and busy or stuck.`
            : `The connection to the workflow controller broke while it handled ${method} (${cause?.message ?? (error as Error)?.message ?? String(error)}).`) + ' It was not asked again.', true);
        }
      }
      failure = timedOut ? new Error(`no answer within ${seconds(timeoutMs)}`) : cause?.message ? new Error(cause.message) : error instanceof Error ? error : new Error(String(error));
    }
    const until = timedOut ? (unansweredUntil ??= Date.now() + (options.unansweredWaitMs ?? UNANSWERED_WAIT_MS)) : (goneUntil ??= Date.now() + restartWaitMs);
    if (!waiting && (timedOut || restartWaitMs > 0)) {
      waiting = true;
      options.onWait?.(failure.message);
    }
    if (Date.now() + delay > until) {
      throw unanswered(method, args, timedOut
        ? `The workflow controller did not answer ${method} in ${seconds(Date.now() - started)} and ${attempt} attempts: its process is running, and busy or stuck.`
        : `The workflow controller is not available for ${method} (${failure.message})${attempt > 1 ? `, and was not after ${seconds(Date.now() - started)} and ${attempt} attempts` : ''}.`, taken);
    }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}
