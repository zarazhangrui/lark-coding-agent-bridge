import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnProcess } from './spawn.js';

/**
 * Starts commands through bin/command-host.mjs instead of from this process.
 *
 * Starting a process copies the page tables of the process that starts it. From a bridge that holds several hundred
 * megabytes that is tens of milliseconds for every command, on the thread that also answers every worker and every
 * chat; under a busy workflow the short Git commands of its worktrees alone took a twelfth of that thread's time,
 * and a burst of them held it for most of a second. The host is a small process: a start there costs about a
 * millisecond and none of it here. The command is the same command: arguments, directory, environment and, when it
 * was asked for, a process group of its own, whose ID is the `pid` of what `spawn` returns, so the caller signals the
 * group as it would have.
 *
 * Only the shape the workflow engine's commands have goes through the host: no stdin, both outputs piped, no shell.
 * Anything else, and everything while the host cannot be had, is started here as before.
 */
export class CommandHost {
  private host?: ChildProcess;
  private readonly running = new Map<number, HostedCommand>();
  private next = 0;
  /** A host that does not stay up is not asked again for a while. */
  private brokenUntil = 0;
  private startedAt = 0;

  constructor(private readonly options: { script?: string; warn?: (event: string, fields: Record<string, unknown>) => void; now?: () => number } = {}) {}

  /** Starts the host now, while this process is small, instead of with the first command. */
  warm(): void {
    if (process.platform !== 'win32') this.connect();
  }

  readonly spawn = (command: string, args: readonly string[] = [], options: SpawnOptions = {}): ChildProcess => {
    const host = process.platform === 'win32' || !hostable(options) ? undefined : this.connect();
    if (!host) return spawnProcess(command, args, options);
    const id = ++this.next, child = new HostedCommand(signal => this.send({ t: 'k', id, signal }));
    this.running.set(id, child);
    if (this.running.size === 1) host.channel?.ref();
    this.send({ t: 's', id, command, args: [...args], cwd: options.cwd, env: { ...(options.env ?? process.env) }, detached: Boolean(options.detached) });
    return child as unknown as ChildProcess;
  };

  /** Lets the host go. It stops the commands it still runs; their callers are told now, since nothing more is heard of them. */
  close(): void {
    const host = this.host;
    this.host = undefined;
    if (host?.connected) host.disconnect();
    for (const [id, child] of [...this.running]) {
      this.running.delete(id);
      child.failed(new Error('The process that ran this command was let go'));
      child.closed(null, null);
    }
  }

  private send(message: Record<string, unknown>): void {
    try { if (this.host?.connected) this.host.send(message); } catch { /* the exit handler answers for what was running */ }
  }

  private connect(): ChildProcess | undefined {
    if (this.host?.connected) return this.host;
    const now = (this.options.now ?? Date.now)();
    if (now < this.brokenUntil) return undefined;
    const script = this.options.script ?? hostScript();
    if (!existsSync(script)) { this.brokenUntil = Infinity; this.options.warn?.('command-host-missing', { script }); return undefined; }
    let host: ChildProcess;
    try {
      host = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true });
    } catch (error) {
      this.gaveOut(now, { error: String(error) });
      return undefined;
    }
    this.host = host; this.startedAt = now;
    // The host is no reason for this process to stay up; a command it runs is, as a child of this process would be.
    host.unref(); host.channel?.unref();
    host.on('message', message => this.receive(message as HostMessage));
    host.once('error', error => this.lost(host, { error: String(error) }));
    host.once('exit', (code, signal) => this.lost(host, { code, signal }));
    return host;
  }

  private receive(message: HostMessage): void {
    const child = this.running.get(message.id);
    if (!child) return;
    if (message.t === 'p') child.started(message.pid);
    else if (message.t === 'o') child.stdout.write(message.data);
    else if (message.t === 'e') child.stderr.write(message.data);
    else if (message.t === 'r') child.failed(Object.assign(new Error(message.error.message), message.error));
    else if (message.t === 'x') child.exited(message.code, message.signal);
    else if (message.t === 'c') { this.done(message.id); child.closed(message.code, message.signal); }
  }

  private done(id: number): void {
    if (this.running.delete(id) && !this.running.size) this.host?.channel?.unref();
  }

  /** The host is gone: what it ran is stopped from here, and its callers are told. */
  private lost(host: ChildProcess, fields: Record<string, unknown>): void {
    if (this.host !== host) return;
    this.host = undefined;
    const now = (this.options.now ?? Date.now)();
    if (now - this.startedAt < HOST_SETTLE_MS) this.gaveOut(now, fields);
    else this.options.warn?.('command-host-exited', { ...fields, running: this.running.size });
    for (const [id, child] of [...this.running]) {
      this.running.delete(id);
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } } }
      child.failed(new Error('The process that ran this command exited'));
      child.closed(null, null);
    }
  }

  private gaveOut(now: number, fields: Record<string, unknown>): void {
    this.brokenUntil = now + HOST_RETRY_MS;
    this.options.warn?.('command-host-unavailable', { ...fields, retryInMs: HOST_RETRY_MS });
  }
}

