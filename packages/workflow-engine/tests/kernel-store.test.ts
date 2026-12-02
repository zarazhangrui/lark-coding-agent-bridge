import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emit, putText, readText, readWorkflowStates, replaceWorkflowState, WorkflowStore, type WorkflowStoreOptions } from '../src/engine/kernel-store';
import { SCRIPT_DEFINITION } from '../src/engine/script-contract';
import { availableWork } from '../src/engine/work-queue';
import type { BoardPost, StoredTask, WorkClaim, WorkflowData, WorkflowView, WorkflowWorkItem } from '../src/engine/types';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function file(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-store-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return join(directory, 'state.sqlite');
}

function open(path = ':memory:', options: WorkflowStoreOptions = {}): WorkflowStore {
  const store = new WorkflowStore(path, () => 1_000, options);
  cleanup.push(() => store.close());
  return store;
}

function childOf(workflowId: string, taskId: string): NonNullable<WorkflowData['parent']> {
  return { workflowId, taskId, rootWorkflowId: workflowId, depth: 1, key: 'k', digest: 'd', operationId: 'o', parentQueue: false, checkpoint: null };
}

function initial(id: string, scope = 'scope-' + id, parent?: WorkflowData['parent']): WorkflowData {
  return { workflowId: id, root: { scopeId: scope, profile: 'default', agentKind: 'codex', cwdRealpath: '/workspace',
    policyFingerprint: 'policy', catalogBinding: 'root', modelSettings: {} }, definition: structuredClone(SCRIPT_DEFINITION),
  definitionDigest: 'digest', goal: 'goal', stateVersion: 0, status: 'active', createdAt: 1, deadlineAt: 2,
  sessions: [], tasks: [], artifacts: [], events: [], ...(parent ? { parent } : {}) };
}

/** A workflow with a script, the way every operation that starts one creates it. */
function start(store: WorkflowStore, id: string, scope?: string, parent?: WorkflowData['parent']): WorkflowView {
  return store.transact(() => {
    const state = store.create(initial(id, scope, parent));
    emit(state, { type: 'script_set', script: { name: 'test', sourceRef: 'artifact:source', args: null, defaults: { agentKind: 'codex' },
      runId: 'run-1', revision: 0, status: 'running', maxCalls: 8, calls: [], logs: [] } });
    return state;
  });
}

function task(state: WorkflowView, taskId: string, prompt = 'prompt for ' + taskId): void {
  const created: StoredTask = { taskId, taskKey: taskId, requestDigest: taskId, sessionRef: 'session', objective: putText(state, prompt),
    inputRefs: [], status: 'queued', attempts: [], resultRefs: [] };
  emit(state, { type: 'task_created', task: created });
}

