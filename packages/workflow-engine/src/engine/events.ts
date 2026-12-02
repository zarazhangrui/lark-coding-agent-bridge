import type {
  DirectMessage, AgentCheckpoint, BoardPost, DurableAgent, MailboxMessage, MainWake, MailboxReceipt, OpenAsk, PostResolution, SessionBinding, StoredArtifact, StoredTask, SwarmMember, TurnAttempt, WorkClaim,
  WorkerExecutionSelection, WorkflowData, WorkflowEvent, WorkflowScript, WorkflowStopReason, WorkflowSwarm, WorkflowTodo, WorkflowWait, WorkflowWorkItem, WorkLandingReturn,
} from './types';
import type { RecordKind } from './records';

type Operation = { key: string; digest: string; response: unknown };

/**
 * Everything that can happen to a workflow. The journal of these events is the only durable record of a workflow;
 * its state is what evolve() (evolve.ts) derives from them. Events carry the values the kernel decided — clocks and
 * generated IDs included — so that replaying them never consults anything but the event itself.
 *
 * An event's meaning is fixed once it has been written: change behaviour by adding an event, not by reinterpreting one.
 */
export type DomainEvent =
  // Workflow lifecycle
  | { type: 'workflow_created'; state: WorkflowData }
  /** Repair and test tooling only: overwrites the whole state (see replaceWorkflowState). */
  | { type: 'workflow_replaced'; state: WorkflowData }
  | { type: 'workflow_paused' }
  | { type: 'workflow_cancelled' }
  | { type: 'workflow_cancel_requested' }
  | { type: 'workflow_completed' }
  | { type: 'binding_invalidated' }
  | { type: 'workflow_interrupted'; restart?: { since: number; resume: boolean } }
  | { type: 'restart_resume_disabled' }
  | { type: 'clock_resumed'; deadlineAt: number }
  | { type: 'deadline_extended'; deadlineAt: number }
  | { type: 'concurrency_changed'; maxConcurrentWorkers: number }
  | { type: 'charter_set'; text: string; by: string; at: number }
  | { type: 'status_set'; by: string; text: string; at: number }
  /** The to-do table brought in step with the situations that hold: entries added or changed, and the IDs that left. */
  | { type: 'todos_updated'; upsert?: WorkflowTodo[]; remove?: number[]; at: number }
  /** The main agent's wake-up as it stands after being set, rearmed or cancelled. */
  | { type: 'main_wake_set'; wake?: MainWake }
  | { type: 'artifact_added'; artifact: StoredArtifact }
  | { type: 'notice_raised'; notice: WorkflowEvent }
  | { type: 'notices_acknowledged'; ids: string[]; at: number }
  | { type: 'notices_notified'; ids: string[]; at: number }
  // Script run
  | { type: 'script_set'; script: WorkflowScript }
  | { type: 'script_started' }
  /** A new run of the script; `counted` is false for the automatic replay after a restart. */
  | { type: 'script_replayed'; runId: string; counted: boolean; planRef?: string; sourceRef?: string; args?: { value: unknown }; defaults?: WorkerExecutionSelection }
  | { type: 'script_call_recorded'; call: { key: string; taskId: string; cached: boolean } }
  /** A call answered by an archived task: counted, and recorded in the archive rather than in the state. */
  | { type: 'script_call_archived'; call: { key: string; taskId: string; agentId?: string } }
  | { type: 'script_key_recorded'; list: 'mailboxCalls' | 'workCalls' | 'controlCalls' | 'workspaceCalls'; key: string }
  | { type: 'workspace_key_reserved'; key: string }
  | { type: 'control_operation_recorded'; operation: { key: string; digest: string; taskId: string } }
  | { type: 'script_phase_set'; phase: string }
  | { type: 'script_writes_set'; paths: string[] }
  | { type: 'script_logged'; text: string }
  | { type: 'script_succeeded'; resultRef: string }
  | { type: 'script_failed'; error: string; stopReason?: 'deadline' }
  // Sessions, tasks and their attempts
  | { type: 'session_created'; session: SessionBinding }
  | { type: 'session_bound'; sessionRef: string; taskId: string; nativeSessionId: string; model?: string; at: number }
  | { type: 'task_created'; task: StoredTask }
  /** Finished tasks leave the state with their own sessions and artifacts and the calls and swarm turns that name them. */
  | { type: 'tasks_archived'; taskIds: string[]; sessionRefs: string[]; artifactRefs: string[] }
  /** Entries of one other list leave the state (see records.ts). */
  | { type: 'records_archived'; kind: RecordKind; ids: string[] }
  | { type: 'task_requeued'; taskId: string; runId: string }
  | { type: 'task_failed'; taskId: string; error: string }
  /** `pending` while the worker process still has to exit. */
  | { type: 'task_cancelled'; taskId: string; pending?: boolean; error?: string }
  | { type: 'task_interrupted'; taskId: string; error: string }
  | { type: 'task_script_cancelled'; taskId: string }
  | { type: 'task_message_turn_marked'; taskId: string }
  | { type: 'task_child_requested'; taskId: string; workflowId: string; at: number }
  | { type: 'task_child_awaited'; taskId: string }
  | { type: 'task_child_finished'; taskId: string }
  | { type: 'attempt_started'; taskId: string; attempt: TurnAttempt }
  | { type: 'execution_stop_requested'; taskId: string }
  | { type: 'execution_uncertain'; taskId: string; error: string }
  | { type: 'execution_settled'; taskId: string; digest: string; revision: number }
  | { type: 'attempt_admitted'; taskId: string; at: number }
  | { type: 'attempt_spawned'; taskId: string; runId: string; at: number }
  | { type: 'attempt_ended'; taskId: string; at: number; result: string; stopReason?: WorkflowStopReason; status: StoredTask['status']; error?: string; resultRef?: string; failureKind?: string; retryable?: boolean }
  /** A failed attempt is retried after `at`: the task goes back to the queue without consuming a task slot. */
  | { type: 'attempt_retry_scheduled'; taskId: string; at: number; delayMs: number; reason: string; failureKind: string }
  // Persistent members, checkpoints and the mailbox
  | { type: 'member_created'; agent: DurableAgent; session: SessionBinding }
  | { type: 'member_turn_scheduled'; task: StoredTask; receiptIds: string[] }
  | { type: 'member_turn_completed'; taskId: string }
  | { type: 'checkpoint_saved'; checkpoint: AgentCheckpoint }
  | { type: 'mailbox_operation_recorded'; operation: Operation }
  | { type: 'message_sent'; message: MailboxMessage }
  | { type: 'receipt_opened'; receipt: MailboxReceipt }
  /** A board post together with its deliveries: one mailbox message per recipient, which is what wakes them. */
  | { type: 'board_posted'; post: BoardPost; deliveries: MailboxMessage[] }
  /**
   * A post was marked resolved, or reopened when `resolved` is absent. The post may have left the state; then the store
   * writes the mark to its archived entry (kernel-store.ts), and `topic` is what the reducer counts it under. `ask` is
   * the ask that a reopened post is once more.
   */
  | { type: 'board_post_resolved'; seq: number; postId: string; topic: string; resolved?: PostResolution; ask?: OpenAsk }
  | { type: 'direct_message_recorded'; taskId: string; message: DirectMessage }
  /** Messages that waited for a member's next turn entered the turn it is in, whose input they are from now on. */
  | { type: 'turn_mail_shown'; taskId: string; messageIds: string[] }
  // Swarms
  | { type: 'swarm_created'; swarm: WorkflowSwarm }
  /** `archivedCalls`: the swarm's archived turns, which count as calls of the new run like its other completed turns. */
  | { type: 'swarm_rebound'; swarmId: string; runId: string; retryPending: string[]; archivedCalls?: number; reopened?: boolean }
  | { type: 'swarm_turn_scheduled'; swarmId: string; member: string; key: string; taskId: string; retry: boolean; opening: boolean; wake?: string; timer?: boolean; at?: number }
  /** A member's own wake-up; without `at` it is cancelled. */
  | { type: 'swarm_member_timer_set'; swarmId: string; member: string; at?: number; note?: string }
  | { type: 'swarm_member_wake_cleared'; swarmId: string; member: string }
  | { type: 'swarm_member_added'; swarmId: string; member: SwarmMember }
  | { type: 'swarm_member_stopped'; swarmId: string; member: string; reason: 'failed' | 'retired'; detail?: string }
  | { type: 'swarm_member_workspace_cleaned'; swarmId: string; member: string }
  | { type: 'swarm_member_revived'; swarmId: string; member: string; auto?: boolean }
  /**
   * The member goes on under its name in a new session. A turn it had not finished is given up, and what that turn
   * held of its messages is unread again. `cursor` is the member's last turn in the script's record, after which the
   * new session's turns follow. `failed`: nobody asked for it; the engine did it because a turn failed with this in a
   * session that could not go on.
   */
  | { type: 'swarm_member_replaced'; swarmId: string; member: string; by?: string; brief?: string; cursor?: string; failed?: string }
  /** The member consumes `queue` from now on instead of the queue it had; `role`, when given, replaces its role. */
  | { type: 'swarm_member_moved'; swarmId: string; member: string; queue: string; role?: string }
  /** These items' outcomes were in the brief of their lead's turn, or have no lead left to go to. */
  | { type: 'swarm_results_seen'; swarmId: string; items: string[] }
  | { type: 'swarm_turns_extended'; swarmId: string; maxTurns: number }
  | { type: 'swarm_finish_requested'; swarmId: string; result: string }
  | { type: 'swarm_ended'; swarmId: string; stop: NonNullable<WorkflowSwarm['stop']>; reason?: string }
  // Event waits
  | { type: 'wait_opened'; wait: WorkflowWait; agentIds: string[] }
  | { type: 'wait_rebound'; waitId: string; runId: string; agentIds: string[] }
  | { type: 'wait_released'; waitId: string }
  | { type: 'wait_settled'; waitId: string; result: NonNullable<WorkflowWait['result']> }
  // Work queues and claims
  | { type: 'work_queue_opened'; name: string }
  | { type: 'work_queue_closed'; name: string; at: number; closeKey?: string }
  | { type: 'work_queue_reopened'; name: string }
  | { type: 'work_enqueued'; item: WorkflowWorkItem }
  | { type: 'work_retried'; itemId: string; maxAttempts: number; at: number }
  | { type: 'work_cancelled'; itemIds: string[]; at: number; reason?: string }
  /**
   * A change to an item by whoever plans its queue: a new priority, a hold placed (`true`) or lifted (`false`), the
   * member it is for (`null` returns it to the whole queue).
   */
  /**
   * A change to an item by whoever plans it, or a note the engine keeps on it. `held` says who set it aside and why
   * (with `hold: true`), `dependsOn` replaces what it waits on, `supersededBy` names its replacement, `settled`
   * declares it done without a claim and `amend` rewrites what it asks for.
   */
  | { type: 'work_updated'; itemId: string; priority?: number; hold?: boolean; assignee?: string | null; at: number;
      /** What the landing queue answered when it turned the item's commits back. */
      landing?: WorkLandingReturn;
      held?: { by: string; at: number; reason?: string }; dependsOn?: string[]; supersededBy?: string;
      settled?: { by: string; result: unknown };
      /** What the item asks for, rewritten while nobody had claimed it. */
      amend?: { title?: string; input?: unknown; writes?: string[]; resources?: string[] } }
  | { type: 'work_claimed'; claim: WorkClaim }
  | { type: 'claim_frozen'; claimId: string; reason: string }
  | { type: 'claim_renewed'; claimId: string; leaseUntil: number }
  /** The claim's turn ended by a host restart, or in a session the engine replaced: the claim waits until `until` for its member's next attempt. */
  | { type: 'claim_held'; claimId: string; until: number }
  /**
   * The landing queue returned the item's commits for the third time in a row: the claim keeps the item for its
   * member's next attempt, without the submission, until `until`.
   */
  | { type: 'claim_returned'; claimId: string; until: number }
  /** The member handed the item's commits to the landing queue and went on; the engine holds the claim until the queue answers. */
  | { type: 'claim_submitted'; claimId: string; landing: NonNullable<WorkClaim['landing']> }
  /** The member's next attempt took over the claim that was held for it. */
  | { type: 'claim_adopted'; claimId: string; by: { taskId: string; attemptId: string } }
  /** A claim that ended without completing its item; `retry` returns the item to the queue while attempts remain. */
  /** `counted`: the attempt failed through its member (it gave the item up, or its turn broke down) and counts against the item's attempts. */
  | { type: 'claim_ended'; claimId: string; status: 'failed' | 'released' | 'expired' | 'cancelled'; reason: string; retry: boolean; at: number; counted?: boolean }
  | { type: 'work_progress_saved'; itemId: string; state: unknown; at: number }
  | { type: 'work_completed'; claimId: string; result: unknown; at: number }
  | { type: 'work_operation_recorded'; operation: Operation };

