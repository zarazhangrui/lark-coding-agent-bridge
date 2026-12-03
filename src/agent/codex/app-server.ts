import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import type { AgentEvent, AgentRun, AgentSteerOptions } from '../types';

export interface CodexAppServerOptions {
  binary: string;
  cwd: string;
  sandbox: SandboxMode;
  model?: string;
  threadId?: string;
  images?: readonly string[];
  prompt: string;
  env: NodeJS.ProcessEnv;
  stopGraceMs: number;
  runId: string;
}

type CodexChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

type RequestId = string | number;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Upper bound for ordinary JSON-RPC round trips (initialize/thread/turn). */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Steer responses are ack-only; a slow one means the turn is gone. */
const STEER_REQUEST_TIMEOUT_MS = 10_000;
/** Cap on how long steer()/stop() wait for an in-flight turn/start ack. */
const TURN_START_WAIT_MS = 5_000;
/** Keep only the tail of stderr for the exit diagnostic. */
const MAX_STDERR_BYTES = 64 * 1024;
/** A stderr line longer than this is truncated instead of buffered forever. */
const MAX_STDERR_LINE_CHARS = 8_192;

/**
 * One run over the Codex app-server JSON-RPC protocol.
 *
 * The exec (`codex exec`) transport is one-shot and cannot accept input while
 * a turn is running. The app-server keeps a turn addressable, so a second user
 * message can be injected with `turn/steer` — Codex's native real-time
 * steering — and `/stop` maps to `turn/interrupt`. A fresh app-server is
 * spawned per run and shut down once the turn completes; cross-turn session
 * reuse is intentionally out of scope.
 */
export class CodexAppServerRun implements AgentRun {
  readonly runId: string;

  private readonly opts: CodexAppServerOptions;
  private readonly child: CodexChild;
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private readonly pendingRequests = new Map<RequestId, PendingRequest>();
  private readonly startedItems = new Set<string>();

  private nextRequestId = 1;
  private runtimeError: Error | null = null;
  private lastNonTerminalError: string | undefined;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** Resolves once turn/start has been acknowledged (or rejected). */
  private turnStartPromise: Promise<void> | undefined;
  private pendingAgentMessage: string | undefined;
  private stopRequested = false;

  private readonly queue: AgentEvent[] = [];
  private waiters: Array<(result: IteratorResult<AgentEvent>) => void> = [];
  private completed = false;

