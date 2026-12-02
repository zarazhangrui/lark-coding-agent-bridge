import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callWorkflow, WorkflowRuntime, type WorkerRunSpec, type WorkflowRoot } from '../src';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const FULL = 'provider API error (400): {"origin":"upstream","message":"upstream returned an error response: This model\'s maximum context length is 1048576 tokens. '
  + 'However, you requested 1051144 tokens (1051128 in the messages, 16 in the completion). (request_id: b9bc9299-6e6c-485e-bfb6-040494bc0ab1)"}';
const ORPHAN = 'provider API error (400): {"origin":"upstream","message":"upstream returned an error response: No tool call found for tool output with call_id call_00_abc. '
  + '(request_id: 2f6ad340-b792-4efb-b714-5d5aeb69262d)","type":"upstream_error"}';

/** What a turn does: fail with this message once it holds an item, complete one item, or complete every item it can claim. */
type Behaviour = { fail: string } | 'one' | 'drain';

async function crew(plan: Behaviour[], items = 2) {
  const root: WorkflowRoot = { scopeId: 'chat', profile: 'embedded', agentKind: 'custom-agent', cwdRealpath: '/repo', policyFingerprint: 'policy', catalogBinding: 'main', modelSettings: {} };
  const turns: Array<{ resumed?: string; prompt: string; claimed?: string }> = [];
  const logged: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  let sessions = 0;
  const runtime = new WorkflowRuntime({ path: ':memory:', resolveRoot: async () => root, wakeMain: async () => {},
    log: { info: () => {}, warn: (event, fields) => { logged.push({ event, fields }); } },
    runner: { async start(spec: WorkerRunSpec) {
      await spec.validateBeforeRun();
      const behaviour = plan.shift() ?? 'drain';
      const turn: (typeof turns)[number] = { ...(spec.resume ? { resumed: spec.resume.id } : {}), prompt: spec.prompt };
      turns.push(turn);
      const call = (method: string, args: Record<string, unknown> = {}) => callWorkflow(method, { operationId: randomUUID(), ...args }, spec.env);
      const work = async () => {
        for (;;) {
          const grant = await call('claim_work') as { claimId: string; generation: number } | null;
          if (!grant) return;
          turn.claimed ??= grant.claimId;
          if (typeof behaviour !== 'string') throw new Error(behaviour.fail);
          await call('complete_work', { claimId: grant.claimId, generation: grant.generation, result: 'done' });
          if (behaviour === 'one') return;
        }
      };
      const done = work().then(() => undefined, (error: Error) => error.message);
      return { runId: randomUUID(), result: done.then(error => error ? 'failed' as const : 'completed' as const), stop: async () => {},
        waitForExit: async () => { await done; return true; }, stopReason: () => undefined,
        async *events() {
          yield { type: 'session' as const, nativeSessionId: spec.resume?.id ?? 'native#' + ++sessions };
          const error = await done;
          if (error) { yield { type: 'error' as const, message: error }; yield { type: 'done' as const, normal: false }; }
          else { yield { type: 'final_text' as const, text: 'queue drained' }; yield { type: 'done' as const, normal: true }; }
        } };
    } } });
  await runtime.start(); cleanup.push(() => runtime.close());
  const main = runtime.bindMain(root.scopeId, 'start'); cleanup.push(async () => main.release());
  const state = () => runtime.kernel.state(root.scopeId)!;
  await callWorkflow('run_script', { operationId: randomUUID(), goal: 'Drain a queue', plan: 'One member consumes the items.', maxAgents: 16, maxConcurrent: 2,
    script: 'const s = swarm("Claim and finish the queued work", {key:"crew", maxTurns:4, members:[{name:"w0",queue:"default"}]});'
      + `for (let i = 0; i < ${items}; i++) await enqueueWork({key:"item-"+i, title:"Item "+i, input:i});`
      + 'await closeWorkQueue({key:"closed"}); return await s;' }, main.env);
  const member = () => state().swarms![0]!.members[0]!;
  return { runtime, state, member, turns, logged };
}