describe('event-sourced workflow store', () => {
  it('runs the suite with journal verification on', () => {
    expect(process.env.WORKFLOW_ENGINE_VERIFY).toBe('1');
  });

  it('rebuilds the same state from the journal after reopening', async () => {
    const path = await file();
    const first = new WorkflowStore(path, () => 1_000);
    const state = start(first, 'a');
    first.transact(() => { task(state, 't1'); emit(state, { type: 'script_logged', text: 'one' }); });
    first.transact(() => emit(state, { type: 'attempt_started', taskId: 't1', attempt: { attemptId: 'attempt-1', startedAt: 5, sessionGeneration: 1 } }));
    const before = JSON.parse(JSON.stringify(first.public(state)));
    // Drop the snapshot written on close: the journal alone has to be enough.
    first.close();
    const db = new Database(path); db.exec('DELETE FROM wf_snapshots'); db.close();
    const second = open(path);
    const reloaded = second.state('scope-a')!;
    expect(JSON.parse(JSON.stringify(second.public(reloaded)))).toEqual(before);
    expect(reloaded.stateVersion).toBe(3);
    expect(second.list().map(item => item.workflowId)).toEqual(['a']);
  });

  it('gives each transaction one version and records nothing for a transaction without events', () => {
    const store = open();
    const state = start(store, 'a');
    expect(state.stateVersion).toBe(1);
    const commits = vi.fn(); store.onCommit(commits);
    store.transact(() => { emit(state, { type: 'script_logged', text: 'one' }); emit(state, { type: 'script_logged', text: 'two' }); });
    expect(state.stateVersion).toBe(2);
    store.transact(() => state.script!.logs.length);
    expect(state.stateVersion).toBe(2);
    expect(commits).toHaveBeenCalledTimes(1);
    expect(store.db.prepare('SELECT version, type, cause FROM wf_events ORDER BY seq').all()).toEqual([
      { version: 1, type: 'workflow_created', cause: 'system' }, { version: 1, type: 'script_set', cause: 'system' },
      { version: 2, type: 'script_logged', cause: 'system' }, { version: 2, type: 'script_logged', cause: 'system' }]);
  });

  it('joins nested transactions and tags events with the outermost cause', () => {
    const store = open();
    const state = start(store, 'a');
    store.transact(() => {
      expect(store.transacting).toBe(true);
      store.transact(() => emit(state, { type: 'script_logged', text: 'inner' }), 'inner');
      emit(state, { type: 'script_logged', text: 'outer' });
    }, 'outer');
    expect(store.transacting).toBe(false);
    expect(state.stateVersion).toBe(2);
    expect(store.db.prepare("SELECT DISTINCT cause FROM wf_events WHERE type = 'script_logged'").all()).toEqual([{ cause: 'outer' }]);
  });

  it('rolls a failed transaction back: nothing is written and the next read reloads the journal', () => {
    const store = open();
    const state = start(store, 'a');
    const changes = vi.fn(); store.onChange('scope-a', changes);
    expect(() => store.transact(() => {
      emit(state, { type: 'script_logged', text: 'lost' });
      task(state, 'lost-task', 'a prompt that must not be stored');
      store.create(initial('lost-child', 'scope-a', childOf('a', 'lost-task')));
      store.commitOperation('scope-a', 'operation', 'digest', () => ({ ok: true }));
      throw new Error('late failure');
    })).toThrow('late failure');
    expect(changes).not.toHaveBeenCalled();
    expect(store.operation('scope-a', 'operation')).toBeUndefined();
    expect(store.byId('lost-child')).toBeUndefined();
    expect(store.db.prepare('SELECT count(*) AS count FROM wf_texts').get()).toEqual({ count: 0 });
    // The object that took the uncommitted changes is no longer the workflow's state.
    expect(() => store.transact(() => emit(state, { type: 'script_logged', text: 'stale' }))).toThrow('no longer live');
    const reloaded = store.state('scope-a')!;
    expect(reloaded).not.toBe(state);
    expect(reloaded).toMatchObject({ stateVersion: 1, tasks: [], script: { logs: [] } });
    expect(store.tree(reloaded).map(item => item.workflowId)).toEqual(['a']);
    store.transact(() => emit(reloaded, { type: 'script_logged', text: 'kept' }));
    expect(store.state('scope-a')!.script!.logs).toEqual(['kept']);
  });

  it('refuses changes outside a transaction and to states it does not own', () => {
    const store = open();
    const state = start(store, 'a');
    expect(() => emit(state, { type: 'script_logged', text: 'x' })).toThrow('require a transaction');
    expect(() => putText(state, 'x')).toThrow('require a transaction');
    expect(() => store.transact(() => emit(store.public(state) as unknown as WorkflowView, { type: 'script_logged', text: 'x' }))).toThrow('Not a live workflow state');
  });

  it('commits an operation record with its events and reports the version of that commit', () => {
    const store = open();
    const state = start(store, 'a');
    const response = store.transact(() => {
      emit(state, { type: 'script_logged', text: 'one' });
      return store.commitOperation('scope-a', 'operation', 'digest', () => ({ stateVersion: state.stateVersion }));
    });
    expect(response).toEqual({ stateVersion: 2 });
    expect(store.operation('scope-a', 'operation')).toEqual({ digest: 'digest', response: '{"stateVersion":2}' });
  });

  it('applies the policy to every changed workflow before the commit', () => {
    const store = open(':memory:', { policy: state => { if (state.script && !state.script.phase) emit(state, { type: 'script_phase_set', phase: 'by policy' }); } });
    const state = start(store, 'a');
    expect(state).toMatchObject({ stateVersion: 1, script: { phase: 'by policy' } });
    expect(store.db.prepare('SELECT type, version FROM wf_events ORDER BY seq').all().at(-1)).toEqual({ type: 'script_phase_set', version: 1 });
  });

  it('snapshots after the configured number of events and replays only the tail', async () => {
    const path = await file();
    const first = new WorkflowStore(path, () => 1_000, { snapshotEvery: 5 });
    const state = start(first, 'a');
    for (let index = 0; index < 11; index++) first.transact(() => emit(state, { type: 'script_logged', text: 'log ' + index }));
    const before = JSON.parse(JSON.stringify(first.public(state)));
    const snapshot = first.db.prepare('SELECT seq FROM wf_snapshots').get() as { seq: number };
    expect(snapshot.seq).toBeGreaterThanOrEqual(10);
    expect(snapshot.seq).toBeLessThan(13);
    // Kill without the snapshot a clean close writes, then drop what the snapshot covers.
    first.db.prepare('DELETE FROM wf_events WHERE seq <= ?').run(snapshot.seq);
    first.db.close();
    const second = new WorkflowStore(path, () => 1_000, { readonly: true });
    cleanup.push(() => second.close());
    expect(JSON.parse(JSON.stringify(second.public(second.state('scope-a')!)))).toEqual(before);
  });

  it('writes a snapshot of every changed workflow on close', async () => {
    const path = await file();
    const store = new WorkflowStore(path, () => 1_000);
    const state = start(store, 'a');
    store.transact(() => emit(state, { type: 'script_logged', text: 'one' }));
    store.close(); store.close();
    const db = new Database(path, { readonly: true });
    try { expect(db.prepare('SELECT workflow_id, seq FROM wf_snapshots').all()).toEqual([{ workflow_id: 'a', seq: 3 }]); }
    finally { db.close(); }
  });

  it('notifies watchers after the commit, by topic, once per transaction', () => {
    const store = open();
    const state = start(store, 'a');
    const other = start(store, 'b');
    const seen: string[] = [];
    const stops = [
      store.watch('a', ['task:t1'], () => seen.push('t1:' + state.tasks.length)),
      store.watch('a', ['task:t2', 'lifecycle'], () => seen.push('t2-or-lifecycle')),
      store.watch('b', ['lifecycle'], () => seen.push('b')),
      store.onChange('scope-a', () => seen.push('scope-a')),
    ];
    store.transact(() => { task(state, 't1'); emit(state, { type: 'attempt_started', taskId: 't1', attempt: { attemptId: 'x', startedAt: 1, sessionGeneration: 1 } }); });
    expect(seen).toEqual(['t1:1', 'scope-a']);
    seen.length = 0;
    store.transact(() => emit(state, { type: 'script_logged', text: 'not a lifecycle change' }));
    expect(seen).toEqual(['scope-a']);
    seen.length = 0;
    store.transact(() => { emit(state, { type: 'workflow_paused' }); emit(other, { type: 'workflow_paused' }); });
    expect(seen).toEqual(['t2-or-lifecycle', 'b', 'scope-a']);
    seen.length = 0;
    for (const stop of stops) stop();
    store.transact(() => emit(state, { type: 'workflow_cancelled' }));
    expect(seen).toEqual([]);
  });

  it('delivers a commit to every listener even when one of them fails', () => {
    const store = open();
    const state = start(store, 'a');
    const later = vi.fn();
    store.onChange('scope-a', () => { throw new Error('listener failed'); });
    store.onCommit(later);
    expect(() => store.transact(() => emit(state, { type: 'script_logged', text: 'one' }))).toThrow('listener failed');
    expect(later).toHaveBeenCalledTimes(1);
    expect(store.state('scope-a')!.script!.logs).toEqual(['one']);
  });

  it('hands listener failures to the configured handler instead of the committer', () => {
    const failures: unknown[] = [];
    const store = open(':memory:', { listenerFailed: error => failures.push(error) });
    const state = start(store, 'a');
    store.watch('a', ['lifecycle'], () => { throw new Error('watcher failed'); });
    store.transact(() => emit(state, { type: 'workflow_paused' }));
    expect(failures).toEqual([new Error('watcher failed')]);
    expect(state.status).toBe('paused');
  });

  it('discards a state its reducer failed on, even when the caller swallows the error', async () => {
    const path = await file();
    const store = open(path);
    const state = start(store, 'a');
    // A checkpoint for an agent that does not exist fails after the reducer has already recorded it.
    const orphan = { type: 'checkpoint_saved' as const, checkpoint: { ref: 'c1', agentId: 'missing', version: 1, turnId: 't', state: null, createdAt: 1, sessionGeneration: 1 } };
    expect(() => store.transact(() => {
      try { emit(state, orphan); } catch { /* swallowed, as a caller with its own error handling might */ }
      emit(state, { type: 'script_logged', text: 'after the failure' });
    })).toThrow(TypeError);
    const reloaded = store.state('scope-a')!;
    expect(reloaded).not.toBe(state);
    expect(reloaded.checkpoints ?? []).toEqual([]);
    expect(reloaded.script!.logs).toEqual([]);
    expect(store.db.prepare('SELECT count(*) AS count FROM wf_events').get()).toEqual({ count: 2 });
  });

  it('frees the scope when its root finishes and keeps finished workflows readable within a bound', async () => {
    const path = await file();
    const store = open(path, { retainFinished: 2 });
    const states = ['a', 'b', 'c', 'd'].map(id => start(store, id, 'shared-' + id));
    expect(() => store.transact(() => store.create(initial('duplicate', 'shared-a')))).toThrow('already has an unfinished workflow');
    expect(store.state('shared-a')).toBe(states[0]);
    for (const state of states) store.transact(() => emit(state, { type: 'workflow_cancelled' }));
    expect(store.list()).toEqual([]);
    expect(store.state('shared-a')).toBeUndefined();
    expect(store.latest('shared-a')?.workflowId).toBe('a');
    // The two oldest were dropped from memory; reading one loads it again and it cannot be changed through the old object.
    const reloaded = store.state('shared-a', 'a')!;
    expect(reloaded).not.toBe(states[0]);
    expect(reloaded.status).toBe('cancelled');
    expect(() => store.transact(() => emit(states[0]!, { type: 'script_logged', text: 'x' }))).toThrow('no longer live');
    expect(store.state('shared-d', 'd')).toBe(states[3]);
    start(store, 'next', 'shared-a');
    expect(store.state('shared-a')!.workflowId).toBe('next');
  });

  it('lists a tree with children created in the open transaction', () => {
    const store = open();
    const root = start(store, 'root', 'scope');
    store.transact(() => {
      const child = store.create(initial('child', 'scope', childOf('root', 't')));
      expect(store.tree(root).map(item => item.workflowId)).toEqual(['root', 'child']);
      expect(store.descendants(root)).toEqual([child]);
      expect(store.descendants(root, 'another-task')).toEqual([]);
    });
    expect(store.state('scope')!.workflowId).toBe('root');
    expect(store.tree(store.byId('child')!).map(item => item.workflowId)).toEqual(['root', 'child']);
  });

  it('hands out detached copies in the public shape and loads texts on first read', async () => {
    const path = await file();
    const store = open(path);
    const state = start(store, 'a');
    store.transact(() => {
      task(state, 't1', 'the full prompt');
      emit(state, { type: 'artifact_added', artifact: { ref: 'artifact:1', kind: 'report', ...putText(state, 'report body'), createdAt: 1 } });
    });
    expect(state.tasks[0]!.objective).toEqual({ digest: expect.any(String), chars: 15 });
    expect(readText(state, state.artifacts[0]!)).toBe('report body');
    const copy = store.public(state);
    expect(copy.tasks[0]!.objective).toBe('the full prompt');
    expect(copy.artifacts[0]).toMatchObject({ ref: 'artifact:1', text: 'report body', chars: 11 });
    copy.status = 'cancelled'; copy.tasks.length = 0;
    expect(state).toMatchObject({ status: 'active', tasks: [{ taskId: 't1' }] });
    expect(() => store.text('missing')).toThrow('Stored text not found');
    // Identical texts are stored once.
    store.transact(() => task(state, 't2', 'the full prompt'));
    expect(store.db.prepare('SELECT count(*) AS count FROM wf_texts').get()).toEqual({ count: 2 });
  });

  it('gives a workspace host the slice it reads, not a copy of the whole state', async () => {
    const path = await file();
    const store = open(path);
    const state = start(store, 'view');
    store.transact(() => {
      task(state, 't1', 'the full prompt');
      emit(state, { type: 'artifact_added', artifact: { ref: 'artifact:1', kind: 'report', ...putText(state, 'report body'), createdAt: 1 } });
    });
    // The board is state the host never reads; a workspace call must not carry it (or a swarm) along.
    store.transact(() => {
      for (const seq of [1, 2, 3]) emit(state, { type: 'board_posted', post: { seq, id: 'p' + seq, author: 'main', to: [], text: 'post ' + seq, createdAt: 1 }, deliveries: [] });
    });
    const live = store.state('scope-view')!;
    const view = store.workspaceView(live);
    for (const key of ['board', 'swarms', 'definition', 'events', 'sessions', 'mailbox', 'workQueue']) expect(view).not.toHaveProperty(key);
    expect(view).toMatchObject({ workflowId: 'view', deadlineAt: 2, root: live.root });
    expect(view.script?.calls).toEqual([]);
    expect(view.tasks).toMatchObject([{ taskId: 't1', status: 'queued', resultRefs: [] }]);
    expect(view.artifacts[0]!.ref).toBe('artifact:1');
    // The text is still readable, loaded on first access like the public shape's.
    expect(view.artifacts[0]!.text).toBe('report body');
    // Nothing is detached twice: the task view is a copy the host may keep, the artifacts keep the store's.
    expect(view.tasks[0]).not.toBe(live.tasks[0]);
  });

  it('amends the archived entry of a post that is resolved after it left the state', async () => {
    const path = await file();
    const first = new WorkflowStore(path, () => 1_000);
    const state = start(first, 'board');
    const post = (seq: number): BoardPost => ({ seq, id: 'post-' + seq, author: 'main', to: [], text: 'finding ' + seq, createdAt: seq });
    const resolved = { at: 9, note: 'settled by the third', see: 3 };
    const seqs = (posts: unknown[]) => (posts as BoardPost[]).map(found => found.seq);
    first.transact(() => { for (const seq of [1, 2, 3]) emit(state, { type: 'board_posted', post: post(seq), deliveries: [] }); });
    // Archived and resolved in one transaction: its reads see each entry once, as last staged.
    first.transact(() => {
      emit(state, { type: 'records_archived', kind: 'post', ids: ['1', '2'] });
      emit(state, { type: 'board_post_resolved', seq: 1, postId: 'post-1', topic: 'general', resolved });
      const archive = first.archive('board');
      expect(archive.range('post', { after: 0, upTo: 2, limit: 10 })).toEqual([{ ...post(1), resolved }, post(2)]);
      expect(seqs(archive.search('post', ['finding'], 10))).toEqual([2, 1]);
      expect(archive.record('post', { id: '1' })).toEqual({ ...post(1), resolved });
    });
    expect(state.board).toMatchObject({ posts: [post(3)], topics: { general: { posts: 3, resolved: 1 } } });
    expect(state.archivedRecords).toEqual({ post: 2 });
    // A stored entry is replaced by its amendment for the transaction that makes it, and in place for later ones.
    first.transact(() => {
      emit(state, { type: 'board_post_resolved', seq: 2, postId: 'post-2', topic: 'general', resolved });
      expect(first.archive('board').range('post', { after: 0, upTo: 2, limit: 10, desc: true })).toEqual([{ ...post(2), resolved }, { ...post(1), resolved }]);
      expect(seqs(first.archive('board').search('post', ['settled'], 10))).toEqual([2, 1]);
    });
    expect(seqs(first.archive('board').search('post', ['settled'], 10))).toEqual([2, 1]);
    // Reopening a post takes the mark off its entry; one that is still in the state carries it there.
    first.transact(() => {
      emit(state, { type: 'board_post_resolved', seq: 1, postId: 'post-1', topic: 'general' });
      emit(state, { type: 'board_post_resolved', seq: 3, postId: 'post-3', topic: 'general', resolved: { at: 10, from: 'agent-1' } });
    });
    const before = JSON.parse(JSON.stringify(first.public(first.state('scope-board')!)));
    expect(before.board).toEqual({ posts: [{ ...post(3), resolved: { at: 10, from: 'agent-1' } }], topics: { general: { posts: 3, recent: [1, 2, 3], resolved: 2 } } });
    first.close();

    // The journal rebuilds the state; the archive holds the entries as last amended.
    const db = new Database(path); db.exec('DELETE FROM wf_snapshots');
    expect(db.prepare("SELECT count(*) AS rows FROM wf_archive WHERE kind = 'post'").get()).toEqual({ rows: 2 });
    db.close();
    const second = open(path);
    expect(JSON.parse(JSON.stringify(second.public(second.state('scope-board')!)))).toEqual(before);
    expect(second.archive('board').range('post', { after: 0, upTo: 2, limit: 10 })).toEqual([post(1), { ...post(2), resolved }]);
  });

  it('detects a state change that bypassed the journal', () => {
    const store = open();
    const state = start(store, 'a');
    expect(() => store.transact(() => {
      (state as WorkflowData).goal = 'changed without an event';
      emit(state, { type: 'script_logged', text: 'one' });
    })).toThrow('diverged from its journal in: goal');
    // The journal wins: the next read is rebuilt from it.
    expect(store.state('scope-a')).toMatchObject({ goal: 'goal', script: { logs: ['one'] } });
  });

  it('reads and replaces workflows in a store file no kernel has open', async () => {
    const path = await file();
    expect(() => readWorkflowStates(path)).toThrow();
    const store = new WorkflowStore(path, () => 1_000);
    const state = start(store, 'a');
    store.transact(() => task(state, 't1', 'original prompt'));
    store.close();
    const [persisted] = readWorkflowStates(path);
    expect(persisted).toMatchObject({ workflowId: 'a', stateVersion: 2, tasks: [{ objective: 'original prompt' }] });
    persisted!.tasks[0]!.objective = 'replaced prompt'; persisted!.goal = 'replaced goal';
    replaceWorkflowState(path, persisted!);
    replaceWorkflowState(path, { ...persisted!, workflowId: 'b', root: { ...persisted!.root, scopeId: 'scope-b' } });
    expect(readWorkflowStates(path)).toMatchObject([
      { workflowId: 'a', stateVersion: 2, goal: 'replaced goal', tasks: [{ objective: 'replaced prompt' }] },
      { workflowId: 'b', stateVersion: 2, goal: 'replaced goal' }]);
  });

  it('indexes a finished workflow again when a replacement reopens it', () => {
    const store = open();
    const state = start(store, 'a');
    store.transact(() => emit(state, { type: 'workflow_cancelled' }));
    expect(store.state('scope-a')).toBeUndefined();
    const reopened = { ...store.public(store.byId('a')!), status: 'active' as const };
    store.transact(() => store.replace(reopened));
    expect(store.state('scope-a')).toMatchObject({ workflowId: 'a', status: 'active', stateVersion: reopened.stateVersion });
    expect(store.list().map(item => item.workflowId)).toEqual(['a']);
    expect(() => store.transact(() => store.create(initial('second', 'scope-a')))).toThrow('already has an unfinished workflow');
  });

  it('ignores the workflows table of the store it replaced', async () => {
    const path = await file();
    const legacy = new Database(path);
    legacy.exec('CREATE TABLE workflows (id TEXT PRIMARY KEY, scope TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL)');
    legacy.prepare('INSERT INTO workflows VALUES (?, ?, ?, ?)').run('old', 'scope', 'paused', '{}');
    legacy.close();
    const store = open(path);
    expect(store.legacyUnfinished()).toBe(1);
    expect(store.list()).toEqual([]);
    expect(open().legacyUnfinished()).toBe(0);
  });
});

