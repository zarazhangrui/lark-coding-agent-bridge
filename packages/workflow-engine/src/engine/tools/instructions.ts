import { SWARM_MAX_TURNS } from '../limits';
import { GOAL_MAX_TEXT } from '../steering';
import { IDLE_DEFER_MINUTES } from '../todos';
import { BUILTIN_WORKFLOW_TOOLS } from './registry';
import { BOARD_POSTING, WORK_ITEM_FIELDS, WORKFLOW_ADVANCED_SCRIPT_GUIDE, WORKFLOW_SCHEDULING_INSTRUCTIONS } from './script-guide';
import type { WorkflowTask } from '../types';

const tools = BUILTIN_WORKFLOW_TOOLS;

const STEERING = `目标是每个 worker 每轮都带的现行要求：set_goal(text) 整份替换（≤${GOAL_MAX_TEXT} 字符）并告知各负责人重排；写用户要的目标、可检验的达成标准和长期规则，方向调整或产出偏离时改它，不只发公告。进展不写在目标里：各负责人用 set_status 写自己那部分的现状，成员每轮都带，见 status 的 statuses。wake_me 定时唤醒你复盘（review_due 事件）：everyMinutes 周期，afterMinutes 一次，0 取消`;

const STAFF_SWARM = `staff_swarm 不重放调整 swarm（多个在跑时用 swarm 指定）：add 新成员名单（≤256），沿用 like 成员（默认第一名非负责人成员）的 harness、模型、角色、队列，harness/model/reasoningEffort/queue/role 可另指，brief 是给新成员的首轮说明；workspace 给新成员建 worktree、leads 设子领域 lead、under 指定它的上级负责人（均见 guide）；move 把名单里的队列成员改为消费 queue 指定的队列；revive 重试失败成员（"failed" 或名单）；replace 给名单里不在回合中的成员换新会话（会话本身坏了或满了、revive 会重蹈覆辙时用；名字、队列、worktree、信箱和待办不变，brief 是给新会话的说明）；retire 成员跑完本轮后不再唤醒；cleanup 删除停用成员（retired 或 failed）的 worktree，其中未提交/未集成的修改一并丢弃（"retired" 或名单）；maxTurns 提高唤醒上限（只增不减，≤${SWARM_MAX_TURNS}）；maxConcurrent 改并发`;

/**
 * How to call the tools. Every main turn that is bound to a workflow by a command or an event starts with this and
 * with the list of operations; what follows depends on what the turn is for.
 */
const CALL = `工作流工具通过 shell 调用：node "$AGENT_WORKFLOW_CLI" workflow <operation> --input '<JSON>' --json，也可 --input-file <path>。环境里的 CLI 路径属于当前 bridge 版本。`;
/** Who may start a workflow. The turn that starts one is told at length; a wake is told in a clause that it cannot. */
const STARTING = `仅 /workflow start 或 /workflow script 命令授权的启动轮可调用 run_script，不根据自然语言或任务类型推断；内部完成事件和普通消息不能新建工作流，但可查看和干预话题里已有的工作流。`;
const VERSIONS = `变更需唯一 operationId；run_script 外另需 workflowId 和 status 返回的 expectedStateVersion，冲突时重读 status，不自动重试不同内容；enqueue_work/ask/answer/note/resolve_post/defer_todo/pass_todo/set_goal/wake_me/staff_swarm/retry_work/update_work/settle_work/extend_deadline 不需要版本。
status、各项变更的返回和每轮附带的 workflow_context 是限长摘要：列表只留最新若干条（任务先留进行中的），taskCounts 是各状态任务数，omitted 是略去条数，用 status({list,offset?,limit?}) 翻页（list 取 omitted 里的名字，每页 ≤64 条）。`;
/**
 * A turn that cannot start a workflow is told run_script by name alone, and staff_swarm too, whose parameters
 * STAFF_SWARM explains wherever it is told. A wake is also told to read the guide before configure_landing.
 */
const RUNNING = ['run_script', 'staff_swarm'];

