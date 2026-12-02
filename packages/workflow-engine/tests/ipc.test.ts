import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callWorkflow, repeatsSafely, WorkflowIpc } from '../src/engine/ipc';
import { WorkflowKernel } from '../src/engine/kernel';
import { BUILTIN_WORKFLOW_TOOLS } from '../src/engine/tools/registry';
import type { WorkflowRoot, WorkflowWorkerRequest, WorkflowWorkerResult } from '../src/engine/types';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

describe('workflow IPC', () => {
  it('authenticates from a per-run binding, ignores forged scope args, and revokes at turn end', async () => {
    const call = vi.fn(async (caller, method, args) => ({ caller, method, args }));
    const ipc = new WorkflowIpc(call); await ipc.listen(); cleanup.push(() => ipc.close());
    const binding = ipc.bind({ kind: 'main', scopeId: 'authorized-topic' }, Date.now() + 60_000);
    const response = await callWorkflow('status', { scopeId: 'other-topic', kind: 'main' }, binding.env);
    expect(response).toMatchObject({ caller: { kind: 'main', scopeId: 'authorized-topic' } });
    binding.release();
    await expect(callWorkflow('status', {}, binding.env)).rejects.toThrow('revoked');
    expect(call).toHaveBeenCalledTimes(1);
    const expired = ipc.bind({ kind: 'main', scopeId: 'authorized-topic' }, Date.now() - 1);
    await expect(callWorkflow('status', {}, expired.env)).rejects.toThrow('expired');
  });

  it('has a caller that outlives the controller repeat its call until the next controller has bound its token again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-ipc-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const endpointFile = join(dir, 'endpoint.json');
    const first = new WorkflowIpc(async () => 'first', undefined, endpointFile); await first.listen();
    const binding = first.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a' }, Date.now() + 60_000);
    expect(await callWorkflow('read_context', {}, binding.env)).toBe('first');
    await first.close();

    const waits: string[] = [];
    const pending = callWorkflow('read_context', {}, binding.env, { onWait: reason => waits.push(reason) });
    await new Promise(resolve => setTimeout(resolve, 400));
    // The next controller listens elsewhere and knows the token only as one it has yet to bind.
    let bound = false;
    const second = new WorkflowIpc(async () => 'second', undefined, endpointFile, hash => !bound && hash === binding.tokenHash);
    await second.listen(); cleanup.push(() => second.close());
    await new Promise(resolve => setTimeout(resolve, 700));
    second.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't2', attemptId: 'a2' }, Date.now() + 60_000, binding.tokenHash);
    bound = true;
    expect(await pending).toBe('second');
    expect(waits).toHaveLength(1);
    // A token nobody is going to bind is refused at once.
    await expect(callWorkflow('read_context', {}, { ...binding.env, AGENT_WORKFLOW_TOKEN: 'f'.repeat(64) })).rejects.toThrow('revoked');
  });

  it('gives up on a controller that does not come back, and does not wait for one that has no successor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-ipc-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const published = new WorkflowIpc(async () => 'ok', undefined, join(dir, 'endpoint.json')); await published.listen();
    const kept = published.bind({ kind: 'main', scopeId: 'topic' }, Date.now() + 60_000);
    await published.close();
    const started = Date.now();
    await expect(callWorkflow('status', {}, kept.env, { restartWaitMs: 600 })).rejects.toThrow();
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    const plain = new WorkflowIpc(async () => 'ok'); await plain.listen();
    const lost = plain.bind({ kind: 'main', scopeId: 'topic' }, Date.now() + 60_000);
    await plain.close();
    const again = Date.now();
    await expect(callWorkflow('status', {}, lost.env)).rejects.toThrow();
    expect(Date.now() - again).toBeLessThan(2000);
  });

  // An empty message would print nothing at all, which a caller cannot tell apart from a killed process.
  it('names a failure that came with no error message, on either end of the call', async () => {
    // The controller itself answers with the fallback when what it caught carried no message.
    const silent = new WorkflowIpc(async () => { throw new Error(''); }); await silent.listen(); cleanup.push(() => silent.close());
    const binding = silent.bind({ kind: 'main', scopeId: 'topic' }, Date.now() + 60_000);
    await expect(callWorkflow('status', {}, binding.env)).rejects.toThrow('without an error message (route POST /workflow, method status');

    // A controller of an earlier release can still answer {"ok":false,"error":""}; the client must say so too.
    const answered = createServer((_request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: false, error: '' }));
    });
    await new Promise<void>(resolve => answered.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => answered.close(() => resolve())));
    const port = (answered.address() as AddressInfo).port;
    const env = { AGENT_WORKFLOW_ENDPOINT: `http://127.0.0.1:${port}/workflow`, AGENT_WORKFLOW_TOKEN: 't' } as NodeJS.ProcessEnv;
    await expect(callWorkflow('submit_work', {}, env)).rejects.toThrow('without an error message (method submit_work, route POST /workflow');
  });

  // staff_swarm makes worktrees before it answers, so it waits like a landing does rather than giving up after seconds.
  it.each(['submit_work', 'staff_swarm'])('answers a long call (%s) it cannot finish with a request to repeat it when it closes', async method => {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-ipc-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const endpointFile = join(dir, 'endpoint.json');
    let entered!: () => void; const running = new Promise<void>(resolve => { entered = resolve; });
    const first = new WorkflowIpc(() => { entered(); return new Promise(() => {}); }, undefined, endpointFile); await first.listen();
    const binding = first.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a' }, Date.now() + 60_000);
    const pending = callWorkflow(method, { operationId: 'land' }, binding.env);
    await running;
    // The work never ends, and the service still closes, without waiting for the caller to drop its connection.
    const closing = Date.now();
    await first.close();
    expect(Date.now() - closing).toBeLessThan(2000);
    const second = new WorkflowIpc(async (_caller, method, args) => ({ method, args }), undefined, endpointFile); await second.listen(); cleanup.push(() => second.close());
    second.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a2' }, Date.now() + 60_000, binding.tokenHash);
    expect(await pending).toEqual({ method, args: { operationId: 'land' } });
  });
});