describe('background WAL checkpoints', () => {
  it('moves journal pages into the database file from another thread and stops checkpointing inside commits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workflow-checkpoint-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    const path = join(directory, 'state.sqlite');
    const failed = vi.fn();
    const store = new WorkflowStore(path, Date.now, { backgroundCheckpoint: true, checkpointFailed: failed });
    cleanup.push(() => store.close());
    // Nothing has been checkpointed yet: the tables exist only in the WAL.
    const before = statSync(path).size;
    await vi.waitFor(() => expect(store.db.pragma('wal_autocheckpoint', { simple: true })).toBe(0), { timeout: 10_000 });
    store.writeHeartbeat(1);
    await vi.waitFor(() => expect(statSync(path).size).toBeGreaterThan(before), { timeout: 10_000, interval: 100 });
    expect(failed).not.toHaveBeenCalled();
    expect(store.heartbeat()).toBe(1);
  });

  it('keeps checkpointing inside commits unless asked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workflow-checkpoint-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    const store = new WorkflowStore(join(directory, 'state.sqlite'), Date.now);
    cleanup.push(() => store.close());
    expect(store.db.pragma('wal_autocheckpoint', { simple: true })).toBe(1000);
  });
});

describe('page cache', () => {
  it('keeps far more of the file in memory than the library would, on the connection that writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workflow-page-cache-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    const path = join(directory, 'state.sqlite');
    const store = new WorkflowStore(path, Date.now);
    cleanup.push(() => store.close());
    // A reader beside it (the dashboard) is another process and keeps the default.
    const reader = new WorkflowStore(path, Date.now, { readonly: true });
    cleanup.push(() => reader.close());
    const usual = reader.db.pragma('cache_size', { simple: true }) as number;
    // Negative: a size in KiB rather than a number of pages.
    expect(usual).toBeLessThan(0);
    expect(store.db.pragma('cache_size', { simple: true })).toBeLessThanOrEqual(usual * 8);
  });
});

