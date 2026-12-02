#!/usr/bin/env node
// Starts commands on behalf of the bridge. Starting a process copies the page tables of the process that starts it:
// tens of milliseconds from a bridge of several hundred megabytes, on the thread that serves everything else, and
// about one from here. So the bridge asks this small process to start its short commands (Git, mostly) and passes
// their output on; the commands stay what they were: same arguments, directory, environment and process group.
//
// Messages over the IPC channel (advanced serialization, so output travels as bytes):
//   bridge -> host  s: start {id, command, args, cwd, env, detached}   k: signal {id, signal}
//   host -> bridge  p: started {id, pid}   o / e: stdout / stderr {id, data}   r: error {id, error}
//                   x: exit {id, code, signal}   c: closed {id, code, signal}
import { spawn } from 'node:child_process';

/** How long the commands that are still running get to end by themselves once the bridge is gone. */
const STOP_GRACE_MS = 3_000;
const running = new Map();

function send(message, done) {
  if (!process.connected) return true;
  try { return process.send(message, undefined, undefined, done); } catch { return true; }
}

/** The command leads a process group when it was started detached; what it started is signalled with it. */
function signal(entry, name) {
  const { child, detached } = entry;
  if (!child.pid) return;
  if (detached) { try { process.kill(-child.pid, name); return; } catch { /* no group of that ID: the command alone */ } }
  try { child.kill(name); } catch { /* gone */ }
}

function start({ id, command, args, cwd, env, detached }) {
  let child;
  try {
    child = spawn(command, args, { cwd, env, detached, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    // Arguments Node itself refuses; a command that cannot be started reports through the events below.
    send({ t: 'r', id, error: describe(error) }); send({ t: 'c', id, code: null, signal: null });
    return;
  }
  const entry = { child, detached };
  running.set(id, entry);
  if (child.pid) send({ t: 'p', id, pid: child.pid });
  for (const [t, stream] of [['o', child.stdout], ['e', child.stderr]]) {
    stream.on('data', data => {
      // The channel has a backlog: the command waits on its pipe, as it would with the bridge reading it directly.
      if (!send({ t, id, data }, () => stream.resume())) stream.pause();
    });
  }
  child.once('error', error => send({ t: 'r', id, error: describe(error) }));
  child.once('exit', (code, name) => send({ t: 'x', id, code, signal: name }));
  child.once('close', (code, name) => { running.delete(id); send({ t: 'c', id, code, signal: name }); if (leaving && !running.size) process.exit(0); });
}

function describe(error) {
  const { message, code, errno, syscall, path, spawnargs } = error ?? {};
  return { message: String(message ?? error), code, errno, syscall, path, spawnargs };
}

process.on('message', message => {
  if (message?.t === 's') start(message);
  else if (message?.t === 'k') { const entry = running.get(message.id); if (entry) signal(entry, message.signal); }
});

// Without the bridge nobody reads the results. A Git that is killed leaves its lock files behind, so the commands are
// asked to stop first.
let leaving = false;
process.on('disconnect', () => {
  leaving = true;
  if (!running.size) process.exit(0);
  for (const entry of running.values()) signal(entry, 'SIGTERM');
  setTimeout(() => { for (const entry of running.values()) signal(entry, 'SIGKILL'); process.exit(0); }, STOP_GRACE_MS);
});
// The bridge's terminal sends these to the whole foreground group; the bridge decides what stops.
for (const name of ['SIGINT', 'SIGHUP']) process.on(name, () => {});