/** A controller whose process is busy: it takes the calls and answers none until `answerFrom` of them have come. */
async function silentController(answerFrom = Infinity) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const held: Array<() => void> = [];
  const ipc = new WorkflowIpc((_caller, method, args) => {
    calls.push({ method, args });
    return calls.length >= answerFrom ? Promise.resolve({ answered: calls.length }) : new Promise(resolve => { held.push(() => resolve(undefined)); });
  });
  await ipc.listen();
  // The calls it never answered end with the test, so that closing does not wait for their connections.
  cleanup.push(async () => { for (const answer of held) answer(); await ipc.close(); });
  const { env } = ipc.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a' }, Date.now() + 60_000);
  return { calls, env };
}

describe('a call that got no answer', () => {
  it.each([
    ['a read', 'read_context', {}],
    ['a change that names its operationId', 'answer', { operationId: 'answer-1', ask: 3, text: 'done' }],
  ])('is asked again of a controller that is running and silent when it is %s', async (_what, method, args) => {
    const { calls, env } = await silentController(3);
    const waits: string[] = [];
    // On a loaded host an attempt the controller does answer may time out as well, and is then repeated like the others.
    expect(await callWorkflow(method, args, env, { timeoutMs: 400, onWait: reason => waits.push(reason) })).toEqual({ answered: calls.length });
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.every(call => call.method === method && JSON.stringify(call.args) === JSON.stringify(args))).toBe(true);
    expect(waits).toEqual(['no answer within 0.4 s']);
  });

  it.each([
    ['names no operationId', 'answer', { ask: 3, text: 'done' }, 'and it names no operationId, so a repeat could act twice'],
    ['is spoken again by a repeat', 'tell_worker', { operationId: 'tell-1', target: 'dev', text: 'stop' }, 'does not make a repeat of tell_worker safe'],
    ['is answered again by a repeat', 'reply_main', { operationId: 'reply-1', text: 'ok' }, 'does not make a repeat of reply_main safe'],
    ['asks the landing queue again', 'withdraw_work', { operationId: 'withdraw-1', key: 'item', reason: 'wrong' }, 'does not make a repeat of withdraw_work safe'],
    ['may still be moving the worktree', 'claim_work', { operationId: 'claim-1' }, 'does not make a repeat of claim_work safe'],
    ['may start a second workflow', 'run_script', { operationId: 'start-1', goal: 'g', plan: 'p', script: 'return 1;' }, 'does not make a repeat of run_script safe'],
  ])('is not sent again when it %s, and says that its outcome is unknown', async (_why, method, args, reason) => {
    const { calls, env } = await silentController();
    const failed = await callWorkflow(method, args, env, { timeoutMs: 300 }).catch(error => error as Error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain(`The workflow controller did not answer ${method} within 0.3 s: its process is running, and busy or stuck. It was not asked again. The call may have been applied, and `);
    expect((failed as Error).message).toContain(reason);
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  it.each([
    ['a change that names its operationId', 'note', { operationId: 'note-1', text: 'found it' }, 'The call may have been applied. Repeating it with the same operationId and the same input is safe'],
    ['a read', 'work_status', {}, 'The call only reads: call it again.'],
  ])('gives up on a controller that stays silent, and says that %s is safe to repeat', async (_what, method, args, advice) => {
    const { calls, env } = await silentController();
    const failed = await callWorkflow(method, args, env, { timeoutMs: 300, unansweredWaitMs: 1_000 }).catch(error => error as Error);
    expect((failed as Error).message).toMatch(new RegExp(`^The workflow controller did not answer ${method} in [\\d.]+ s and \\d+ attempts: its process is running, and busy or stuck\\.`));
    expect((failed as Error).message).toContain(advice);
    expect(calls.length).toBeGreaterThan(1);
  });

  /** A controller that dies with the first call it was sent, and whose successor answers. */
  async function dyingController() {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-ipc-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const sockets: Socket[] = [];
    const server = createSocketServer(socket => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.once('data', () => {
        if (sockets.length === 1) socket.destroy();
        else socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"ok":true,"result":"second"}');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workflow`;
    await writeFile(join(dir, 'endpoint.json'), JSON.stringify({ endpoint }));
    return { sockets, env: { AGENT_WORKFLOW_ENDPOINT: endpoint, AGENT_WORKFLOW_ENDPOINT_FILE: join(dir, 'endpoint.json'), AGENT_WORKFLOW_TOKEN: 'token' } };
  }

  it('repeats a call whose connection broke only when a repeat cannot act twice', async () => {
    const safe = await dyingController();
    expect(await callWorkflow('complete_work', { operationId: 'complete-1', claimId: 'c', generation: 1, result: 'ok' }, safe.env, { restartWaitMs: 5_000 })).toBe('second');
    expect(safe.sockets).toHaveLength(2);

    const unsafe = await dyingController();
    await expect(callWorkflow('reply_main', { text: 'ok' }, unsafe.env, { restartWaitMs: 5_000 }))
      .rejects.toThrow(/The connection to the workflow controller broke while it handled reply_main \(.*\)\. It was not asked again\. The call may have been applied, and an operationId does not make a repeat of reply_main safe/);
    expect(unsafe.sockets).toHaveLength(1);
  });

  it('repeats any call that a controller that is down never received', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workflow-ipc-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const endpointFile = join(dir, 'endpoint.json');
    const first = new WorkflowIpc(async () => 'first', undefined, endpointFile); await first.listen();
    const binding = first.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a' }, Date.now() + 60_000);
    await first.close();

    const waits: string[] = [];
    const pending = callWorkflow('reply_main', { text: 'ok' }, binding.env, { onWait: reason => waits.push(reason) });
    await vi.waitFor(() => expect(waits).toHaveLength(1));
    expect(waits[0]).toContain('ECONNREFUSED');
    let bound = false;
    const second = new WorkflowIpc(async () => 'second', undefined, endpointFile, hash => !bound && hash === binding.tokenHash);
    await second.listen(); cleanup.push(() => second.close());
    second.bind({ kind: 'worker', scopeId: 'topic', workflowId: 'w', taskId: 't', attemptId: 'a2' }, Date.now() + 60_000, binding.tokenHash);
    bound = true;
    expect(await pending).toBe('second');

    const gone = new WorkflowIpc(async () => 'ok', undefined, join(dir, 'gone.json')); await gone.listen();
    const lost = gone.bind({ kind: 'main', scopeId: 'topic' }, Date.now() + 60_000);
    await gone.close();
    await expect(callWorkflow('tell_worker', { target: 'dev', text: 'stop' }, lost.env, { restartWaitMs: 400 }))
      .rejects.toThrow(/The workflow controller is not available for tell_worker \(connect ECONNREFUSED .*The controller never took the call, so nothing was applied/);
  });

  it('has the controller apply a call once when its first answer came too late, and return that answer to the repeat', async () => {
    const root: WorkflowRoot = { scopeId: 'late-scope', profile: 'default', agentKind: 'codex', cwdRealpath: '/workspace',
      policyFingerprint: 'policy', catalogBinding: 'root', modelSettings: {} };
    const kernel = new WorkflowKernel(':memory:', {
      resolveRoot: async () => root,
      wakeMain: async () => {},
      execute: async (request: WorkflowWorkerRequest): Promise<WorkflowWorkerResult> =>
        new Promise(resolve => request.signal.addEventListener('abort', () => resolve({ status: 'stopped' }), { once: true })),
    }, () => 1_000);
    cleanup.push(async () => { await kernel.close(); });
    const caller = { kind: 'main' as const, scopeId: 'late-scope', allowStart: true };
    await kernel.call(caller, 'run_script', { operationId: 'start', goal: 'goal', plan: 'plan', script: 'return 1;', maxConcurrent: 1 });
    const { workflowId } = kernel.state('late-scope')!;

    let asked = 0;
    const ipc = new WorkflowIpc(async (from, method, args) => {
      const answer = await kernel.call(from, method, args);
      // The controller applied the first call and then was too busy to say so in time.
      if (++asked === 1) await new Promise(resolve => setTimeout(resolve, 600));
      return answer;
    });
    await ipc.listen(); cleanup.push(() => ipc.close());
    const { env } = ipc.bind(caller, Date.now() + 60_000);
    const goal = { operationId: 'goal-1', workflowId, text: 'Ship the fix' };
    const before = kernel.state('late-scope')!.stateVersion;
    const answered = await callWorkflow('set_goal', goal, env, { timeoutMs: 200 });

    expect(asked).toBeGreaterThanOrEqual(2);
    const version = kernel.state('late-scope')!.stateVersion;
    expect(version).toBe(before + 1);
    expect(answered).toMatchObject({ stateVersion: version });
    // A third call of the same operation is answered from the record as well, and changes nothing.
    expect(await kernel.call(caller, 'set_goal', goal)).toEqual(answered);
    expect(kernel.state('late-scope')!.stateVersion).toBe(version);
  });

  it('classes every operation the controller offers', () => {
    const keyed = { operationId: 'id' };
    const long = ['submit_work', 'configure_landing', 'staff_swarm'];
    // Main operations say what they are: a read needs no ID, a mutation is recorded under its operationId, and a
    // direct one acts outside the store without one. A start is recorded only for as long as its workflow runs.
    for (const name of BUILTIN_WORKFLOW_TOOLS.mainNames().filter(name => !long.includes(name))) {
      const kind = BUILTIN_WORKFLOW_TOOLS.main(name)!.kind;
      expect([name, repeatsSafely(name, {}), repeatsSafely(name, keyed)]).toEqual([name, kind === 'read', kind === 'read' || kind === 'mutate']);
    }
    // Worker operations do not, so each is listed here as its implementation was read: adding one fails this test
    // until it is put where it belongs.
    const reads = ['read_artifact', 'read_context', 'read_board', 'search_board', 'work_status', 'search_work'];
    const recorded = ['set_status', 'wake_me', 'checkpoint', 'defer_todo', 'pass_todo', 'ask', 'answer', 'note', 'resolve_post', 'swarm_finish',
      'enqueue_work', 'retry_work', 'update_work', 'settle_work', 'checkpoint_work', 'complete_work', 'fail_work', 'release_claim', 'run_workflow'];
    const unsafe = ['tell_worker', 'reply_main', 'claim_work', 'withdraw_work', 'expedite_work'];
    expect(BUILTIN_WORKFLOW_TOOLS.workerNames().filter(name => !long.includes(name)).sort()).toEqual([...reads, ...recorded, ...unsafe].sort());
    for (const name of reads) expect([name, repeatsSafely(name, {})]).toEqual([name, true]);
    for (const name of recorded) expect([name, repeatsSafely(name, {}), repeatsSafely(name, keyed)]).toEqual([name, false, true]);
    for (const name of unsafe) expect([name, repeatsSafely(name, keyed)]).toEqual([name, false]);
  });
});