/** Events that change a workflow's status or its script's status or run. */
const LIFECYCLE = new Set<DomainEvent['type']>(['workflow_created', 'workflow_replaced', 'workflow_paused', 'workflow_cancel_requested', 'workflow_cancelled', 'workflow_completed',
  'workflow_interrupted', 'binding_invalidated', 'script_set', 'script_started', 'script_replayed', 'script_succeeded', 'script_failed']);

/**
 * Events whose loss is expensive, so the commit carrying them is synced to disk.
 *
 * The store commits with `synchronous = NORMAL` in WAL mode: a committed transaction survives a process crash, but a
 * power loss may drop the last commits. For the events below that loss is not recoverable by replaying cheaply — the
 * model call behind them would run again (its result is the only thing that lets a replay reuse it), or an external
 * side effect already happened (a message was delivered) — so their transactions switch to `synchronous = FULL` for
 * that commit only. Everything else (heartbeats, bookkeeping, scheduling, logs) is cheap to recompute.
 *
 * The check is per transaction: if any event in it is here, the whole commit is synced, so a durable event never
 * commits without the state it produced, its idempotency record and its archived result.
 */
const DURABLE = new Set<DomainEvent['type']>([
  // One worker turn's outcome, the native session it ran in, and the agent state it accumulated.
  'attempt_ended', 'artifact_added', 'session_bound', 'checkpoint_saved', 'work_progress_saved',
  'work_completed', 'member_created', 'member_turn_completed',
  // Already delivered: replaying these would send it again.
  'board_posted', 'message_sent', 'receipt_opened', 'direct_message_recorded',
  // Native execution receipts, which restart reconciliation reads back.
  'execution_settled', 'execution_uncertain',
  // Terminal outcomes: losing one makes a restart treat the workflow as still active.
  'script_succeeded', 'script_failed', 'workflow_created',
  'workflow_completed', 'workflow_cancelled', 'workflow_paused', 'workflow_interrupted',
  'swarm_ended', 'swarm_finish_requested',
  // A change of direction: a worker that never hears of it keeps working toward the old one. A lead's account of
  // how the work stands is a model's output, which nothing recomputes.
  'charter_set', 'status_set',
]);

