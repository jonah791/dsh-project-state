/**
 * store.ts — 项目状态领域逻辑（纯 SQL + 事务，无框架依赖，便于单测）
 *
 * ## 三条硬纪律（违反任何一条，这个系统就退化成第二个会撒谎的记忆库）
 *
 * **① 事件与投影同事务。** 每次状态变化 = 追加一条事件 + 更新行 + 更新快照，全在
 *   `BEGIN IMMEDIATE ... COMMIT` 里。只写一半的后果是「日志说变了、状态没变」，
 *   而恢复时会以快照为准 ⇒ 那一条变化永久消失。
 *
 * **② 并发靠 revision 做 CAS，不靠「最后写入者赢」。** 两个 Agent 同时认领同一任务，
 *   只有一个 `changes === 1`，另一个拿到 `StaleRevisionError`。
 *
 * **③ `ready` 是推导值，不是可设状态。** 依赖是否全完成决定它；模型只能设
 *   `draft/claimed/in_progress/review/blocked/failed/cancelled`。
 */
import type { DatabaseSync } from 'node:sqlite'
import { MODEL_SETTABLE_STATUSES, type TaskStatus } from './db.ts'

/** 并发冲突：调用方拿到的 revision 不是库里最新的。 */
export class StaleRevisionError extends Error {
  constructor(
    readonly entity: string,
    readonly id: string,
    readonly expected: number,
  ) {
    super(`${entity} ${id}: revision ${expected} 已过期（可能被其它 Agent 先改了）`)
    this.name = 'StaleRevisionError'
  }
}

/** 缺前置条件：例如没任务却报进度、依赖没完成就完成。 */
export class StateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StateError'
  }
}

export interface Project {
  projectId: string
  title: string
  goal: string
  goalSource: string
  /** 这个项目的工作目录（绝对路径）。自动 session→project 关联靠它，缺省 null。 */
  workspace: string | null
  status: string
  revision: number
  createdAt: string
  updatedAt: string
}

/** 路径规范化：统一分隔符 + 小写 + 去尾斜杠。Windows 盘符大小写不稳定，必须规范化后再比。 */
function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export interface Task {
  taskId: string
  projectId: string
  title: string
  status: TaskStatus
  revision: number
  dependencies: string[]
  ownerSessionId: string | null
  acceptance: string[]
  evidence: string[]
  leaseExpiresAt: string | null
  /**
   * 阻塞三件套（v3）：`project_block_task` 写入，**解除阻塞 / 完成时清空**。
   *
   * **为什么落表而不是只放事件日志**：三样里只有 `reviewAt` 是**判据性**的——它决定这条
   * 阻塞该不该出现在**这一次**注入里（不到期就静默）。放事件流意味着每步注入都要回溯
   * 算一次。事件日志仍保留完整历史（`TASK_BLOCKED` 事件），这里是**当前状态的投影**；
   * 两者分工与 `archivedReasonType` ↔ `source` 的分离同一条理由（去路 ≠ 来路）。
   */
  blockedReason: string | null
  /** 下次要做什么（阻塞时的人话说明） */
  nextAction: string | null
  /** 复查时刻（ISO）；`null` = 未设 —— 渲染判据把它当「一直该出声」，与迁移前行为一致 */
  reviewAt: string | null
  createdAt: string
  updatedAt: string
  /** 推导：依赖是否全部 completed */
  depsSatisfied: boolean
  /** 推导：现在可以开始了吗（draft/ready 且依赖满足） */
  ready: boolean
}

export interface ProjectEvent {
  sequence: number
  projectId: string
  eventType: string
  taskId: string | null
  actorSessionId: string | null
  data: Record<string, unknown>
  createdAt: string
}

export interface SessionLink {
  sessionId: string
  projectId: string
  rootSessionId: string
  parentSessionId: string | null
  agentPreset: string | null
  role: string
  assignedTaskId: string | null
  state: string
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 校验 revision 是有效整数。
 *
 * **为什么必须有这一步**：`Number(undefined) === NaN`，而 SQL 里 `revision = NaN` 永不匹配
 * ⇒ `changes === 0` ⇒ 报「revision NaN 已过期（可能被其它 Agent 先改了）」。
 * 于是「参数忘了传 / 参数名写错」被**伪装成并发冲突**，指向一个完全不存在的原因
 * ——2026-11-15 我自己第一次调用就撞了（把参数名写成 `expectedRevision`，
 * 而 schema 里叫 `revision`）。报错必须指向真因，不能指向一个假的原因。
 */
function assertRevision(value: unknown, entity: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new StateError(
      `${entity} 的 revision 不是有效整数（收到 ${JSON.stringify(value)}）。`
        + '先调 project_get_status / project_list_tasks 取最新 revision，再把数字传给 revision 参数。'
        + '（不传或传错会被误报成「并发冲突」，那是个假原因。）',
    )
  }
}