/** Writing a script. Only the turn that starts a workflow is told this; a later turn that changes the script reads the guide. */
const AUTHORING = `主 agent 沿用当前会话的 harness、model 和 reasoningEffort（飞书 /config run、/model、/effort 在开始前设置）。execution:{agentKind,model?,reasoningEffort?} 设置脚本 worker 默认值。agent(prompt,{key,member?,harness?,model?,reasoningEffort?,output?:"text"|"json",schema?,onError?:"null"|"throw",workflowTool?}) 可为每个 worker 覆盖 harness、模型和强度；同一 harness 可用不同模型。省略时使用对应目标的设置；跨 harness 不继承其它 harness 的模型。只接受当前已授权 profile，不接受其它 profile、凭据或环境变量。目标必须支持独立 final_text，模型必须由目标 harness/服务支持。
plan 是给用户看的具体执行方案（最多 12000 字符），必须说明阶段、每个 worker 的 harness/模型/任务、依赖和分支条件；bridge 在启动 worker 前自动展示，用户用 /workflow plan 可复查，不需要额外审批。修改 script、args 或 execution 重放时必须同时更新 plan。原始脚本和方案分别保存在 sourceRef、planRef 指向的产物中。
script 是支持顶层 await/return 的 JS 函数体，无 import/process/require/文件接口。args 是 JSON；agent 返回 Promise，key 必须唯一且稳定。parallel 接收函数数组；pipeline(items,...stages) 并行处理各元素并顺序经过 stages(value,index)。phase/log 接收文本。所有 agent 调用必须 await。worker 自身失败（执行失败、JSON/schema 不合格等）时 agent() 默认返回 null 并记入日志，结果须 .filter(Boolean) 或判空；需要失败即中止时传 onError:"throw"。参数错误、重复 key、预算/调用上限仍直接抛错。parallel/pipeline 不会整体失败：抛错的函数或阶段对应 null，pipeline 中该项跳过后续阶段；discuss 同样支持 onError。schema 传 JSON Schema（根须为 {type:"object",properties}，支持 type/properties/required/additionalProperties/items/enum/const/anyOf/min*/max*），隐含 output:"json"，bridge 校验，不合格时在同一会话追问最多两次。agent/startAgent 可传 inputs:[前序 agent key]（1–16 个，须是本次运行中已 await 成功的调用），worker 的 prompt 只带每个结果的 ref 和开头预览，全文由 worker 用 read_artifact 读取；大段材料用 inputs 传递，不要拼进 prompt。默认最多 32 次调用、4 个 worker（maxAgents 按需设，maxConcurrent 最多 512；并发还受 max_concurrent_runs 约束）；总时限由 workflow_timeout_minutes 配置（内置 480 分钟），不传 timeoutMs 即使用配置值，显式值只能缩短时限。
脚本可 await enqueueWork({key,title,input,queue?,priority?,dependsOn?,resources?,writes?,origin?,assignee?,maxAttempts?,gate?,supersedes?}) 创建工作项（字段见下），await workStatus({itemId?,offset?,limit?}) 查询。key、输入、依赖和路由在重放时不变；同名复用原项。持久成员用 CLI 主动 claim_work，工作进展属于工作项，接手者能恢复。认领及提交版本由 bridge 原子管理，成员轮次运行期间自动续期，轮次结束、被取消或卡死被停止时收回。工作项未完成时，脚本返回会失败。
队列由写了 queue:"队列名" 的 swarm 成员消费：无可领工作项时持久等待，不占 worker 进程；新工作项或回收的认领可触发新轮次，完成轮次复用原生会话。失败/取消的成员停止，其余成员继续接管。生产完毕调用 await closeWorkQueue({key})；并行生产时先启动 swarm（不 await），生产并关闭队列后再 await 它。关闭后拒绝新项，重放仍可复用已入队项。
普通 agent() 重放只复用 key/输入/执行绑定（包括模型）匹配的成功任务；外部状态变化应写入输入或换 key。未启用子 workflow 的一次性任务失败后重放用新会话；带 member 的任务保持成员身份和原生会话，重试原逻辑轮次。副作用不保证 exactly-once。
${WORKFLOW_SCHEDULING_INSTRUCTIONS}`;