  constructor(opts: CodexAppServerOptions) {
    this.opts = opts;
    this.runId = opts.runId;
    // `app-server` inherits the process env by default only for a filtered
    // set; force the full environment so lark-cli inside the turn sees the
    // same keychain/profile env as a user terminal.
    this.child = spawnProcess(
      opts.binary,
      ['app-server', '-c', 'shell_environment_policy.inherit=all'],
      {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    ) as CodexChild;

    this.attachListeners();
    void this.start();
  }

  get events(): AsyncIterable<AgentEvent> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
        next: () => this.nextEvent(),
        return: async () => {
          // An early consumer exit (e.g. the bridge tearing the run down)
          // must also close stdin so the app-server doesn't idle forever.
          if (this.child.stdin.writable) this.child.stdin.end();
          this.complete();
          return { done: true, value: undefined };
        },
      }),
    };
  }

  /**
   * Inject another user message into the active turn. Resolves false when the
   * run has no active steerable turn (already finishing, interrupted, or the
   * server rejected it), so the caller can queue the message instead.
   */
  async steer(prompt: string, options?: AgentSteerOptions): Promise<boolean> {
    if (this.completed || this.stopRequested || !this.threadId) {
      return false;
    }
    // A user message can arrive between thread/start and the turn/start
    // response. Wait (bounded) for that in-flight acknowledgment so the steer
    // still targets the turn instead of being dropped, or hanging forever if
    // the server never answers.
    await this.waitForTurnStart(TURN_START_WAIT_MS);
    if (!this.activeTurnId || this.completed || this.stopRequested) return false;
    const turnId = this.activeTurnId;
    const input: unknown[] = [
      { type: 'text', text: prompt, text_elements: [] },
      ...(options?.images ?? []).map((path) => ({ type: 'localImage', path })),
    ];
    try {
      await this.request(
        'turn/steer',
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          input,
        },
        STEER_REQUEST_TIMEOUT_MS,
      );
      log.info('codex', 'steered', { runId: this.runId, threadId: this.threadId, turnId });
      return true;
    } catch (err) {
      log.warn('codex', 'steer-rejected', {
        runId: this.runId,
        turnId,
        error: errorText(err),
      });
      return false;
    }
  }

  async stop(): Promise<void> {
    if (this.exited()) {
      this.complete();
      return;
    }
    this.stopRequested = true;
    // The turn may still be awaiting its turn/start acknowledgment; wait
    // (bounded) for it so the interrupt can carry the right turn id.
    await this.waitForTurnStart(Math.min(this.opts.stopGraceMs, TURN_START_WAIT_MS));
    if (this.threadId && this.activeTurnId) {
      void this.request(
        'turn/interrupt',
        {
          threadId: this.threadId,
          turnId: this.activeTurnId,
        },
        STEER_REQUEST_TIMEOUT_MS,
      ).catch(() => {
        /* the process is about to be killed anyway */
      });
    }
    const graceMs = this.opts.stopGraceMs;
    if (!(await this.waitForExit(graceMs))) {
      log.warn('codex', 'stop-sigterm', { runId: this.runId, pid: this.child.pid ?? null, graceMs });
      this.child.kill('SIGTERM');
      if (!(await this.waitForExit(Math.min(graceMs, 1_000)))) {
        log.warn('codex', 'stop-sigkill', {
          runId: this.runId,
          pid: this.child.pid ?? null,
          reason: 'grace-period-expired',
        });
        this.child.kill('SIGKILL');
      }
    }
    // If the process never produced a terminal event (e.g. it hung and was
    // SIGKILLed), synthesize the interrupted terminal so consumers never
    // wait forever for the end of the stream.
    if (!this.completed) {
      this.emitTerminal({ type: 'done', threadId: this.threadId, terminationReason: 'interrupted' });
    } else {
      this.complete();
    }
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.child.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      this.child.once('exit', onExit);
    });
  }

  /**
   * Wait for an in-flight turn/start acknowledgment, bounded so a server that
   * never answers can't wedge steer()/stop() (and with them the intake path).
   */
  private async waitForTurnStart(timeoutMs: number): Promise<void> {
    const pending = this.turnStartPromise;
    if (this.activeTurnId || !pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private attachListeners(): void {
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.handleLine(line));

    let stderrBuffer = '';
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrChunks.push(chunk);
      this.stderrBytes += chunk.length;
      // Keep memory bounded on a noisy server: drop the oldest chunks once we
      // exceed the cap. The tail is what matters for an exit diagnostic.
      while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
        this.stderrBytes -= this.stderrChunks.shift()?.length ?? 0;
      }
      stderrBuffer += chunk.toString('utf8');
      let nl = stderrBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = stderrBuffer.slice(0, nl);
        stderrBuffer = stderrBuffer.slice(nl + 1);
        if (line.trim()) log.warn('codex', 'stderr', { line });
        nl = stderrBuffer.indexOf('\n');
      }
      // A newline-less flood would otherwise grow the line buffer unbounded.
      if (stderrBuffer.length > MAX_STDERR_LINE_CHARS) {
        log.warn('codex', 'stderr', { line: truncate(stderrBuffer, 2_000) });
        stderrBuffer = '';
      }
    });

    this.child.on('error', (err) => {
      this.runtimeError = err;
      this.onExit(null, null);
    });
    this.child.on('exit', (code, signal) => {
      log.info('codex', 'app-server-exit', { runId: this.runId, pid: this.child.pid ?? null, code, signal });
      this.onExit(code, signal);
    });
    this.child.stdin.on('error', (err) => {
      log.warn('codex', 'stdin-error', { message: err.message });
    });
  }

  private async start(): Promise<void> {
    if (!this.child.pid) {
      this.fail(this.runtimeError ?? new Error('spawn returned no pid'));
      return;
    }
    try {
      await this.request('initialize', {
        clientInfo: { name: 'lark-channel-bridge', title: null, version: '0.0.0' },
        capabilities: null,
      });
      if (this.stopRequested) return;
      this.notify('initialized');

      const threadParams = {
        cwd: this.opts.cwd,
        ...(this.opts.model ? { model: this.opts.model } : {}),
        approvalPolicy: 'never',
        sandbox: this.opts.sandbox,
      };
      const threadResult = await this.resolveThread(threadParams);
      if (this.stopRequested) return;
      const threadId = stringValue(recordValue(recordValue(threadResult)?.thread)?.id);
      if (!threadId) throw new Error('codex app-server returned no thread id');
      this.threadId = threadId;
      this.pushEvent({ type: 'system', threadId });

      const input: unknown[] = [
        { type: 'text', text: this.opts.prompt, text_elements: [] },
        ...(this.opts.images ?? []).map((path) => ({ type: 'localImage', path })),
      ];
      this.turnStartPromise = this.request('turn/start', { threadId, input }).then(
        (turnResult) => {
          const turnId = stringValue(recordValue(recordValue(turnResult)?.turn)?.id);
          if (turnId && !this.activeTurnId) this.activeTurnId = turnId;
        },
      );
      await this.turnStartPromise;
    } catch (err) {
      // A stop() racing startup already owns the terminal event; don't
      // override the interrupted outcome with a spurious failure.
      if (this.stopRequested || this.completed) return;
      this.fail(err);
    }
  }

  /**
   * Resume the stored thread, falling back to a fresh thread/start when the
   * server no longer knows it (deleted/rolled-back state). Keeps the run
   * alive instead of failing the whole turn over a stale thread id.
   */
  private async resolveThread(threadParams: Record<string, unknown>): Promise<unknown> {
    if (!this.opts.threadId) return this.request('thread/start', threadParams);
    try {
      return await this.request('thread/resume', {
        ...threadParams,
        threadId: this.opts.threadId,
        excludeTurns: true,
      });
    } catch (err) {
      if (this.stopRequested || this.completed) throw err;
      log.warn('codex', 'resume-failed', {
        runId: this.runId,
        threadId: this.opts.threadId,
        error: errorText(err) ?? 'unknown error',
      });
      return this.request('thread/start', threadParams);
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      log.warn('codex', 'non-json-line', { line: truncate(trimmed, 300) });
      return;
    }

    // JSON-RPC ids may be numbers or strings; accept both so a server request
    // with a string id isn't mistaken for a notification (and left hanging).
    const rawId = message.id;
    const id: RequestId | undefined =
      typeof rawId === 'number' || typeof rawId === 'string' ? rawId : undefined;
    const method = stringValue(message.method);
    if (method && id !== undefined) {
      // Server-initiated request (approvals etc.). Approval policy is forced to
      // "never", so anything here is unexpected — fail the request rather than
      // letting the turn hang waiting for a reply.
      log.warn('codex', 'unsupported-server-request', { method });
      this.send({ id, error: { code: -32601, message: `unsupported server request: ${method}` } });
      return;
    }
    if (method) {
      this.handleNotification(method, message.params);
      return;
    }
    if (id !== undefined) {
      this.handleResponse(id, message);
    }
  }

  private handleResponse(id: RequestId, message: Record<string, unknown>): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(id);
    if (message.error !== undefined) {
      pending.reject(new Error(errorText(message.error)));
      return;
    }
    pending.resolve(message.result);
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case 'turn/started': {
        const turnId = stringValue(recordValue(recordValue(params)?.turn)?.id);
        if (turnId) this.activeTurnId = turnId;
        return;
      }
      case 'item/started':
        this.handleItemStarted(params);
        return;
      case 'item/completed':
        this.handleItemCompleted(params);
        return;
      case 'turn/completed':
        this.handleTurnCompleted(params);
        return;
      case 'thread/tokenUsage/updated':
        this.handleUsage(params);
        return;
      case 'error': {
        const message = errorText(params) ?? 'codex error';
        this.lastNonTerminalError = message;
        log.warn('codex', 'error-notification', { message: truncate(message, 500) });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Map Codex's token-usage notification onto the generic usage event. The
   * server reports both camelCase (app-server protocol) and snake_case
   * variants depending on version, so accept either.
   */
  private handleUsage(params: unknown): void {
    const record = recordValue(params);
    if (!record) return;
    const usage = recordValue(record.tokenUsage) ?? recordValue(record.usage);
    if (!usage) return;
    const totals = recordValue(usage.total) ?? recordValue(usage.last) ?? usage;
    const inputTokens = numberValue(totals.inputTokens ?? totals.input_tokens);
    const outputTokens = numberValue(totals.outputTokens ?? totals.output_tokens);
    const cachedInputTokens = numberValue(
      totals.cachedInputTokens ?? totals.cached_input_tokens,
    );
    const reasoningOutputTokens = numberValue(
      totals.reasoningOutputTokens ?? totals.reasoning_output_tokens,
    );
    const costUsd = numberValue(totals.costUsd ?? totals.cost_usd);
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cachedInputTokens === undefined &&
      reasoningOutputTokens === undefined &&
      costUsd === undefined
    ) {
      return;
    }
    this.pushEvent({
      type: 'usage',
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  }

  private handleItemStarted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item || item.type !== 'commandExecution') return;
    const id = stringValue(item.id);
    if (!id) return;
    this.startedItems.add(id);
    this.pushEvent({
      type: 'tool_use',
      id,
      name: 'command_execution',
      input: { command: stringValue(item.command) ?? '' },
    });
  }

  private handleItemCompleted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item) return;
    if (item.type === 'agentMessage') {
      const text = stringValue(item.text);
      if (text) this.queueAgentMessage(text);
      return;
    }
    if (item.type !== 'commandExecution') return;
    const id = stringValue(item.id);
    if (!id) return;
    this.startedItems.delete(id);
    const exitCode = numberValue(item.exitCode);
    this.pushEvent({
      type: 'tool_result',
      id,
      output: stringValue(item.aggregatedOutput) ?? '',
      isError: exitCode !== undefined && exitCode !== 0,
    });
  }

  private handleTurnCompleted(params: unknown): void {
    if (this.completed) return;
    const turn = recordValue(recordValue(params)?.turn);
    const status = stringValue(turn?.status);
    const pending = this.pendingAgentMessage;
    this.pendingAgentMessage = undefined;

    if (status === 'failed') {
      const message =
        errorText(turn?.error) ??
        this.lastNonTerminalError ??
        'codex turn failed';
      if (pending) this.pushEvent({ type: 'text', delta: pending });
      this.emitTerminal({
        type: 'error',
        message: truncate(message, 4096),
        terminationReason: 'failed',
      });
      return;
    }

    if (pending) this.pushEvent({ type: 'final_text', content: pending });
    this.emitTerminal({
      type: 'done',
      threadId: this.threadId,
      terminationReason: status === 'interrupted' || this.stopRequested ? 'interrupted' : 'normal',
    });
  }

  private queueAgentMessage(message: string): void {
    // Codex can announce the same message in more than one shape; treat an
    // identical repeat as the same message and only flush the previous one.
    if (message === this.pendingAgentMessage) return;
    if (this.pendingAgentMessage) {
      this.pushEvent({ type: 'text', delta: this.pendingAgentMessage });
    }
    this.pendingAgentMessage = message;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.rejectPending();
    if (this.completed) {
      this.wake();
      return;
    }
    if (this.runtimeError && !this.child.pid) {
      this.fail(this.runtimeError);
      return;
    }
    const pending = this.pendingAgentMessage;
    this.pendingAgentMessage = undefined;
    if (this.stopRequested) {
      if (pending) this.pushEvent({ type: 'text', delta: pending });
      this.emitTerminal({ type: 'done', threadId: this.threadId, terminationReason: 'interrupted' });
      return;
    }
    if (pending) this.pushEvent({ type: 'text', delta: pending });
    const stderr = Buffer.concat(this.stderrChunks).toString('utf8').trim();
    const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
    // A server-notified error (e.g. a failed turn) usually explains the exit
    // better than the bare exit code.
    const lastError = this.lastNonTerminalError
      ? ` (last error: ${truncate(this.lastNonTerminalError, 300)})`
      : '';
    this.emitTerminal({
      type: 'error',
      message: `codex app-server exited with code ${code ?? signal ?? 'unknown'}${detail}${lastError}`,
      terminationReason: 'failed',
    });
  }

  private fail(err: unknown): void {
    if (this.completed) return;
    this.emitTerminal({
      type: 'error',
      message: truncate(`codex app-server failed: ${errorText(err) ?? 'unknown error'}`, 4096),
      terminationReason: 'failed',
    });
    // A spawn that never produced a pid has nothing to signal — calling kill()
    // while the handle is still spawning can signal the whole process group.
    if (this.child.pid !== undefined) this.child.kill('SIGTERM');
  }

  private request(
    method: string,
    params?: unknown,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      // Bound every round trip: a hung server must not hang the caller
      // (steer / stop / startup) indefinitely.
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`codex app-server request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRequests.set(id, { resolve, reject, timer });
      if (!this.send({ id, method, ...(params === undefined ? {} : { params }) })) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(new Error('codex app-server stdin is closed'));
      }
    });
  }

  private notify(method: string, params?: unknown): void {
    this.send({ method, ...(params === undefined ? {} : { params }) });
  }

  private send(message: unknown): boolean {
    if (!this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (err) {
      log.warn('codex', 'write-failed', { error: errorText(err) ?? 'unknown error' });
      return false;
    }
  }

  private rejectPending(): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
      pending.reject(new Error('codex app-server exited'));
    }
  }

  private pushEvent(event: AgentEvent): void {
    if (this.completed) return;
    this.queue.push(event);
    this.wake();
  }

  /**
   * Emit the stream's last event, stop the app-server (closing stdin lets it
   * exit on its own), and complete the event iterator.
   */
  private emitTerminal(event: AgentEvent): void {
    if (this.completed) return;
    this.queue.push(event);
    this.completed = true;
    if (this.child.stdin.writable) this.child.stdin.end();
    this.wake();
  }

  private complete(): void {
    this.completed = true;
    this.wake();
  }

  private nextEvent(): Promise<IteratorResult<AgentEvent>> {
    if (this.queue.length > 0) {
      return Promise.resolve({ done: false, value: this.queue.shift()! });
    }
    if (this.completed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private wake(): void {
    while (this.waiters.length > 0) {
      if (this.queue.length > 0) {
        const waiter = this.waiters.shift()!;
        waiter({ done: false, value: this.queue.shift()! });
      } else if (this.completed) {
        const waiter = this.waiters.shift()!;
        waiter({ done: true, value: undefined });
      } else {
        return;
      }
    }
  }

  private exited(): boolean {
    if (this.child.pid === undefined) return true;
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function errorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const record = recordValue(value);
  if (!record) return undefined;
  // `error` is either a string or a nested { message, code, data } object —
  // the `error` notification wraps it that way, and dropping the nested
  // message used to leave failures without any explanation.
  const direct = stringValue(record.message) ?? stringValue(record.error);
  if (direct) return direct;
  return errorText(record.error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
