/**
 * context.ts — 把项目状态渲染成每步注入的那一小段（纯函数，便于单测）
 *
 * ## 设计判据
 *
 * **① 每步都注入，所以每个字都要付租金。**
 *   主人 2026-11-15：「设计插件时应该是想着为初始状态的你服务，尽可能少的注入——
 *   事实上完全可以做到而且不损失信息，做到无效 token 尽可能少。」
 *   ⇒ 只给**现在这一轮要用的**：对象是什么、我的任务、下一步可做什么、卡在哪。
 *     全量任务列表、历史、决策都不进注入——那些用 `project_list_tasks` 按需查。
 *
 * **② 判据不重复。**「不许自己宣布干完了」是 AGENTS.md §3.2 的判据，这里只报**机制事实**：
 *   完成要走 `project_complete_task` 且带证据。两句话不同：一句是要求，一句是接口。
 *
 * **③ 没有项目关联 ⇒ 返回空串，不注入。** 空话比没有更糟，它占位又零信息。
 */
import type { SessionLink, Task } from './store.ts'

export interface SnapshotView {
  projectId: string
  title: string
  goal: string
  goalSource: string
  counts?: {
    total?: number
    completed?: number
    active?: number
    review?: number
    blocked?: number
    ready?: number
  }
  nextReadyTasks?: { taskId: string; title: string; status?: string }[]
  activeTasks?: { taskId: string; title: string; status?: string; ownerSessionId?: string | null }[]
  /** 阻塞任务（v3 起带三件套——渲染判据只用 `reviewAt`，`nextAction` 到期时一并显示） */
  blockedTasks?: {
    taskId: string
    title: string
    nextAction?: string | null
    reviewAt?: string | null
  }[]
}

export interface RenderInput {
  snapshot: SnapshotView
  link: SessionLink
  /**
   * **本项目内**、owner 是自己的未终结任务；没有则 null。
   *
   * ⚠ 调用方必须按项目过滤后再传进来（`store.listTasks(link.projectId)` 里找），
   * **不要**从 `link.assignedTaskId` 反查——那一列是裸任务 id、没有项目归属，
   * 2026-11-16 实测它把 `probe-v42` 的 p2 挂进了 `alice` 的注入。
   * 渲染层另有 `myTask.projectId === snapshot.projectId` 的兜底判断。
   */
  myTask: Task | null
}

/**
 * 角色标签：root 与 worker 看到的提示不该一样。
 *
 * 三段信息，**只有非常规的才显示**（每步注入，每个字付租金）：
 * `root|worker`（必显，决定我能不能派活）· `role`（项目内角色，`worker` 是默认值故省略）·
 * `agentPreset`（DSH 的 preset 名）。
 * ⚠ `role` 与 `agentPreset` 是两个字段：前者是项目内分工（lead / worker / reviewer），
 * 后者是 DSH 装载的人格 preset。**存了不显示的字段迟早骗人**，所以 role 必须进渲染。
 *
 * ⚠ **root 判据用 `role`，不用 `sessionId === rootSessionId`**：子代理拿不到父 session 时
 * `rootSessionId` 会退化成它自己，于是「自己等于自己的 root」把它判成 root——
 * 2026-11-15 白纸子代理验收时当场报出来：「project_context 说我是 root·lead，
 * 而 runtime 说我是被委派的子代理」。身份判错比不注入更糟。
 */
function roleLabel(link: SessionLink): string {
  const isRoot = link.role === 'lead'
  const parts = [isRoot ? 'root' : 'worker']
  if (link.role !== '' && link.role !== 'worker' && link.role !== 'lead') parts.push(link.role)
  if (link.agentPreset !== null && link.agentPreset !== '') parts.push(link.agentPreset)
  return parts.join(' · ')
}