describe('archived records read by ID or key', () => {
  const item = (key: string, status: WorkflowWorkItem['status'] = 'completed', more: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem => ({ id: 'id-' + key, key, digest: 'd',
    title: 'item ' + key, input: null, resources: [], maxAttempts: 3, generation: 0, status, progress: { version: 0, state: null }, createdAt: 1, updatedAt: 1, ...more });
  /** Counts the reads the store makes of single archived records. */
  function counting(store: WorkflowStore): () => number {
    const prepare = store.db.prepare.bind(store.db); let reads = 0;
    vi.spyOn(store.db, 'prepare').mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith('SELECT data FROM wf_archive')) return statement;
      const get = statement.get.bind(statement);
      statement.get = ((...values: unknown[]) => { reads++; return get(...values); }) as typeof statement.get;
      return statement;
    }) as typeof store.db.prepare);
    return () => reads;
  }
  function queue(store: WorkflowStore, keys: string[]): WorkflowView {
    const state = start(store, 'queue');
    store.transact(() => {
      emit(state, { type: 'work_queue_opened', name: 'default' });
      for (const key of keys) emit(state, { type: 'work_enqueued', item: item(key) });
    });
    return state;
  }

  it('reads a record once, and again only after the archive was written for it', async () => {
    const store = open(await file()), reads = counting(store), state = queue(store, ['a', 'b']);
    store.transact(() => emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-a'] }));
    const archive = store.archive('queue');
    for (let pass = 0; pass < 5; pass++) {
      expect(archive.record('workItem', { key: 'a' })).toMatchObject({ id: 'id-a', status: 'completed' });
      expect(archive.record('workItem', { id: 'id-a' })).toMatchObject({ key: 'a' });
      // That the archive has no such record is kept the same way.
      expect(archive.record('workItem', { key: 'b' })).toBeUndefined();
    }
    expect(reads()).toBe(3);
    // Each read hands out a record of its own: a caller that changes one changes nothing for the next.
    (archive.record('workItem', { key: 'a' }) as WorkflowWorkItem).status = 'failed';
    expect(archive.record('workItem', { key: 'a' })).toMatchObject({ status: 'completed' });
    // The record that was missing arrives: staged, it is read from the transaction, and stored, from the archive again.
    store.transact(() => {
      emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-b'] });
      expect(archive.record('workItem', { key: 'b' })).toMatchObject({ id: 'id-b' });
    });
    expect(archive.record('workItem', { key: 'b' })).toMatchObject({ id: 'id-b' });
    expect(archive.record('workItem', { key: 'b' })).toMatchObject({ id: 'id-b' });
    expect(reads()).toBe(4);
    expect(archive.record('workItem', { key: 'a' })).toMatchObject({ id: 'id-a' });
    expect(reads()).toBe(4);
  });

  it('looks up the prerequisites of the items that could be handed out, and each of them once', async () => {
    const store = open(await file()), reads = counting(store), state = queue(store, ['done']);
    store.transact(() => {
      emit(state, { type: 'work_enqueued', item: item('free', 'pending', { dependsOn: ['done'] }) });
      emit(state, { type: 'work_enqueued', item: item('taken', 'claimed', { dependsOn: ['done'] }) });
      emit(state, { type: 'work_enqueued', item: item('spent', 'pending', { dependsOn: ['done'], failures: 3 }) });
      emit(state, { type: 'work_enqueued', item: item('waiting', 'pending', { dependsOn: ['free'] }) });
      emit(state, { type: 'work_enqueued', item: item('lost', 'pending', { dependsOn: ['never-made'] }) });
      emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-done'] });
    });
    for (let pass = 0; pass < 4; pass++) expect(availableWork(state).map(found => found.key)).toEqual(['free']);
    // `done` and `never-made`: the archive is asked about each once, however many items and passes name them.
    expect(reads()).toBe(2);
  });

  it('reads an amended post again', async () => {
    const store = open(await file()), reads = counting(store), state = start(store, 'board');
    const post = (seq: number): BoardPost => ({ seq, id: 'post-' + seq, author: 'main', to: [], text: 'finding ' + seq, createdAt: seq });
    store.transact(() => { for (const seq of [1, 2]) emit(state, { type: 'board_posted', post: post(seq), deliveries: [] }); });
    store.transact(() => emit(state, { type: 'records_archived', kind: 'post', ids: ['1'] }));
    const archive = store.archive('board');
    expect(archive.record('post', { id: '1' })).toEqual(post(1));
    expect(archive.record('post', { id: '1' })).toEqual(post(1));
    const resolved = { at: 9, note: 'settled' };
    // The amendment itself reads the entry it rewrites; that read is answered from what was kept.
    store.transact(() => emit(state, { type: 'board_post_resolved', seq: 1, postId: 'post-1', topic: 'general', resolved }));
    expect(reads()).toBe(1);
    expect(archive.record('post', { id: '1' })).toEqual({ ...post(1), resolved });
    expect(archive.record('post', { id: '1' })).toEqual({ ...post(1), resolved });
    expect(reads()).toBe(2);
  });

  it('keeps nothing in a store that only reads: another process writes its archive', async () => {
    const path = await file(), store = open(path), state = queue(store, ['a', 'b']);
    store.transact(() => emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-a'] }));
    const reader = open(path, { readonly: true });
    expect(reader.archive('queue').record('workItem', { key: 'b' })).toBeUndefined();
    store.transact(() => emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-b'] }));
    expect(reader.archive('queue').record('workItem', { key: 'b' })).toMatchObject({ id: 'id-b' });
  });

  it('bounds what it keeps by size, oldest first', async () => {
    const store = open(await file()), reads = counting(store), state = queue(store, ['a']);
    store.transact(() => emit(state, { type: 'records_archived', kind: 'workItem', ids: ['id-a'] }));
    const archive = store.archive('queue'), long = 'k'.repeat(1_000_000);
    expect(archive.record('workItem', { key: 'a' })).toBeDefined();
    // Sixteen names of a million characters each, none of them in the archive, push the first record out.
    for (let n = 0; n < 16; n++) expect(archive.record('workItem', { key: long + n })).toBeUndefined();
    expect(reads()).toBe(17);
    expect(archive.record('workItem', { key: 'a' })).toBeDefined();
    expect(reads()).toBe(18);
  });
});

describe('WAL file size', () => {
  it('cuts the file back after a backlog has been checkpointed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workflow-wal-size-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    const path = join(directory, 'state.sqlite');
    const store = new WorkflowStore(path, Date.now);
    cleanup.push(() => store.close());
    const limit = store.db.pragma('journal_size_limit', { simple: true }) as number;
    expect(limit).toBeGreaterThan(0);
    // A backlog larger than the limit, as a checkpoint that cannot keep up leaves behind.
    store.db.pragma('wal_autocheckpoint = 0');
    store.db.pragma('journal_size_limit = 65536');
    const insert = store.db.prepare('INSERT OR REPLACE INTO wf_texts (digest, text) VALUES (?, ?)');
    for (let index = 0; index < 64; index++) insert.run('backlog-' + index, 'x'.repeat(16_000));
    expect(statSync(path + '-wal').size).toBeGreaterThan(500_000);
    store.db.pragma('wal_checkpoint(PASSIVE)');
    store.writeHeartbeat(1);
    expect(statSync(path + '-wal').size).toBeLessThanOrEqual(65536);
    expect(store.heartbeat()).toBe(1);
  });
});