/**
 * 校验 sessionId 必填非空。
 *
 * **为什么必须有**：它是事件的责任人（`actor_session_id`）。缺了会导致两件事：
 * ① 审计上不知道是谁改的；② `undefined` 一路流到 `appendEventInner` 的 INSERT，
 * 在 SQLite 层崩成 `Provided value cannot be bound to SQLite parameter 4`——
 * 那句话既不提 sessionId 也不提哪个工具，而第 4 个参数就是 `actor_session_id`。
 * 2026-11-15 我两次调用漏传 sessionId，看到的就是这条错，查了半小时。
 */
function assertSessionId(value: unknown, where: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StateError(
      `${where} 缺 sessionId（收到 ${JSON.stringify(value)}）。`
        + '传当前会话 id：它是事件的责任人，缺了审计上记不清是谁改的，'
        + '而且 undefined 会一路崩到 SQLite 层报「parameter 4 不能绑定」——一句指向不了真因的话。',
    )
  }
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 单事务包装。`BEGIN IMMEDIATE` 立即取写锁——避免「先读后升级」的经典死锁。 */
function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 回滚失败不该覆盖原始错误
    }
    throw error
  }
}

export class ProjectStore {
  constructor(private readonly db: DatabaseSync) {}

  // ───────────────────────── 项目 ─────────────────────────

  createProject(input: {
    projectId: string
    title: string
    goal: string
    goalSource: string
    workspace?: string | null
  }): Project {
    const { projectId, title, goal, goalSource } = input
    if (projectId.trim() === '') throw new StateError('projectId 不能为空')
    if (goal.trim() === '') throw new StateError('goal 不能为空——说不清「这项目在做什么」就不该建项目')
    if (goalSource.trim() === '') {
      throw new StateError(
        'goalSource 不能为空——goal 必须能追溯到原文（如 "PURPOSE.md:3" / "statement:2026-11-13 22:33"）。' +
          '没有出处的 goal 就是模型脑补，会和原文长得一模一样而无法区分。',
      )
    }
    const ts = nowIso()
    const workspace = input.workspace !== undefined && input.workspace !== null && input.workspace.trim() !== ''
      ? input.workspace.trim()
      : null
    return tx(this.db, () => {
      if (workspace !== null) {
        // 撞车的定义是**同一个目录**，不是「一个在另一个里面」——
        // 父子目录是嵌套不是冲突（`E:/alice` 与 `E:/alice/self-plugins` 可以各是一个项目，
        // 查找时用前缀匹配取最具体的那个即可）。
        // ⚠ 这里不能用 findProjectsByWorkspace 当唯一性判据：它是前缀匹配，
        // 会把父项目误报成占用（2026-11-15 被测试抓到）。
        const normWs = normPath(workspace)
        const clash = this.listProjects().filter(
          (p) => p.projectId !== projectId && p.workspace !== null && normPath(p.workspace) === normWs,
        )
        if (clash.length > 0) {
          throw new StateError(
            `工作目录 ${workspace} 已被项目 ${clash.map((p) => p.projectId).join(', ')} 占用——` +
              '同一目录挂两个项目会让自动关联指错对象',
          )
        }
      }
      const exist = this.db.prepare('SELECT project_id FROM projects WHERE project_id = ?').get(projectId)
      if (exist !== undefined) throw new StateError(`项目 ${projectId} 已存在`)
      this.db
        .prepare(
          `INSERT INTO projects (project_id, title, goal, goal_source, workspace, status, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?)`,
        )
        .run(projectId, title, goal, goalSource, workspace, ts, ts)
      this.appendEventInner(projectId, 'PROJECT_CREATED', null, null, { title, goal, goalSource, workspace })
      this.refreshSnapshotInner(projectId)
      return this.getProjectInner(projectId)!
    })
  }