/** A host that exits this soon after its start did not come up. */
const HOST_SETTLE_MS = 1_000;
const HOST_RETRY_MS = 60_000;

type HostMessage =
  | { t: 'p'; id: number; pid: number }
  | { t: 'o' | 'e'; id: number; data: Buffer }
  | { t: 'r'; id: number; error: { message: string; code?: string; errno?: number; syscall?: string; path?: string; spawnargs?: string[] } }
  | { t: 'x' | 'c'; id: number; code: number | null; signal: NodeJS.Signals | null };

function hostable(options: SpawnOptions): boolean {
  const stdio = options.stdio;
  return !options.shell && (options.cwd === undefined || typeof options.cwd === 'string') && Array.isArray(stdio) && stdio.length === 3 && stdio[0] === 'ignore' && stdio[1] === 'pipe' && stdio[2] === 'pipe'
    && options.uid === undefined && options.gid === undefined && options.argv0 === undefined && options.signal === undefined && options.timeout === undefined;
}

function hostScript(): string {
  if (import.meta.url.endsWith('.ts')) return fileURLToPath(new URL('../../bin/command-host.mjs', import.meta.url));
  const bundled = fileURLToPath(new URL('./bin/command-host.mjs', import.meta.url));
  return existsSync(bundled) ? bundled : fileURLToPath(new URL('../bin/command-host.mjs', import.meta.url));
}

/**
 * What a caller holds of a command the host runs: the events, the two outputs and the ID of a child process. A signal
 * sent before the host said the command had started is delivered when it has.
 */
class HostedCommand extends EventEmitter {
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private ended = false;
  private errored = false;

  constructor(private readonly signal: (name: NodeJS.Signals | number) => void) { super(); }

  kill(name: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.ended) return false;
    this.signal(name);
    return this.killed = true;
  }

  started(pid: number): void { this.pid = pid; this.emit('spawn'); }

  /** Once, and only to someone who listens: an `error` nobody hears would take the process down. */
  failed(error: Error): void {
    if (this.ended || this.errored || !this.listenerCount('error')) return;
    this.errored = true;
    this.emit('error', error);
  }

  exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code; this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  /** After the last of the output: the streams end first, so a reader has all of it when `close` is heard. */
  closed(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.ended) return;
    this.ended = true;
    let open = 2;
    const finish = () => { if (--open === 0) this.emit('close', code, signal); };
    for (const stream of [this.stdout, this.stderr]) {
      stream.once('close', finish);
      stream.end();
      // Nobody reads this stream: it would never drain, and never close.
      if (!stream.listenerCount('data') && !stream.listenerCount('readable')) stream.resume();
    }
  }
}

let shared: CommandHost | undefined;
/** The one host of this process; it ends with it. */
export function sharedCommandHost(warn?: (event: string, fields: Record<string, unknown>) => void): CommandHost {
  return shared ??= new CommandHost({ warn });
}
