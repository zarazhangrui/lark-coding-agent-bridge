import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandHost } from '../../../src/platform/command-host';

const posix = process.platform !== 'win32';
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

function host(options: ConstructorParameters<typeof CommandHost>[0] = {}): { commands: CommandHost; warnings: Array<[string, Record<string, unknown>]> } {
  const warnings: Array<[string, Record<string, unknown>]> = [];
  const commands = new CommandHost({ warn: (event, fields) => warnings.push([event, fields]), ...options });
  cleanup.push(() => commands.close());
  return { commands, warnings };
}
async function directory(): Promise<string> {
  const made = await realpath(await mkdtemp(join(tmpdir(), 'command-host-')));
  cleanup.push(() => rm(made, { recursive: true, force: true }));
  return made;
}
const piped = { stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] };
/**
 * Runs a command to its end the way the workflow engine's commands are run: a process group of its own, both outputs
 * read as they arrive, the result on `close`; stopped by signalling the group whose ID is the child's `pid`, and
 * reported as stopped only when nothing of the group is left.
 */
function run(commands: CommandHost, command: string, args: string[], cwd: string, signal = new AbortController().signal, timeoutMs = 20_000, env = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = commands.spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: true, ...piped });
    let stdout = '', stderr = '', failure: Error | undefined, killer: NodeJS.Timeout | undefined;
    const group = (name: NodeJS.Signals | 0) => { try { process.kill(-child.pid!, name); return true; } catch { return false; } };
    const stop = (reason: Error) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) { child.kill('SIGKILL'); return; }
      if (!group('SIGTERM')) child.kill('SIGTERM');
      killer = setTimeout(() => { if (!group('SIGKILL')) child.kill('SIGKILL'); }, 300);
    };
    const abort = () => stop(new Error('Workspace command aborted'));
    const timer = setTimeout(() => stop(new Error('Workspace command timed out')), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (!failure) { resolve({ code: code ?? -1, stdout, stderr }); return; }
      const failed = failure, ended = () => { if (!killer || !group(0)) { clearTimeout(killer); reject(failed); } else setTimeout(ended, 20); };
      ended();
    });
  });
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (met: () => boolean, ms = 5_000) => { for (const end = Date.now() + ms; !met() && Date.now() < end;) await new Promise(done => setTimeout(done, 20)); return met(); };
/** The process the host runs in: the one child of this process that runs its script. */
const hostOf = (commands: CommandHost) => (commands as unknown as { host?: { pid?: number; connected: boolean } }).host;