export function renderProjectContext(input: RenderInput): string {
  const { snapshot: s, link, myTask } = input
  const lines: string[] = []

  // ① 对象定义放最前，且带出处——这是 2026-11-15 栽过的那个坑的正解
  lines.push(`<project_context project="${s.projectId}">`)
  lines.push(`目标：${s.goal}`)
  lines.push(`出处：${s.goalSource}`)

  // ② 进度：一行，够判断「还剩多少」
  const c = s.counts ?? {}
  if (typeof c.total === 'number' && c.total > 0) {
    const parts = [`${c.completed ?? 0}/${c.total} 完成`]
    if ((c.active ?? 0) > 0) parts.push(`${c.active} 进行中`)
    if ((c.review ?? 0) > 0) parts.push(`${c.review} 待验收`)
    if ((c.blocked ?? 0) > 0) parts.push(`${c.blocked} 阻塞`)
    if ((c.ready ?? 0) > 0) parts.push(`${c.ready} 可开始`)
    lines.push(`进度：${parts.join(' · ')}`)
  }

  // ③ 我的身份与我的任务——这是 worker 最需要的两样
  // 只有 lead 才显示 root session：worker（尤其拿不到父 session 的子代理）显示它只会误导
  const isLead = link.role === 'lead'
  lines.push(`你是：${roleLabel(link)}${isLead ? `（root session ${link.rootSessionId}）` : ''}`)

  /**
   * **已完成 / 已取消的任务不再占「你的任务」这一行。**
   * 2026-11-15 实测：`ps-e2e` 完成后，每步注入仍打两行
   * 「你的任务：ps-e2e … completed（revision 3）」+「验收条件：…」——
   * 纯租金零信息量，而且它会让「我还欠着什么」这个判断长期悬着。
   * 做完了就该消失，而不是变成一个成就徽章。
   *
   * **2026-11-16 再加一条：必须是本项目的任务。**
   * 事故形状：本会话 link.projectId = `alice`，而注入里写着
   * 「你的任务：p2 探针任务 … review（revision 2）」——p2 其实在 `probe-v42`。
   * 根因是 `project_sessions.assigned_task_id` 是一列**裸任务 id、没有项目归属**，
   * `claimTask` 无条件覆盖它，于是跨项目的任务被挂到了本项目标题下。
   * 这一步最危险的地方在于**它读起来完全正常**：同一时刻 `project_get_status alice`
   * 明明报「0 待验收」，两个读数互相矛盾，却没有任何东西会去对账。
   * ⇒ 归属必须显式判，不能靠「我名下只有一个任务」这个假设。
   */
  const isMineHere = myTask !== null && myTask.projectId === s.projectId
  const activeTask =
    isMineHere && myTask.status !== 'completed' && myTask.status !== 'cancelled' ? myTask : null

  if (activeTask !== null) {
    lines.push(`你的任务：${activeTask.taskId} ${activeTask.title} · ${activeTask.status}（revision ${activeTask.revision}）`)
    if (activeTask.acceptance.length > 0) lines.push(`验收条件：${activeTask.acceptance.join(' / ')}`)
  } else {
    // ⚠ 这里**不再**回退到 `link.assignedTaskId` 去安慰性地打一行
    // 「你的任务：X（未取到详情）」：那一列没有项目归属，回退等于把串台重新引回来。
    // 别的项目里属于我的任务，等项目上下文切过去时自然会显示。
    lines.push('你的任务：无（用 project_claim_task 认领一个）')
  }

  // ④ 下一步可做什么（最多 5 条，快照里已经截断过）
  const ready = (s.nextReadyTasks ?? []).filter((t) => t.taskId !== activeTask?.taskId)
  if (ready.length > 0) {
    lines.push(`可开始：${ready.map((t) => `${t.taskId} ${t.title}`).join(' · ')}`)
  }

  /**
   * ⑤ 卡在哪——**只在该出声时出声**（v3）。
   *
   * 依据：DevNous（IST 2026）把「观察但不出声」（NO_ACTION）与「静默更新」
   * （UPDATE_CONTEXT）分成两个独立动作；我的对应是——**阻塞任务只在复查时刻到了才展开**。
   *
   * 每步一行不变的「阻塞：ps-lease…」是纯租金：它不改变我这一轮的动作，却让
   * 「我还欠着什么」这个判断长期悬着（与 2026-11-15 修掉的「已完成任务仍占你的任务行」
   * 是同一个毛病）。
   *
   * ⚠ **不展开 ≠ 不知道**：进度行里的「N 阻塞」永远可见——那才是 NO_ACTION 的正确形态
   * （知道有，但不展开）。要看全量用 `project_list_tasks`。
   * ⚠ 容错方向：`reviewAt` 缺失或解析失败 ⇒ **当到期**（宁可出声，也不静默吞掉一条阻塞）。
   */
  const blocked = s.blockedTasks ?? []
  const blockNow = Date.now()
  const dueBlocked = blocked.filter((t) => {
    const at = t.reviewAt
    if (at === undefined || at === null || at === '') return true
    const ms = Date.parse(at)
    return Number.isNaN(ms) || ms <= blockNow
  })
  if (dueBlocked.length > 0) {
    const shown = dueBlocked.map((t) => {
      const next = t.nextAction
      return `${t.taskId} ${t.title}${next !== undefined && next !== null && next !== '' ? `（下一步：${next}）` : ''}`
    })
    lines.push(`阻塞：${shown.join(' · ')}`)
  }

  // ⑥ 只报机制事实，不重复 AGENTS.md 的判据
  lines.push('变更用最新 revision；完成走 project_complete_task（要证据）。')
  lines.push('</project_context>')
  return lines.join('\n')
}