  getProject(projectId: string): Project | null {
    return this.getProjectInner(projectId)
  }

  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as any[]
    return rows.map((r) => this.toProject(r))
  }

  /**
   * 按工作目录找项目（自动 session→project 关联的判据）。
   *
   * **前缀匹配，取最具体的那个**：session 的 cwd 常是项目子目录
   * （如 `E:\alice\self-plugins\dsh-project-state`），项目 workspace 是它的祖先。
   * 所以用「cwd 等于 workspace 或以 workspace + '/' 开头」，多个命中时取 workspace 最长的。
   *
   * 只返回 active 项目——已完成/归档的项目不该抢新 session。
   */
  findProjectsByWorkspace(cwd: string): Project[] {
    const target = normPath(cwd)
    if (target === '') return []
    const rows = this.db.prepare("SELECT * FROM projects WHERE status = 'active'").all() as any[]
    const hits: Project[] = []
    for (const r of rows) {
      const p = this.toProject(r)
      if (p.workspace === null) continue
      const ws = normPath(p.workspace)
      if (ws === '' || ws === '/') continue
      if (target === ws || target.startsWith(ws + '/')) hits.push(p)
    }
    // 最具体的先（路径更长 = 更靠近实际目录）
    hits.sort((a, b) => normPath(b.workspace!).length - normPath(a.workspace!).length)
    return hits
  }

  private getProjectInner(projectId: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId) as any
    return row === undefined ? null : this.toProject(row)
  }

  private toProject(r: any): Project {
    return {
      projectId: r.project_id,
      title: r.title,
      goal: r.goal,
      goalSource: r.goal_source,
      workspace: r.workspace ?? null,
      status: r.status,
      revision: Number(r.revision),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  // ─────────────────────── Session 映射 ───────────────────────

  /**
   * 建立 Session→Project 关联。**幂等**：同一 session 重复注册只更新最后活动时间。
   *
   * `auto=true` 表示这条关联**不是模型主动建立的**，而是 pre-step 按工作目录自动挂上的。
   * 必须区分并留痕：将来审计「这个 session 为什么在这个项目里」时，
   * 「模型说它属于这」和「机制按目录判它属于这」是两种完全不同的证据。
   */
  registerSession(input: {
    sessionId: string
    projectId: string
    rootSessionId: string
    parentSessionId?: string | null
    agentPreset?: string | null
    role?: string
    auto?: boolean
  }): SessionLink {
    const ts = nowIso()
    const project = this.getProjectInner(input.projectId)
    if (project === null) throw new StateError(`项目 ${input.projectId} 不存在——先 createProject`)
    return tx(this.db, () => {
      const exist = this.db.prepare('SELECT session_id FROM project_sessions WHERE session_id = ?').get(input.sessionId)
      if (exist === undefined) {
        this.db
          .prepare(
            `INSERT INTO project_sessions
             (session_id, project_id, root_session_id, parent_session_id, agent_preset, role,
              assigned_task_id, state, registered_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?)`,
          )
          .run(
            input.sessionId,
            input.projectId,
            input.rootSessionId,
            input.parentSessionId ?? null,
            input.agentPreset ?? null,
            input.role ?? 'worker',
            ts,
            ts,
          )
        this.appendEventInner(input.projectId, 'SESSION_ATTACHED', null, input.sessionId, {
          rootSessionId: input.rootSessionId,
          role: input.role ?? 'worker',
          auto: input.auto === true,
        })
      } else {
        this.db.prepare('UPDATE project_sessions SET last_seen_at = ?, state = ? WHERE session_id = ?').run(ts, 'active', input.sessionId)
      }
      return this.getSessionLinkInner(input.sessionId)!
    })
  }

  getSessionLink(sessionId: string): SessionLink | null {
    return this.getSessionLinkInner(sessionId)
  }

  private getSessionLinkInner(sessionId: string): SessionLink | null {
    const r = this.db.prepare('SELECT * FROM project_sessions WHERE session_id = ?').get(sessionId) as any
    if (r === undefined) return null
    return {
      sessionId: r.session_id,
      projectId: r.project_id,
      rootSessionId: r.root_session_id,
      parentSessionId: r.parent_session_id,
      agentPreset: r.agent_preset,
      role: r.role,
      assignedTaskId: r.assigned_task_id,
      state: r.state,
    }
  }

  // ───────────────────────── 任务 ─────────────────────────

  createTask(input: {
    taskId: string
    projectId: string
    title: string
    dependencies?: string[]
    acceptance?: string[]
  }): Task {
    if (this.getProjectInner(input.projectId) === null) throw new StateError(`项目 ${input.projectId} 不存在`)
    const deps = input.dependencies ?? []
    for (const dep of deps) {
      const d = this.db.prepare('SELECT task_id FROM project_tasks WHERE task_id = ?').get(dep)
      if (d === undefined) throw new StateError(`依赖的 ${dep} 不存在——先建它，别建悬空依赖`)
    }
    const ts = nowIso()
    return tx(this.db, () => {
      const exist = this.db.prepare('SELECT task_id FROM project_tasks WHERE task_id = ?').get(input.taskId)
      if (exist !== undefined) throw new StateError(`任务 ${input.taskId} 已存在`)
      const depsSatisfied = this.depsSatisfiedInner(deps)
      const status: TaskStatus = depsSatisfied ? 'ready' : 'draft'
      this.db
        .prepare(
          `INSERT INTO project_tasks
           (task_id, project_id, title, status, revision, dependencies, owner_session_id,
            acceptance, evidence, lease_expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, NULL, ?, '[]', NULL, ?, ?)`,
        )
        .run(
          input.taskId,
          input.projectId,
          input.title,
          status,
          JSON.stringify(deps),
          JSON.stringify(input.acceptance ?? []),
          ts,
          ts,
        )
      this.appendEventInner(input.projectId, 'TASK_CREATED', input.taskId, null, {
        title: input.title,
        status,
        dependencies: deps,
      })
      this.refreshSnapshotInner(input.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  getTask(taskId: string): Task | null {
    return this.getTaskInner(taskId)
  }

  listTasks(projectId: string): Task[] {
    const rows = this.db.prepare('SELECT * FROM project_tasks WHERE project_id = ? ORDER BY created_at').all(projectId) as any[]
    return rows.map((r) => this.toTask(r))
  }

  private getTaskInner(taskId: string): Task | null {
    const r = this.db.prepare('SELECT * FROM project_tasks WHERE task_id = ?').get(taskId) as any
    return r === undefined ? null : this.toTask(r)
  }

  private toTask(r: any): Task {
    const deps = parseJsonArray(r.dependencies)
    const depsSatisfied = this.depsSatisfiedInner(deps)
    const status = r.status as TaskStatus
    return {
      taskId: r.task_id,
      projectId: r.project_id,
      title: r.title,
      status,
      revision: Number(r.revision),
      dependencies: deps,
      ownerSessionId: r.owner_session_id,
      acceptance: parseJsonArray(r.acceptance),
      evidence: parseJsonArray(r.evidence),
      leaseExpiresAt: r.lease_expires_at,
      // v3：阻塞三件套（旧库列为 NULL ⇒ 三个 null，渲染判据把「无 reviewAt」当「一直该出声」）
      blockedReason: r.blocked_reason ?? null,
      nextAction: r.next_action ?? null,
      reviewAt: r.review_at ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      depsSatisfied,
      ready: depsSatisfied && (status === 'draft' || status === 'ready'),
    }
  }

  private depsSatisfiedInner(deps: string[]): boolean {
    if (deps.length === 0) return true
    for (const dep of deps) {
      const r = this.db.prepare('SELECT status FROM project_tasks WHERE task_id = ?').get(dep) as any
      if (r === undefined || r.status !== 'completed') return false
    }
    return true
  }

  /** 认领任务。CAS：`expectedRevision` 不匹配即抛 `StaleRevisionError`。 */
  claimTask(input: { taskId: string; sessionId: string; expectedRevision: number }): Task {
    const task = this.getTaskInner(input.taskId)
    if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
    assertRevision(input.expectedRevision, `任务 ${input.taskId}`)
    assertSessionId(input.sessionId, `认领任务 ${input.taskId}`)
    if (!task.depsSatisfied) throw new StateError(`任务 ${input.taskId} 的前置依赖未完成，不能认领`)
    if (task.ownerSessionId !== null && task.ownerSessionId !== input.sessionId) {
      throw new StateError(`任务 ${input.taskId} 已被 ${task.ownerSessionId} 认领（租约到 ${task.leaseExpiresAt ?? '无期'}）`)
    }
    const ts = nowIso()
    return tx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE project_tasks
           SET status = 'claimed', owner_session_id = ?, revision = revision + 1, updated_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(input.sessionId, ts, input.taskId, input.expectedRevision)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      this.appendEventInner(task.projectId, 'TASK_CLAIMED', input.taskId, input.sessionId, {})
      this.db
        .prepare('UPDATE project_sessions SET assigned_task_id = ? WHERE session_id = ?')
        .run(input.taskId, input.sessionId)
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  /**
   * 报进度 / 改状态。`review → completed` **不能由模型直接设**——
   * 完成必须走 `completeTask`（它要求证据），这条是「不许自己宣布干完了」的实现。
   */
  updateTask(input: {
    taskId: string
    sessionId: string
    expectedRevision: number
    status: TaskStatus
    note?: string
    evidence?: string[]
    /**
     * 阻塞三件套（v3）：**仅 `status === 'blocked'` 时有意义**。
     *
     * 两个方向都是硬判据，不做兜底：
     * - `status === 'blocked'` 却没给三件套 ⇒ **抛错**（否则表里出现「阻塞但不知道为什么、
     *   什么时候该再看」的条目，注入只能报标题——那正是 v2 的毛病）；
     * - `status !== 'blocked'` 却给了三件套 ⇒ **抛错**（解除阻塞时它们会被清空，
     *   传进来只会被静默丢弃，让人以为记下了）。
     */
    blocked?: { reason: string; nextAction: string; reviewAt: string }
  }): Task {
    const task = this.getTaskInner(input.taskId)
    if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
    assertRevision(input.expectedRevision, `任务 ${input.taskId}`)
    assertSessionId(input.sessionId, `修改任务 ${input.taskId}`)
    if (task.ownerSessionId !== null && task.ownerSessionId !== input.sessionId) {
      throw new StateError(`任务 ${input.taskId} 属于 ${task.ownerSessionId}，${input.sessionId} 无权修改`)
    }
    if (input.status === 'completed') {
      throw new StateError('不许直接把状态设成 completed——用 project_complete_task 提证据，由验收判定')
    }
    if (!MODEL_SETTABLE_STATUSES.includes(input.status)) {
      throw new StateError(`状态 ${input.status} 不可由模型设置（ready 由依赖推导）`)
    }
    // 阻塞三件套的两向硬判据（理由见参数注释）：两个方向都抛错，不做兜底
    const blocked = input.status === 'blocked' ? input.blocked : undefined
    if (input.status === 'blocked' && blocked === undefined) {
      throw new StateError(
        `把任务 ${input.taskId} 标为 blocked 必须带「卡在哪 / 下一步 / 何时再看」`
        + '——用 project_block_task（它要求这三项），不要直接改状态',
      )
    }
    if (input.status !== 'blocked' && input.blocked !== undefined) {
      throw new StateError(`任务 ${input.taskId} 将要变成 ${input.status}，不是 blocked，不能带阻塞三件套`)
    }
    const ts = nowIso()
    return tx(this.db, () => {
      // 三列只在 blocked 时有值；转为其他状态时**清空**。
      // 「当前为什么卡着」只有一个来源（本表），历史归事件日志（`TASK_BLOCKED` 事件的 data）——
      // 在表里留「最近一次阻塞的原因」会让同一问题有两个答案。
      const res = this.db
        .prepare(
          `UPDATE project_tasks SET status = ?, revision = revision + 1, updated_at = ?,
             blocked_reason = ?, next_action = ?, review_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(
          input.status,
          ts,
          blocked?.reason ?? null,
          blocked?.nextAction ?? null,
          blocked?.reviewAt ?? null,
          input.taskId,
          input.expectedRevision,
        )
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      const eventType =
        input.status === 'blocked' ? 'TASK_BLOCKED' : input.status === 'review' ? 'TASK_REVIEW_REQUESTED' : 'TASK_PROGRESS'
      this.appendEventInner(task.projectId, eventType, input.taskId, input.sessionId, {
        status: input.status,
        note: input.note ?? null,
        // 阻塞三件套同时进事件（历史留全量）；表里那份是**当前投影**，解除时会被清空
        ...(blocked !== undefined ? { blocked } : {}),
      })
      if (input.evidence !== undefined && input.evidence.length > 0) {
        const merged = [...new Set([...task.evidence, ...input.evidence])]
        this.db.prepare('UPDATE project_tasks SET evidence = ? WHERE task_id = ?').run(JSON.stringify(merged), input.taskId)
        this.appendEventInner(task.projectId, 'EVIDENCE_ATTACHED', input.taskId, input.sessionId, { evidence: input.evidence })
      }
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  /**
   * 申请完成。**这是唯一能把任务置为 completed 的入口**，且要求：
   * ① 当前状态是 `review`（先自证，再申请）；② 至少一条证据。
   *
   * ⚠ 这里的「验收」是**结构验收**（状态机 + 证据非空），不是内容验收。
   * 内容验收要外部验证器（测试跑没跑过），本版不做——但接口留在这里，
   * 免得将来又要改一次状态机。
   */
  completeTask(input: { taskId: string; sessionId: string; expectedRevision: number; evidence: string[] }): Task {
    const task = this.getTaskInner(input.taskId)
    if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
    assertRevision(input.expectedRevision, `任务 ${input.taskId}`)
    assertSessionId(input.sessionId, `完成任务 ${input.taskId}`)
    if (input.evidence.length === 0) {
      throw new StateError('完成必须带证据（命令输出 / 文件路径 / 测试结果）——不许自己宣布干完了')
    }
    if (task.status !== 'review') {
      throw new StateError(`任务 ${input.taskId} 当前 ${task.status}，不能直接完成——先报到 review（自证），再申请完成`)
    }
    const ts = nowIso()
    return tx(this.db, () => {
      const merged = [...new Set([...task.evidence, ...input.evidence])]
      const res = this.db
        .prepare(
          `UPDATE project_tasks
           SET status = 'completed', evidence = ?, revision = revision + 1, updated_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(JSON.stringify(merged), ts, input.taskId, input.expectedRevision)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      this.appendEventInner(task.projectId, 'TASK_COMPLETED', input.taskId, input.sessionId, { evidence: input.evidence })
      // 依赖驱动：完成一个任务后，把它解锁的 draft 任务推到 ready
      this.unlockDependentsInner(task.projectId)
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  /** 依赖驱动状态推进：draft 且依赖已满足 ⇒ ready。返回被推进的 taskId。 */
  private unlockDependentsInner(projectId: string): string[] {
    const rows = this.db
      .prepare(`SELECT task_id, dependencies FROM project_tasks WHERE project_id = ? AND status = 'draft'`)
      .all(projectId) as any[]
    const unlocked: string[] = []
    for (const r of rows) {
      const deps = parseJsonArray(r.dependencies)
      if (this.depsSatisfiedInner(deps)) {
        this.db.prepare(`UPDATE project_tasks SET status = 'ready', revision = revision + 1 WHERE task_id = ?`).run(r.task_id)
        unlocked.push(r.task_id)
      }
    }
    return unlocked
  }

  // ─────────────────────── 事件与快照 ───────────────────────

  appendEvent(projectId: string, eventType: string, data: Record<string, unknown> = {}, taskId?: string, actorSessionId?: string): ProjectEvent {
    return tx(this.db, () => {
      this.appendEventInner(projectId, eventType, taskId ?? null, actorSessionId ?? null, data)
      this.refreshSnapshotInner(projectId)
      const row = this.db.prepare('SELECT * FROM project_events WHERE project_id = ? ORDER BY sequence DESC LIMIT 1').get(projectId) as any
      return this.toEvent(row)
    })
  }

  getEvents(projectId: string, afterSequence = 0, limit = 200): ProjectEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM project_events WHERE project_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(projectId, afterSequence, limit) as any[]
    return rows.map((r) => this.toEvent(r))
  }

  private toEvent(r: any): ProjectEvent {
    let data: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(r.data)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch {
      // 坏 JSON 不该让整条日志不可读
    }
    return {
      sequence: Number(r.sequence),
      projectId: r.project_id,
      eventType: r.event_type,
      taskId: r.task_id,
      actorSessionId: r.actor_session_id,
      data,
      createdAt: r.created_at,
    }
  }

  /**
   * 追加事件。**这里是所有 undefined 的最后一关**：
   * 三个 nullable 参数一律归一化成 `null` 再进 SQL。
   * 理由：node:sqlite 只接受 null/number/string/bigint/Uint8Array，`undefined` 会崩，
   * 而崩点在 SQL 层、错误消息只报「parameter N」——**指向不了调用方漏了哪个参数**。
   * 归一化放在这一处，任何调用路径都不会再把这个错漏到 SQL 层。
   */
  private appendEventInner(
    projectId: string,
    eventType: string,
    taskId: string | null,
    actorSessionId: string | null,
    data: Record<string, unknown>,
  ): void {
    const safeTaskId = typeof taskId === 'string' && taskId !== '' ? taskId : null
    const safeActor = typeof actorSessionId === 'string' && actorSessionId !== '' ? actorSessionId : null
    this.db
      .prepare(
        `INSERT INTO project_events (project_id, event_type, task_id, actor_session_id, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(projectId, eventType, safeTaskId, safeActor, JSON.stringify(data ?? {}), nowIso())
  }

  /**
   * 读快照。**除了 payload，还要带回 `snapshot_sequence`**——恢复协议是
   * 「载入快照 + 重放它之后的事件」（主人 2026-11-15 文档 §7 第 2 步），
   * 而 payload 里没有事件序号，光有 counts 就不知道从哪续。
   * 表列与 payload 不重复存同一份数据：序号只住列里，读时合并出来。
   */
  getSnapshot(projectId: string): Record<string, unknown> | null {
    const r = this.db
      .prepare('SELECT snapshot_sequence, project_revision, payload, updated_at FROM project_snapshots WHERE project_id = ?')
      .get(projectId) as any
    if (r === undefined) return null
    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(r.payload)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      payload = parsed as Record<string, unknown>
    } catch {
      return null
    }
    return {
      ...payload,
      snapshot_sequence: Number(r.snapshot_sequence),
      project_revision: Number(r.project_revision),
      updated_at: r.updated_at,
    }
  }

  /** 从事件全量重建快照——**这就是「快照可重建」的兑现**，也是恢复对账的工具。 */
  rebuildSnapshot(projectId: string): Record<string, unknown> {
    return tx(this.db, () => {
      this.refreshSnapshotInner(projectId)
      return this.getSnapshot(projectId) ?? {}
    })
  }

  private refreshSnapshotInner(projectId: string): void {
    const project = this.getProjectInner(projectId)
    if (project === null) return
    const tasks = this.listTasks(projectId)
    const counts = {
      total: tasks.length,
      completed: tasks.filter((t) => t.status === 'completed').length,
      active: tasks.filter((t) => t.status === 'claimed' || t.status === 'in_progress').length,
      review: tasks.filter((t) => t.status === 'review').length,
      blocked: tasks.filter((t) => t.status === 'blocked').length,
      ready: tasks.filter((t) => t.ready).length,
    }
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(sequence), 0) AS seq FROM project_events WHERE project_id = ?')
      .get(projectId) as any
    const payload = {
      projectId,
      title: project.title,
      goal: project.goal,
      goalSource: project.goalSource,
      projectRevision: project.revision,
      counts,
      nextReadyTasks: tasks
        .filter((t) => t.ready)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, 5)
        .map((t) => ({ taskId: t.taskId, title: t.title, status: t.status })),
      activeTasks: tasks
        .filter((t) => t.status === 'claimed' || t.status === 'in_progress' || t.status === 'review')
        .map((t) => ({ taskId: t.taskId, title: t.title, status: t.status, ownerSessionId: t.ownerSessionId })),
      blockedTasks: tasks
        .filter((t) => t.status === 'blocked')
        // v3：三件套进快照——注入层只靠 `reviewAt` 判「该不该出声」，
        // `nextAction` 在出声时一并显示。`blockedReason` 不进快照：它不改变动作
        // （「我知道它卡着」就够了），要看去 `project_list_tasks`。
        .map((t) => ({ taskId: t.taskId, title: t.title, nextAction: t.nextAction, reviewAt: t.reviewAt })),
    }
    this.db
      .prepare(
        `INSERT INTO project_snapshots (project_id, snapshot_sequence, project_revision, payload, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           snapshot_sequence = excluded.snapshot_sequence,
           project_revision  = excluded.project_revision,
           payload           = excluded.payload,
           updated_at        = excluded.updated_at`,
      )
      .run(projectId, Number(seqRow.seq), project.revision, JSON.stringify(payload), nowIso())
  }
}