describe('commit durability', () => {
  it('syncs the commit that creates a workflow', async () => {
    const store = open(await file());
    const modes: unknown[] = [];
    store.beforeCommit = () => modes.push(store.db.pragma('synchronous', { simple: true }));
    start(store, 'wf');
    expect(modes).toEqual([2]);
  });

  it('syncs only the commits whose loss replaying cannot cheaply reproduce', async () => {
    const store = open(await file());
    const state = start(store, 'wf');
    const modes: unknown[] = [];
    // Read from inside the commit: the setting is already raised for a durable transaction, and not for others.
    store.beforeCommit = () => modes.push(store.db.pragma('synchronous', { simple: true }));
    expect(store.db.pragma('synchronous', { simple: true })).toBe(1);
    store.transact(() => emit(state, { type: 'script_phase_set', phase: 'working' }));
    store.transact(() => emit(state, { type: 'workflow_completed' }));
    expect(modes).toEqual([1, 2]);
    // Back to NORMAL once the commit is over.
    expect(store.db.pragma('synchronous', { simple: true })).toBe(1);
  });

  it('syncs a transaction that mixes a durable event with bookkeeping ones', async () => {
    const store = open(await file());
    const state = start(store, 'wf');
    const modes: unknown[] = [];
    store.beforeCommit = () => modes.push(store.db.pragma('synchronous', { simple: true }));
    store.transact(() => emit(state, { type: 'script_phase_set', phase: 'preparing' }));
    store.transact(() => {
      emit(state, { type: 'script_phase_set', phase: 'verifying' });
      emit(state, { type: 'workflow_completed' });
    });
    expect(modes).toEqual([1, 2]);
  });

  it('lowers the setting again when a durable commit fails', async () => {
    const store = open(await file());
    const state = start(store, 'wf');
    store.beforeCommit = () => { throw new Error('boom'); };
    expect(() => store.transact(() => emit(state, { type: 'workflow_completed' }))).toThrow('boom');
    expect(store.db.pragma('synchronous', { simple: true })).toBe(1);
  });
});