describe.skipIf(!posix)('commands started through the command host', () => {
  it('runs a command in the directory and environment it was given and hands back both outputs and the exit code', async () => {
    const { commands, warnings } = host(), cwd = await directory();
    const result = await run(commands, process.execPath, ['-e', 'process.stdout.write(process.cwd() + "|" + process.env.MARK); process.stderr.write("aside"); process.exit(3)'], cwd,
      undefined, undefined, { ...process.env, MARK: 'from the caller' });
    expect(result).toEqual({ code: 3, stdout: cwd + '|from the caller', stderr: 'aside' });
    expect(warnings).toEqual([]);
  });

  it('is another process that starts the command, with a process group of its own when asked', async () => {
    const { commands } = host(), cwd = await directory();
    const child = commands.spawn(process.execPath, ['-e', 'console.log(process.ppid); setTimeout(() => {}, 50)'], { cwd, detached: true, ...piped });
    let out = ''; child.stdout!.on('data', chunk => { out += chunk; });
    const [code, signal] = await new Promise<[number | null, string | null]>(done => child.once('close', (...ended) => done(ended as [number | null, string | null])));
    expect([code, signal]).toEqual([0, null]);
    expect(Number(out)).toBe(hostOf(commands)!.pid);
    expect(Number(out)).not.toBe(process.pid);
    // The ID the caller holds is the command's own, so a signal to the group reaches it.
    expect(child.pid).toBeGreaterThan(0);
    expect(child.exitCode).toBe(0);
  });

  it('passes on a megabyte of output whole and in order', async () => {
    const { commands } = host(), cwd = await directory();
    const result = await run(commands, process.execPath, ['-e', 'for (let n = 0; n < 16; n++) process.stdout.write(String(n % 10).repeat(65536))'], cwd);
    expect(result.stdout).toBe(Array.from({ length: 16 }, (_, n) => String(n % 10).repeat(65536)).join(''));
  });

  it('reports a command that cannot be started as the same failure a direct start gives', async () => {
    const { commands } = host(), cwd = await directory();
    await expect(run(commands, join(cwd, 'no-such-command'), [], cwd)).rejects.toMatchObject({ code: 'ENOENT', syscall: expect.stringContaining('spawn') });
    await expect(run(commands, process.execPath, ['-e', '0'], join(cwd, 'no-such-directory'))).rejects.toMatchObject({ code: 'ENOENT' });
    // And the host goes on.
    expect((await run(commands, process.execPath, ['-e', 'console.log(1)'], cwd)).stdout).toBe('1\n');
  });

  it('stops a command and everything it started when the caller gives up, and says so only when they are gone', async () => {
    const { commands } = host(), cwd = await directory(), stop = new AbortController();
    const script = `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync('pids', process.pid + ' ' + child.pid); setInterval(() => {}, 1000);`;
    const running = run(commands, process.execPath, ['-e', script], cwd, stop.signal);
    expect(await until(() => { try { return readFileSync(join(cwd, 'pids'), 'utf8').includes(' '); } catch { return false; } })).toBe(true);
    const pids = (await readFile(join(cwd, 'pids'), 'utf8')).split(' ').map(Number);
    stop.abort();
    await expect(running).rejects.toThrow('Workspace command aborted');
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it('stops a command that outlives its time limit', async () => {
    const { commands } = host(), cwd = await directory();
    await expect(run(commands, process.execPath, ['-e', 'setInterval(() => {}, 1000)'], cwd, undefined, 200)).rejects.toThrow('Workspace command timed out');
  });

  it('runs many commands at once and keeps their outputs apart', async () => {
    const { commands } = host(), cwd = await directory();
    const results = await Promise.all(Array.from({ length: 40 }, (_, n) => run(commands, process.execPath, ['-e', `process.stdout.write("${n}:".repeat(2000))`], cwd)));
    expect(results.map(result => result.stdout)).toEqual(Array.from({ length: 40 }, (_, n) => `${n}:`.repeat(2000)));
  });

  it('starts anything of another shape itself', async () => {
    const { commands } = host(), cwd = await directory();
    const child = commands.spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; child.stdout!.on('data', chunk => { out += chunk; });
    child.stdin!.end('through a pipe of its own');
    await new Promise(done => child.once('close', done));
    expect(out).toBe('through a pipe of its own');
    expect(hostOf(commands)).toBeUndefined();
  });

  it('fails the commands of a host that died, stops them, and starts the next command on a new host', async () => {
    const { commands, warnings } = host({ now: (() => { let at = 0; return () => at += 10_000; })() }), cwd = await directory();
    const running = run(commands, process.execPath, ['-e', 'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)'], cwd);
    expect(await until(() => { try { return readFileSync(join(cwd, 'pid'), 'utf8').length > 0; } catch { return false; } })).toBe(true);
    const pid = Number(await readFile(join(cwd, 'pid'), 'utf8')), first = hostOf(commands)!.pid!;
    process.kill(first, 'SIGKILL');
    await expect(running).rejects.toThrow('The process that ran this command exited');
    expect(await until(() => !alive(pid))).toBe(true);
    expect(warnings.map(([event]) => event)).toEqual(['command-host-exited']);
    expect((await run(commands, process.execPath, ['-e', 'console.log(2)'], cwd)).stdout).toBe('2\n');
    expect(hostOf(commands)!.pid).not.toBe(first);
  });

  it('starts commands itself while there is no host to be had, and asks again later', async () => {
    const cwd = await directory(), broken = join(cwd, 'host.mjs');
    await writeFile(broken, 'process.exit(1)');
    let at = 0;
    const { commands, warnings } = host({ script: broken, now: () => at });
    // The first command goes to a host that then turns out not to stay up.
    await expect(run(commands, process.execPath, ['-e', 'console.log(1)'], cwd)).rejects.toThrow('The process that ran this command exited');
    expect(warnings.map(([event]) => event)).toEqual(['command-host-unavailable']);
    expect((await run(commands, process.execPath, ['-e', 'console.log(process.ppid)'], cwd)).stdout).toBe(process.pid + '\n');
    expect(hostOf(commands)).toBeUndefined();
    at += 61_000;
    await expect(run(commands, process.execPath, ['-e', 'console.log(1)'], cwd)).rejects.toThrow();
    expect(warnings).toHaveLength(2);
    const { commands: none, warnings: missing } = host({ script: join(cwd, 'not-there.mjs') });
    expect((await run(none, process.execPath, ['-e', 'console.log(process.ppid)'], cwd)).stdout).toBe(process.pid + '\n');
    expect(missing.map(([event]) => event)).toEqual(['command-host-missing']);
  });

  it('ends with the process it serves, and takes its commands with it', async () => {
    const cwd = await directory();
    const { commands } = host();
    const running = run(commands, process.execPath, ['-e', 'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)'], cwd);
    expect(await until(() => { try { return readFileSync(join(cwd, 'pid'), 'utf8').length > 0; } catch { return false; } })).toBe(true);
    const pid = Number(await readFile(join(cwd, 'pid'), 'utf8')), served = hostOf(commands)!.pid!;
    // Closing the channel is what the end of this process looks like to the host.
    commands.close();
    await expect(running).rejects.toThrow('The process that ran this command was let go');
    expect(await until(() => !alive(pid) && !alive(served))).toBe(true);
  });
});