/** Running a workflow: what wakes the main agent and what it can do then. Told at every wake, which is when it is needed. */
const OPERATING = `唤醒主会话的事件：整体结束或失败；review_due（定时复盘）；worker_reply（worker 的答复）；ask（成员请你答复，用 answer 答）；todo（等人处理的事交到了你这里）；landing_attention（落地分支被队列外改动，或落地检查明显变慢）。回合中的新事件直接送进该回合。
待办是 swarm 里等人处理的事（成员失败已停、队列断粮、全员空闲而 lead 未结束、被搁置或卡住的工作项、超时未答的请求）：先在负责它的 lead 每轮的简报里，逾期未处理才逐级上交到你，事件里写明现状和办法。起因消失即自结，不必 ack；没有推进目标的活就不凑，暂不处理用 defer_todo 说明原因（断粮、停滞不写 minutes 则 ${IDLE_DEFER_MINUTES} 分钟后再问），该别人处理用 pass_todo。status 的 todos 列出全部未结待办及持有人。worker_reply、review_due 送达即结，其余用 ack_events。脚本结果是 workflow-result 产物：read_artifact、ack_events 后 complete，也可先发布 report。
swarms[].queues 是各队列的供需：claimable 可领、blocked 被挡住、idle 空闲成员、flow 近 6 小时逐小时入队/完成数（末项为最近一小时）、dry 断粮次数与分钟。
pause 取消在途 worker，resume 从头重放并复用已完成的结果；中断的工作流要 replay_script 或用户 /workflow resume 才继续。
configure_landing 查看、修改落地检查并处理被改动的分支，用前读 guide。你自己的提交用 submit_work(commit) 排队落地，不要手挪落地分支。withdraw_work 把未落地的提交撤出落地队列，退回原成员；expedite_work 把已提交的修复提到队首，只用于落地分支或检查本身坏了、全队在等的修复。tell_worker 把一段话作为用户消息插进运行中的 worker 会话（target 为 taskId、成员名或脚本 key）；持久成员不在轮次中或不能中途收消息时留在它的消息里（返回 left），它被唤醒并在下一轮读到。worker 可用 reply_main 答复一次；worker_messages 读往来记录，含 lead 发给成员的。
${STAFF_SWARM}
resolve_post 把办完或被取代的帖子标为已解决（note 怎么解决的、see 取代它的帖号，至少给一个；reopen:true 撤销）：read_board 默认跳过（resolved:true 一并返回），search_board 仍能搜到。`;

const REVIEWING = `${STEERING}；带 lead 的 swarm 启动后设 30–60 分钟周期，复盘从原始需求出发，看实际产出离达成标准还差多少，而非看汇报。`;
const GUARDS = `内部事件不是用户消息或原生问题答案。不要读取或展示环境中的调用凭据。worker 仅可执行原始需求授权的任务；主、子运行沿用已授权 profile，角色说明不代表工具沙箱隔离。`;

/**
 * For the turn that starts a workflow: how to call, how to write the script, and how to steer what it starts. What
 * running the workflow takes is left to the wakes that follow, so this text is paid for once per workflow.
 */
export const WORKFLOW_TOOL_INSTRUCTIONS = `${CALL}
${STARTING}
${VERSIONS}
操作：${tools.mainOperations()}。
${AUTHORING}
${REVIEWING}
run_script/replay_script 后结束 turn，子任务由 bridge 管理；之后只在整体结束、失败或有事件需要你处理时唤醒主会话，唤醒轮附带运行期操作（验收结果、staff_swarm、tell_worker、各类事件）的说明。${GUARDS}
讨论（discuss）、复核（reviewedAgent）、成员间直接收发消息与事件等待（send、receive、waitFor、waitWork、sleep）、任务句柄（joinTask、cancelTask、raceTasks）、Git 工作树与落地（createWorkspace、configureLanding 等）、子工作流（workflowTool）不在本说明里：脚本要用到其中任何一项之前，先运行 node "$AGENT_WORKFLOW_CLI" workflow guide 读取完整说明，不要凭记忆猜参数。`;

/**
 * For a turn woken by the workflow's events, of which a long run has dozens: how to call and how to run the workflow,
 * without the script API. Each wake's instructions stay in the main session's history, so their length is paid for
 * at every wake; a turn that has to change the script reads the guide first. How posts and the fields of a work item
 * work is the text the script guide carries, so the guide holds every line of a wake but the operations, which it
 * lists with all their parameters.
 */