describe('claim lease heartbeats', () => {
  const item = (id: string): WorkflowWorkItem => ({ id, key: id, digest: 'd', title: 'item', input: null, resources: [], maxAttempts: 3,
    generation: 0, status: 'pending', progress: { version: 0, state: null }, createdAt: 1, updatedAt: 1 });
  const claim = (itemId: string): WorkClaim => ({ id: 'claim-1', itemId, agentId: 'agent-1', taskId: 'task-1', attemptId: 'attempt-1',
    generation: 1, leaseUntil: 5_000, status: 'active', createdAt: 1 });

  function queued(store: WorkflowStore, id = 'wf'): WorkflowView {
    const state = start(store, id);
    store.transact(() => {
      emit(state, { type: 'work_queue_opened', name: 'default' });
      emit(state, { type: 'work_enqueued', item: item('item-1') });
      emit(state, { type: 'work_claimed', claim: claim('item-1') });
    });
    return state;
  }

  it('keeps a renewal out of the journal and out of the state version', async () => {
    const store = open(await file());
    const state = queued(store);
    const version = state.stateVersion;
    store.transact(() => emit(state, { type: 'claim_renewed', claimId: 'claim-1', leaseUntil: 9_000 }));
    expect(state.workQueue!.claims[0]!.leaseUntil).toBe(9_000);
    expect(state.stateVersion).toBe(version);
    expect(store.db.prepare("SELECT count(*) AS n FROM wf_events WHERE type = 'claim_renewed'").get()).toEqual({ n: 0 });
    expect(store.db.prepare('SELECT workflow_id, claim_id, lease_until FROM wf_leases').all())
      .toEqual([{ workflow_id: 'wf', claim_id: 'claim-1', lease_until: 9_000 }]);
    // The next journaled change still passes verification: the rebuilt state carries the same lease.
    store.transact(() => emit(state, { type: 'script_phase_set', phase: 'after-renewal' }));
    expect(state.stateVersion).toBe(version + 1);
  });

  it('replays the renewed lease over the journal after reopening', async () => {
    const path = await file();
    const first = new WorkflowStore(path, () => 1_000);
    const state = queued(first);
    first.transact(() => emit(state, { type: 'claim_renewed', claimId: 'claim-1', leaseUntil: 9_000 }));
    first.close();
    const db = new Database(path); db.exec('DELETE FROM wf_snapshots'); db.close();
    const second = open(path);
    expect(second.state('scope-wf')!.workQueue!.claims[0]!.leaseUntil).toBe(9_000);
  });

  it('keeps the row after the claim ends, so the end of the claim still verifies', async () => {
    const store = open(await file());
    const state = queued(store);
    store.transact(() => emit(state, { type: 'claim_renewed', claimId: 'claim-1', leaseUntil: 9_000 }));
    // Ending the claim is journaled; verification replays the journal and must see the renewed lease still.
    store.transact(() => emit(state, { type: 'claim_ended', claimId: 'claim-1', status: 'cancelled', reason: 'done', retry: false, at: 2 }));
    expect(store.db.prepare('SELECT count(*) AS n FROM wf_leases').get()).toEqual({ n: 1 });
  });
});