describe('a member whose session cannot go on', () => {
  it.each([['is full', FULL, 'context'], ['holds a tool result without its call', ORPHAN, 'session']])('goes on in a new session with its claim when the session %s', async (_name, fail, failureKind) => {
    const h = await crew([{ fail }]);
    await vi.waitFor(async () => { await h.runtime.tick(); expect(h.state().script?.status).toBe('result_ready'); }, { timeout: 10_000 });
    // The second turn opened a new session instead of resuming the one that failed, and was told what that one left.
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]!.resumed).toBeUndefined();
    expect(h.turns[1]!.prompt).toContain('the workflow engine replaced the session that was "w0" before you, which could not go on');
    expect(h.turns[1]!.prompt).toMatch(/Item "item-\d", which it was at work on and had not finished: the claim is still yours/);
    // The claim of the failed turn went with the member: the same claim, and no failed attempt against its item.
    expect(h.turns[1]!.claimed).toBe(h.turns[0]!.claimed);
    expect(h.state().workQueue!.claims.filter(claim => claim.status !== 'completed')).toEqual([]);
    expect(h.state().workQueue!.items.map(item => [item.status, item.failures ?? 0])).toEqual([['completed', 0], ['completed', 0]]);
    expect(h.state().sessions.find(session => session.actorKey === 'w0')).toMatchObject({ generation: 2, nativeSessionId: 'native#2' });
    // Nobody was asked to see to it; it shows in the member's sessions and in one line of the log.
    expect(h.member()).toMatchObject({ sessions: 2 });
    expect(h.member().stopped).toBeUndefined();
    expect(h.member().autoRevived).toBeUndefined();
    expect(h.state().events.filter(event => event.kind === 'todo')).toEqual([]);
    expect(h.logged.filter(entry => entry.event === 'member-session-renewed')).toMatchObject([{ fields: { member: 'w0', failureKind } }]);
  }, 30_000);

  it('stops like any member that failed when the new session cannot go on either', async () => {
    // The new session fails as the old one did; its turn is retried there once, like any failed turn, and fails again.
    const h = await crew([{ fail: FULL }, { fail: FULL }, { fail: FULL }]);
    await vi.waitFor(async () => { await h.runtime.tick(); expect(h.member().stopped).toBe('failed'); }, { timeout: 10_000 });
    expect(h.turns.map(turn => turn.resumed)).toEqual([undefined, undefined, 'native#2']);
    expect(h.member()).toMatchObject({ sessions: 2, renewed: 1, autoRevived: 1 });
    expect(h.logged.filter(entry => entry.event === 'member-session-renewed')).toHaveLength(1);
    // The claims of the turns that were not followed by a new session went back to the queue as failed attempts.
    expect(h.state().workQueue!.claims.filter(claim => claim.status === 'active')).toEqual([]);
    await vi.waitFor(async () => { await h.runtime.tick(); expect(h.state().events.filter(event => event.kind === 'todo')).toMatchObject([{ summary: expect.stringMatching(/成员 w0 失败并已停止.*引擎已自动给它换过一次新会话/) }]); });
  }, 30_000);

  it('gives a member another new session once a turn has finished in the one it was given', async () => {
    // The first turn of the second session finishes the item it carried over and ends; the next turn fills that session too.
    const h = await crew([{ fail: FULL }, 'one', { fail: ORPHAN }, 'drain'], 3);
    await vi.waitFor(async () => { await h.runtime.tick(); expect(h.state().script?.status).toBe('result_ready'); }, { timeout: 10_000 });
    expect(h.turns.map(turn => turn.resumed)).toEqual([undefined, undefined, 'native#2', undefined]);
    expect(h.turns[3]!.claimed).toBe(h.turns[2]!.claimed);
    expect(h.member()).toMatchObject({ sessions: 3 });
    expect(h.member().stopped).toBeUndefined();
    expect(h.state().workQueue!.items.map(item => [item.status, item.failures ?? 0])).toEqual([['completed', 0], ['completed', 0], ['completed', 0]]);
    expect(h.logged.filter(entry => entry.event === 'member-session-renewed')).toHaveLength(2);
  }, 30_000);
});