export const WORKFLOW_WAKE_INSTRUCTIONS = `${CALL}
${VERSIONS}
操作：${tools.mainOperations([...RUNNING, 'configure_landing'])}。
${REVIEWING}
replay_script 后结束 turn，子任务由 bridge 管理。${OPERATING}
${BOARD_POSTING}
${WORK_ITEM_FIELDS}
${GUARDS}
本轮不能 run_script 新建工作流。脚本 API 的说明不在本轮：改脚本重放（replay_script，须同时更新 plan）前，先 read_artifact 读 status 里 script.sourceRef、script.planRef 指向的现行脚本和方案，并运行 node "$AGENT_WORKFLOW_CLI" workflow guide 读完整说明，不要凭记忆猜参数。`;

/** Everything the main agent is ever told, plus the less common script functions. Printed by `workflow guide`. */
export const WORKFLOW_GUIDE = `${WORKFLOW_TOOL_INSTRUCTIONS}

运行期操作（事件唤醒主会话时附带）：
${OPERATING}
bridge 重启后运行中的根工作流自动重放续跑，停机时间不计入截止时间；暂停的或无法自动续跑的保持中断。

进阶脚本 API：
每个 agent 和 swarm 成员可独立设置 workflowTool:true，默认 false。不沿父层自动继承。仅显式开启的 worker 获得 run_workflow 工具，可编写完整子脚本并逐个控制下一层开关；不是主 agent 的操作。子调用先保存 checkpoint 并让出本轮，结果就绪后恢复原会话；只有整棵树最终结果唤醒主会话。并发、任务预算和截止时间受根约束，最多3层子 workflow、256个子运行。
带 member 的调用使用稳定成员名，必须逐轮 await，同一成员的 harness/模型绑定不可变。send(member,text,{key}) 和 receive(member,{key}) 是脚本内 Promise：receive 等待持久化 inbox，不占 worker 进程；收到的消息在下一轮成员成功提交时确认。成员必须先通过 agent 创建。普通一次性 agent 不保存成员状态。所有脚本 key 在本次运行内唯一。成员重放须保持历史轮次输入不变，改写历史请用新成员名。
${WORKFLOW_ADVANCED_SCRIPT_GUIDE}`;

/**
 * For an ordinary user turn in a scope that has a workflow: enough to inspect it and act on the user's request,
 * without the script guide, which `workflow guide` prints when a replay needs it.
 */
export const WORKFLOW_MESSAGE_INSTRUCTIONS = `本话题有一个 bridge 管理的工作流，本轮已获得它的调用凭据：用户询问进度或要求干预时直接操作，不需要用户再发 /workflow 命令；用户没有提到它时不要动它。
调用方式：node "$AGENT_WORKFLOW_CLI" workflow <operation> --input '<JSON>' --json，也可 --input-file <path>。status 返回有上限的摘要，列表略去的条数见 omitted，用 status({list,offset?,limit?}) 翻页；变更需要 workflowId、唯一 operationId、expectedStateVersion（取自 status），冲突时重读 status；enqueue_work、ask、answer、note、resolve_post、defer_todo、pass_todo、set_goal、wake_me、staff_swarm、retry_work、update_work、settle_work、extend_deadline 不需要版本。
操作：${tools.mainOperations(RUNNING)}。
tell_worker(target,text) 把一段话作为用户消息插进正在运行的 worker 会话（target 为 taskId、成员名或脚本 key），用于中途纠偏或提问；返回 accepted 表示已送达会话；持久成员不在轮次中或不能中途收消息时留在它的消息里，返回 left，它被唤醒并在下一轮读到；inactive 表示送不到（一次性 worker 已结束，或成员已停止）。worker 用 reply_main 答复时你会被唤醒，worker_messages 读取往来记录。
${STAFF_SWARM}
${STEERING}。
本轮不能 run_script 新建工作流。改脚本重放（replay_script，须同时更新 plan）前，用 read_artifact 读取 status 里 script.sourceRef、script.planRef 指向的现行脚本和方案；脚本 API 的完整说明不在上下文里时运行 node "$AGENT_WORKFLOW_CLI" workflow guide。暂停、取消、重放等会中断在途 worker 的操作，只在用户明确要求或同意后执行。不要读取或展示环境中的调用凭据。`;