/**
 * Events that journals of earlier builds hold and nothing reads any more: what a swarm had told whom was kept in
 * state of its own for each kind of notice, which the to-do table replaced. A workflow that was running when the
 * build changed is restored without them and goes on under the current rules.
 */
export const RETIRED_EVENTS: ReadonlySet<string> = new Set(['swarm_queue_starved', 'swarm_queue_fed', 'swarm_handoffs_delivered', 'swarm_nudged', 'swarm_stalled']);

/** Whether a commit carrying this event must be synced to disk (see DURABLE). */
export function durableEvent(type: string): boolean {
  return (DURABLE as ReadonlySet<string>).has(type);
}

/** Subscription topics an event touches (see WorkflowStore.watch). */
export function eventTopics(event: DomainEvent): string[] {
  const topics: string[] = [];
  if ('taskId' in event) topics.push('task:' + event.taskId);
  if ('task' in event) topics.push('task:' + event.task.taskId);
  if ('waitId' in event) topics.push('wait:' + event.waitId);
  if (event.type === 'wait_opened') topics.push('wait:' + event.wait.id);
  if (event.type.startsWith('swarm_')) topics.push('swarm');
  if (event.type === 'message_sent' || event.type === 'receipt_opened' || event.type.startsWith('member_turn_')) topics.push('mailbox');
  if (event.type === 'board_posted') topics.push('board', 'mailbox');
  if (event.type === 'board_post_resolved') topics.push('board');
  if (LIFECYCLE.has(event.type)) topics.push('lifecycle');
  return topics;
}

/** The entity an event is mainly about, recorded beside it for history queries. */
export function eventEntity(event: DomainEvent): string | undefined {
  if ('taskId' in event) return event.taskId;
  if ('task' in event) return event.task.taskId;
  if ('waitId' in event) return event.waitId;
  if ('claimId' in event) return event.claimId;
  if ('itemId' in event) return event.itemId;
  if ('swarmId' in event) return event.swarmId;
  switch (event.type) {
    case 'artifact_added': return event.artifact.ref;
    case 'work_enqueued': return event.item.id;
    case 'work_claimed': return event.claim.id;
    case 'wait_opened': return event.wait.id;
    case 'message_sent': return event.message.id;
    case 'board_posted': return event.post.id;
    case 'board_post_resolved': return event.postId;
    case 'receipt_opened': return event.receipt.id;
    case 'checkpoint_saved': return event.checkpoint.ref;
    case 'swarm_created': return event.swarm.id;
    case 'member_created': return event.agent.agentId;
    case 'session_created': return event.session.sessionRef;
    default: return undefined;
  }
}