describe('snapshot writes', () => {
  it('keeps the events and the snapshot due when a snapshot cannot be written', async () => {
    const failed = vi.fn();
    const store = open(await file(), { snapshotEvery: 1, snapshotFailed: failed });
    const state = start(store, 'wf');
    store.db.exec("CREATE TRIGGER no_snapshot BEFORE INSERT ON wf_snapshots BEGIN SELECT RAISE(ABORT, 'no snapshot'); END");
    const seq = () => (store.db.prepare('SELECT seq FROM wf_snapshots').get() as { seq: number }).seq;
    const before = seq();
    store.transact(() => emit(state, { type: 'script_logged', text: 'one' }));
    expect(failed).toHaveBeenCalled();
    // The operation stands: its events are committed and readable, and the snapshot simply did not advance.
    expect(store.state('scope-wf')!.script!.logs).toEqual(['one']);
    expect(store.db.prepare("SELECT count(*) AS n FROM wf_events WHERE type = 'script_logged'").get()).toEqual({ n: 1 });
    expect(seq()).toBe(before);
    // Once the cause is gone the next commit writes the snapshot it still owes.
    store.db.exec('DROP TRIGGER no_snapshot');
    store.transact(() => emit(state, { type: 'script_logged', text: 'two' }));
    expect(seq()).toBeGreaterThan(before);
  });
});