/**
 * What the engine itself tells a worker is in English, like the rules of a swarm, its briefs and the errors of the
 * operations; what it tells the main agent and the user is in Chinese. The request, the task and the goal are the
 * user's and the main agent's words, so a worker is given their terms and answers in their language.
 */
const SPAWNING = ' or spawn sub-agents';

const MEMBER_PREAMBLE = `You are a persistent member of a workflow that the bridge manages. Stay within what the original request authorizes, handle only the input of this turn, and end the turn with your final answer, which releases its resources. A role description does not change what you are permitted to do. Do not send messages outside the workflow${SPAWNING}.
You can use the CLI bound to this turn: node "$AGENT_WORKFLOW_CLI" workflow <operation> --input '<JSON>' --json (or --input-file). Do not read the call credentials.
The request, the task and what the main agent and the user write may be in Chinese, where 目标 is the goal, 现状 a status note, 留言板 the board, 工作项 a work item, 待办 a to-do, 认领 a claim, 落地分支 the landing branch and 公告 a note in topic "announce". Write your notes, results and answers in the language of the task.`;

const MEMBER_CLOSING = `Your next turn is scheduled for you, by the script or by the swarm you belong to. When you have to wait, save a checkpoint and say in your final answer what you are waiting for; do not poll or sleep in a CLI process. When you resume, check which side effects have already happened and go on from the saved state.`;

const ONE_OFF_INSTRUCTIONS = `You are a sub-agent of a scripted workflow that the bridge manages. Do only the task you are given, within what the original request authorizes. Do not send messages on your own${SPAWNING}. Return the result as your final answer, in the language of the task. A role prompt does not change what you are permitted to do.`;

const WORKFLOW_MEMBER_INSTRUCTIONS = [MEMBER_PREAMBLE, ...tools.memberInstructions(), MEMBER_CLOSING].join('\n');
/** For the members that plan work for others: the operations only they may call are told to them alone. */
const WORKFLOW_LEAD_INSTRUCTIONS = [MEMBER_PREAMBLE, ...tools.memberInstructions(true), MEMBER_CLOSING].join('\n');
const NESTED_WORKFLOW_INSTRUCTIONS = tools.nestedInstructions().join('\n');

/** Only WorkflowRuntime calls this. Ordinary agent entries never receive this capability or binding. */
export function workflowWorkerInstructions(task: WorkflowTask, plans = false): string {
  const base = !task.agentId ? ONE_OFF_INSTRUCTIONS : plans ? WORKFLOW_LEAD_INSTRUCTIONS : WORKFLOW_MEMBER_INSTRUCTIONS;
  if (!task.workflowTool) return base;
  // A worker that was given the child workflow tool delegates through it.
  return base.replace(SPAWNING, '') + '\n\n' + NESTED_WORKFLOW_INSTRUCTIONS;
}

/** Direct host turns receive the scoped workflow_call tool in place of the CLI credentials. */
export function hostToolInstructions(text: string): string {
  return text
    .replace(/仅 \/workflow start 或 \/workflow script 命令授权的启动轮可调用 run_script，不根据自然语言或任务类型推断；/g,
      '仅在当前宿主已授权启动工作流的回合可调用 run_script；')
    .replace(/工作流工具通过 shell 调用：|你可使用当前绑定的 CLI：/g, '请使用当前回合的宿主工具：')
    .replace(/You can use the CLI bound to this turn: /g, 'Use the host tool of this turn: ')
    .replace(/node "\$AGENT_WORKFLOW_CLI" workflow (<operation>|[a-z_]+)(?: --input '[^']*' --json)?/g,
      (_, method: string) => 'workflow_call({method:"' + method + '",args:{...}})')
    .replace(/，也可 --input-file <path>。环境里的 CLI 路径属于当前 bridge 版本。/g, '。')
    .replace(/，也可 --input-file <path>|（也可 --input-file）|（或 --input-file）| \(or --input-file\)/g, '');
}
