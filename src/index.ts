/**
 * dsh-project-state — 跨 Session 的项目权威状态中心
 *
 * ## 为什么要有它（2026-11-15 主人架构文档 + 当天的事故）
 *
 * 会话是**执行历史**，不是**项目状态**。压缩只该重建模型的工作上下文，
 * 不该威胁项目连续性。但在本插件之前，「项目在哪、做到哪、下一步做什么」
 * 全靠压缩摘要携带——而摘要有三个结构性缺陷：
 *   ① 它由模型自己写，**我的理解一旦写进去就升级成「既定背景」，不再被质疑**；
 *   ② 它记的是「主人说了什么」，不是「这东西是什么」；
 *   ③ 同一天多次压缩会撞同一标题进合并路径（append-only，但段级无 sessionId）。
 *
 * ⇒ 本插件把项目状态从对话上下文里剥离，落进 SQLite：
 *   **事件日志是历史事实，快照是投影，`pre-step` 每步从库重建上下文。**
 *
 * ## 这条链路（主人指定要打通的那条）
 *
 * ```
 * agent/pre-step → 读快照 + 本 session 的任务 → 注入 <project_context>
 *                              ↓
 *                     模型用 project_* 工具执行
 *                              ↓
 *          appendEvent + 更新投影（同事务，CAS 防并发）
 *                              ↓
 *                  下一轮 pre-step 读到新状态
 * ```
 *
 * ## 不做什么
 * - **不做 DSH Agent Team 的替代品**：Team 管一个 Root Session 内的协作，本插件管跨 Session。
 * - **不做内容验收**：`completeTask` 只做结构验收（状态机 + 证据非空），跑没跑过测试要外部验证器。
 * - **不碰会话历史**：压缩归 `dsh-agent-memory` / compaction 插件，这里只提供权威状态。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { openStateDb, TASK_STATUSES, type TaskStatus } from './db.ts'
import { ProjectStore, StateError, StaleRevisionError, classifyAcceptance, type Task, type SessionLink } from './store.ts'
import { renderProjectContext, type SnapshotView } from './context.ts'

export const name = 'project-state'

/** 需要工具面（注册工具）与工作目录（定位 cwd，用于 session→project 兜底）。 */
export const inject = ['tools', 'workingDirectory'] as const

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-project-state': { kind: 'dsh-project-state'; form: 'context' }
  }
}

export interface Config {
  enabled: boolean
  /** 状态库路径；缺省 `<DSH_HOME>/project-state.db` */
  dbPath: string
  /** 是否每步注入项目上下文 */
  injectEnabled: boolean
  /**
   * 是否允许按工作目录**自动**把 session 关联到项目。
   *
   * 为什么必须有这条：如果关联只能靠模型主动调 `project_register_session`，
   * 那本插件等于把「通道存在但没人强制它被走」原样搬过来——而这正是它要治的病。
   * 自动关联的判据是 **session 的 cwd 落在某个 active 项目的 workspace 里**，
   * 不是「随便挑一个项目」：指错对象比不注入更糟。
   */
  autoAttach: boolean
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  dbPath: z.string().default(''),
  injectEnabled: z.boolean().default(true),
  autoAttach: z.boolean().default(true),
})

/**
 * 工具输出统一成一段文本——对模型来说足够，且省掉一层 schema 维护成本。
 *
 * 返回 `any` 是**刻意的**：`defineTool` 的输出泛型要求 `required: true` 字面量类型，
 * 而这里的形状是固定的 `{text: string}`，为它铺一套泛型推导没有收益、只有噪音。
 * 运行时形状由这个函数唯一决定（唯一的构造点），所以不会漂。
 */
function textOut(): any {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', required: true } },
    },
    render: (_args: unknown, value: any) => [{ type: 'text', text: String(value?.text ?? '') }],
  }
}

/** 把异常渲染成模型能读懂的一句话，而不是让它看见栈。 */
function renderError(error: unknown): string {
  if (error instanceof StaleRevisionError) {
    return `❌ ${error.message}。先用 project_get_status 取最新 revision 再重试——不要沿用旧值。`
  }
  if (error instanceof StateError) return `❌ ${error.message}`
  return `❌ ${error instanceof Error ? error.message : String(error)}`
}

function taskLine(t: Task): string {
  const deps = t.dependencies.length > 0 ? ` ← 依赖 ${t.dependencies.join(',')}` : ''
  const own = t.ownerSessionId !== null ? ` @${t.ownerSessionId}` : ''
  return `${t.taskId} [${t.status}] rev${t.revision} ${t.title}${deps}${own}`
}

/**
 * 把「何时再看」解析成绝对 ISO 时刻（v3）。
 *
 * 接受 ISO 时刻与相对写法 `+30m` / `+2h` / `+1d` / `+1w`。
 *
 * **为什么必须解析成绝对值**：`reviewAt` 是**判据性**的——注入层按它判「这条阻塞该不该
 * 出声」。存相对写法会让「什么时候到期」随「何时读取」漂移（同一个 `+2h`，今天读是两
 * 小时后、明天读还是两小时后 ⇒ 永远不到期）。这条教训与记忆插件的 `reviewAfter` 同源。
 *
 * **非法值 fail-loud**：这是工具参数路径（我此刻的意图），静默兜底成「永不复查」会让
 * 一条阻塞变成静默的——正是 v2 的毛病。数据路径（读旧库）才走容错。
 */
function parseReviewAt(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (s === '') throw new StateError('reviewAt 不能为空——它就是「何时再看」，缺了这条阻塞会永远不出声')
  const rel = /^\+(\d+)([mhdw])$/.exec(s)
  if (rel !== null) {
    const n = Number(rel[1])
    const unit = rel[2]
    const per = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 604_800_000
    return new Date(Date.now() + n * per).toISOString()
  }
  const ms = Date.parse(s)
  if (Number.isNaN(ms)) {
    throw new StateError(`reviewAt 认不出：${JSON.stringify(raw)}（接受 ISO 时刻，或 +30m / +2h / +1d / +1w）`)
  }
  return new Date(ms).toISOString()
}

/**
 * 对外 Service：**只暴露一个方法**。
 *
 * ## 为什么要有它
 *
 * 插件自己注入的 `<project_context>` 只覆盖**会话 cwd**。但我经常在别的目录里干活
 *（期货工程在另一个盘），那时拿不到项目状态——而 `dsh-project-orientation` 的
 * `project_orient(path)` 恰恰能按任意路径取「这个工程是什么」。两者一接上就是互补：
 * **一个是自动的（cwd），一个是按需的（任意路径）**。
 *
 * ## 为什么接口这么小
 *
 * 最小接口 = 最小耦合。别的插件将来要更多能力再加方法，
 * 不要一上来把整个 store 摊出去——那样任何内部改动都会变成跨插件破坏性变更。
 */
export interface ProjectStateService {
  /** 这个目录是哪个 active 项目的 workspace？没有则 null（**不猜**）。 */
  resolveProjectByPath(cwd: string): {
    projectId: string
    title: string
    goal: string
    goalSource: string
    counts: Record<string, number>
    readyTasks: { taskId: string; title: string; status: string }[]
    blockedTasks: { taskId: string; title: string }[]
  } | null
  readonly name: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 可选服务：没装本插件时消费方要能降级（`ctx.projectState?`）。 */
    projectState?: ProjectStateService
  }
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return

  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dbPath = config.dbPath !== '' ? config.dbPath : join(dshHome, 'project-state.db')
  if (dbPath !== ':memory:') {
    try {
      mkdirSync(dirname(dbPath), { recursive: true })
    } catch {
      // 建目录失败不该让插件起不来——openStateDb 会给出真实错误
    }
  }

  const db = openStateDb(dbPath)
  const store = new ProjectStore(db)

  // ───────────────────── 对外服务 ─────────────────────

  ctx.provide('projectState', {
    name: 'project-state',
    resolveProjectByPath(cwd: string) {
      const hits = store.findProjectsByWorkspace(cwd)
      const project = hits[0]
      if (project === undefined) return null
      const snapshot = store.getSnapshot(project.projectId) as { counts?: Record<string, number> } | null
      const tasks = store.listTasks(project.projectId)
      return {
        projectId: project.projectId,
        title: project.title,
        goal: project.goal,
        goalSource: project.goalSource,
        counts: snapshot?.counts ?? {},
        readyTasks: tasks
          .filter((t) => t.ready)
          .slice(0, 5)
          .map((t) => ({ taskId: t.taskId, title: t.title, status: t.status })),
        blockedTasks: tasks
          .filter((t) => t.status === 'blocked')
          .map((t) => ({ taskId: t.taskId, title: t.title, nextAction: t.nextAction, reviewAt: t.reviewAt })),
      }
    },
  } satisfies ProjectStateService)

  // ───────────────────── pre-step 注入 ─────────────────────

  /**
   * 每会话已注入的标记。**压缩后必须清掉**——否则「压缩前注入过一次」会让压缩后
   * 永远不再注入，正好落进这个插件要解决的坑里。
   */
  const injected = new Set<string>()

  /**
   * 取会话当前工作目录。**必须走宿主的 `workingDirectory` 服务**，不能用 `session.cwd`：
   * 后者是 Session 创建时的静态元数据，缺省时为空（2026-11-15 我在这里栽了一次——
   * 正确写法就在兄弟插件 `dsh-project-orientation/src/inject.ts:75`，我没看）。
   *
   * `ensure` 是异步且带 signal 的：它可能在需要时建目录，所以必须传 signal 支持取消。
   */
  async function resolveCwd(agent: unknown, signal: AbortSignal): Promise<string | null> {
    try {
      const cwd = await (
        ctx as unknown as { workingDirectory: { ensure(a: unknown, s: AbortSignal): Promise<string> } }
      ).workingDirectory.ensure(agent, signal)
      return typeof cwd === 'string' && cwd !== '' ? cwd : null
    } catch {
      return null
    }
  }

  /** 每个 session 只诊断一次失败原因，避免每步刷日志（失败必须响，但不该变成噪音）。 */
  const diagnosed = new Set<string>()

  /**
   * 按工作目录自动关联 session→project。返回 null 表示「不该挂」（目录不属于任何项目）。
   *
   * **为什么不让模型自己注册**：那样等于把「通道存在但没人走」原样搬过来。
   * **为什么按目录而不是「唯一项目」**：这台机器上有两个工程（`E:\alice` 与期货仓），
   * 靠「只有一个 active 项目」猜会挂错对象，而**挂错比不挂更糟**——注入存在的理由就是治前提失真。
   */
  async function autoAttachSession(agent: unknown, signal: AbortSignal): Promise<SessionLink | null> {
    const session = (agent as {
      session?: {
        id?: unknown
        header?: {
          parentSession?: unknown
          delegationDepth?: unknown
          origin?: unknown
          agentPreset?: unknown
        }
      }
    })?.session
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (sessionId === '') return null

    const cwd = await resolveCwd(agent, signal)
    if (cwd === null) {
      if (!diagnosed.has(sessionId)) {
        diagnosed.add(sessionId)
        // 拿不到 cwd ⇒ 自动关联这条路径等于关着。这是**必须响**的失败：
        // 静默的话现象就是「插件装了、什么都不注入」，跟没装一模一样。
        ctx.logger?.warn?.(`[project-state] session ${sessionId} 拿不到工作目录，自动关联跳过`)
      }
      return null
    }

    const candidates = store.findProjectsByWorkspace(cwd)
    if (candidates.length === 0) {
      if (!diagnosed.has(sessionId)) {
        diagnosed.add(sessionId)
        ctx.logger?.info?.(`[project-state] ${cwd} 不属于任何 active 项目，不注入`)
      }
      return null
    }
    const project = candidates[0]!

    // ⚠ **lineage 在 `session.header` 上，不在 `session` 上**（2026-11-15 栽了一次：
    //   用了 `session.parentSession`，永远是 undefined ⇒ 子代理被判成 root·lead，
    //   由白纸子代理验收时当场报出来）。
    const header = session?.header
    const parentSessionId = typeof header?.parentSession === 'string' ? header.parentSession : null
    /** 子代理判据：`origin === 'subagent'` 是 DSH 的直接标记；`delegationDepth > 0` 是等价证据。 */
    const isSubagent = header?.origin === 'subagent'
      || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
    const agentPreset = typeof header?.agentPreset === 'string' ? header.agentPreset : null

    // root 解析：父子链经过本插件建立的映射时，直接用父的 root（支持多层）；
    // 否则退化为「parent 就是 root」（DSH 的子代理通常只有一层）。
    // 完全拿不到 parent 时（信息不足）**仍挂上、但不冒充 root**——
    // 子代理最需要项目上下文，宁可口径标注为「root 未知」，也不能挂错身份。
    let rootSessionId = sessionId
    if (parentSessionId !== null) {
      const parentLink = store.getSessionLink(parentSessionId)
      rootSessionId = parentLink !== null ? parentLink.rootSessionId : parentSessionId
    }
    const role = isSubagent ? 'worker' : rootSessionId === sessionId ? 'lead' : 'worker'

    try {
      return store.registerSession({
        sessionId,
        projectId: project.projectId,
        rootSessionId,
        parentSessionId,
        agentPreset,
        role,
        auto: true,
      })
    } catch (error) {
      // 自动关联失败不该让这一步的模型调用挂掉，但**必须留痕**——否则又是静默失败
      if (!diagnosed.has(sessionId)) {
        diagnosed.add(sessionId)
        ctx.logger?.warn?.(`[project-state] session ${sessionId} 自动关联到 ${project.projectId} 失败: ${String(error)}`)
      }
      return null
    }
  }

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    if (!config.injectEnabled) return decision

    const sessionId = agent.session.id
    if (injected.has(sessionId)) return decision

    let link = store.getSessionLink(sessionId)
    if (link === null && config.autoAttach) link = await autoAttachSession(agent, signal)
    if (link === null) {
      // 没有项目关联 ⇒ 不注入（空话比没有更糟）。
      // ⚠ **但不记 injected**：会话常先于项目存在（先开会话、后建项目），
      // 记了会让那次「后来建的项目」永远不生效——而这恰好是最常见的一条路径。
      // 代价是每步一次 SQLite 主键查询（<0.1ms），换的是这条路径真的能用。
      return decision
    }

    const snapshot = store.getSnapshot(link.projectId) as SnapshotView | null
    if (snapshot === null) {
      // 关联存在但快照缺失（异常态）⇒ 补建一次，仍不记 injected，让它下次能正常注入
      try {
        store.rebuildSnapshot(link.projectId)
      } catch {
        // 补建失败不该影响模型调用
      }
      return decision
    }

    // ── 对账：会话行上的任务指针若指向**别的项目**的任务，那是数据漂移 ──
    //
    // 派生（下面那段）保证「显示出来的」一定属于本项目，但派生**不能发现漂移**——
    // 漂移留在库里，下一次谁再读这列就再串一次台。所以这里主动比一次：
    // 不一致 ⇒ 落 PROJECT_CONTEXT_MISMATCH 事件 + 清掉那个指针（同一事务）。
    // 修完之后它只会在「历史上真的串过台的会话」上触发一次，随后自愈，不产生每步噪音。
    if (link.assignedTaskId !== null) {
      const ptrTask = store.getTask(link.assignedTaskId)
      if (ptrTask !== null && ptrTask.projectId !== link.projectId) {
        try {
          store.recordContextMismatch({
            projectId: link.projectId,
            sessionId,
            taskId: ptrTask.taskId,
          })
        } catch {
          // 对账失败不该影响模型调用——但它是异常，留一条日志而不是静默吞掉
          ctx.logger?.warn?.(
            `[project-state] 注入归属对账失败：task=${ptrTask.taskId} project=${link.projectId}`,
          )
        }
      }
    }

    // myTask 从**任务行**派生（本项目 + owner 是自己 + 未终结）。
    //
    // ⚠ 不读 `link.assignedTaskId`（2026-11-16 事故）：那是一列**裸任务 id、没有项目归属**，
    //   而 `claimTask` 会无条件覆盖它。于是本会话 link.projectId = alice、却在 alice 的
    //   注入里显示「你的任务：p2 …」——p2 属于 probe-v42。两个读数（注入说 p2 待验收 /
    //   `project_get_status alice` 说 0 待验收）当场矛盾，而没有东西去对账。
    //   权威记在 `project_tasks.owner_session_id`，项目归属记在 `project_tasks.project_id`，
    //   所以派生一定要走任务行本身。
    const myTask =
      store
        .listTasks(link.projectId)
        .find(
          (t) => t.ownerSessionId === sessionId && t.status !== 'completed' && t.status !== 'cancelled',
        ) ?? null
    const digest = renderProjectContext({ snapshot, link, myTask })

    signal.throwIfAborted()
    const message = createUserMessage({
      content: [{ type: 'text', text: digest }],
      source: { kind: 'dsh-project-state', form: 'context' },
    })
    injected.add(sessionId)
    // 尾追加（缓存友好）：动态注入统一放在批次末尾，避免插在历史中部破坏前缀缓存。
    return { kind: 'enter', messages: [...decision.messages, message] }
  })

  /** 压缩结束 ⇒ 清标记，让下一轮重建上下文。**这是本插件相对压缩摘要的核心优势。** */
  ctx.on('session/event', (session: { id: string }, event: { type?: string }) => {
    if (event?.type === 'compaction/end') injected.delete(session.id)
  })

  // ───────────────────────── 工具 ─────────────────────────

  const tools: ToolDefinition[] = []

  tools.push(
    defineTool({
      name: 'project_create',
      description:
        '新建项目。goal（这个项目在做什么）与 goalSource（它出自哪句原文）都必填——'
        + '没有出处的 goal 就是脑补，会和原文长得一模一样而无法区分（2026-11-15 栽过）。'
        + 'workspace 填这个项目的工作目录（绝对路径），填了以后该目录下的 session 会被自动关联进来；'
        + '不填则只能靠 project_register_session 显式关联。',
      parameters: {
        projectId: { type: 'string', description: '项目 id，如 P001' },
        title: { type: 'string', description: '项目标题' },
        goal: { type: 'string', description: '这个项目在做什么（一句话）' },
        goalSource: { type: 'string', description: 'goal 的出处，如 "PURPOSE.md:3" 或 "statement:2026-11-13 22:33"' },
        workspace: { type: 'string', description: '项目工作目录绝对路径（可选，但填了才会自动关联 session）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const p = store.createProject({
            projectId: args.projectId,
            title: args.title,
            goal: args.goal,
            goalSource: args.goalSource,
            workspace: args.workspace ?? null,
          })
          const ws = p.workspace !== null ? `\n工作目录：${p.workspace}（该目录下的 session 会自动关联进来）` : '\n工作目录：未设（只能用 project_register_session 显式关联）'
          return { text: `✅ 项目 ${p.projectId} 已建 · ${p.title}\n目标：${p.goal}\n出处：${p.goalSource}${ws}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_register_session',
      description: '把当前（或指定）Session 关联到一个项目。Subagent 必须与它的 root 用同一个 projectId。',
      parameters: {
        projectId: { type: 'string', description: '项目 id' },
        sessionId: { type: 'string', description: '要关联的 session id' },
        rootSessionId: { type: 'string', description: 'root session id（自己就是 root 时填自己）' },
        role: { type: 'string', description: 'root 或 worker' },
        agentPreset: { type: 'string', description: 'agent 预设名（可选）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const link = store.registerSession({
            sessionId: args.sessionId,
            projectId: args.projectId,
            rootSessionId: args.rootSessionId,
            role: args.role ?? 'worker',
            agentPreset: args.agentPreset ?? null,
          })
          return { text: `✅ ${link.sessionId} → ${link.projectId}（${link.role}，root ${link.rootSessionId}）` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_create_task',
      description:
        '建任务。有未完成的依赖 ⇒ 自动 draft；依赖已满足 ⇒ 自动 ready。'
        + '任务完成时，依赖它的任务会被自动推到 ready（规则驱动，不靠模型改）。',
      parameters: {
        taskId: { type: 'string', description: '任务 id，如 T001' },
        projectId: { type: 'string', description: '项目 id' },
        title: { type: 'string', description: '任务标题' },
        dependencies: { type: 'string', description: '依赖的任务 id，逗号分隔（可空）' },
        acceptance: { type: 'string', description: '验收条件，用 / 分隔（可空）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const split = (s: unknown): string[] =>
            typeof s === 'string' && s.trim() !== '' ? s.split(/[;；\n]/).map((x) => x.trim()).filter((x) => x !== '') : []
          const t = store.createTask({
            taskId: args.taskId,
            projectId: args.projectId,
            title: args.title,
            dependencies: split(args.dependencies),
            acceptance: split(args.acceptance),
          })
          // 验收条件能不能被机器判——**在声明时刻就报**，不留到交付时刻才发现。
          // 理由见 store.ts 的 classifyAcceptance：unsupported 是静默降级，
          // 它在 reconcile 里只是一个问号、在 completeTask 里只是把强度降成「部分」，
          // 而那时活已经干完了。写错语法的判据 = 一条没人执行的判据。
          let accReport = ''
          if (t.acceptance.length > 0) {
            const cls = classifyAcceptance(t.acceptance)
            accReport = `\n机器可判验收 ${cls.judgeable.length}/${t.acceptance.length} 条`
            if (cls.unjudgeable.length > 0) {
              accReport +=
                `\n⚠ ${cls.unjudgeable.length} 条**机器判不了**，只会被当声明：`
                + cls.unjudgeable.map((u) => `「${u.condition}」`).join(' · ')
                + '\n  这意味着不会有任何机制替你验它们，完成时的验证强度只会是「部分」。'
                + '\n  可行写法：file:<path> / min_lines:<path>:<n> / time_span:<path>:<start>:<end> / max_gap_days:<path>:<col>:<n> / json_key:<path>:<key>'
                + '\n  （若你确信语法没错，那多半是**运行中的进程还在用旧构建**——重启后才生效。）'
            }
          }
          return { text: `✅ ${taskLine(t)}${accReport}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_get_status',
      description: '读项目当前状态：目标、进度计数、可开始的任务、进行中的任务、阻塞项。**每次改状态前先调它取最新 revision。**',
      parameters: { projectId: { type: 'string', description: '项目 id' } },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const snap = store.getSnapshot(args.projectId) as any
          if (snap === null) return { text: `❌ 项目 ${args.projectId} 没有快照——项目存在吗？` }
          const c = snap.counts ?? {}
          const lines = [
            `项目 ${snap.projectId} · ${snap.title}`,
            `目标：${snap.goal}`,
            `出处：${snap.goalSource}`,
            `进度：${c.completed ?? 0}/${c.total ?? 0} 完成 · ${c.active ?? 0} 进行中 · ${c.review ?? 0} 待验收 · ${c.blocked ?? 0} 阻塞 · ${c.ready ?? 0} 可开始`,
          ]
          if ((snap.nextReadyTasks ?? []).length > 0)
            lines.push(`可开始：${snap.nextReadyTasks.map((t: any) => `${t.taskId} ${t.title}`).join(' · ')}`)
          if ((snap.activeTasks ?? []).length > 0)
            lines.push(`进行中：${snap.activeTasks.map((t: any) => `${t.taskId}[${t.status}]${t.ownerSessionId ? ' @' + t.ownerSessionId : ''}`).join(' · ')}`)
          if ((snap.blockedTasks ?? []).length > 0) {
            // 主动查询看**全量**，不走注入层「到期才出声」的判据——查的时候我就想知道全部。
            // 显式标出复查时刻：它是「这条什么时候会自己冒到注入里」的答案。
            const rows = (snap.blockedTasks as { taskId: string; title: string; reviewAt?: string | null }[]).map(
              (t) => `${t.taskId} ${t.title}${t.reviewAt !== undefined && t.reviewAt !== null ? `（复查 ${t.reviewAt}）` : ''}`,
            )
            lines.push(`阻塞：${rows.join(' · ')}`)
          }
          return { text: lines.join('\n') }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_list_tasks',
      description: '列任务（可只列某个状态的）。含 revision、依赖、owner、验收条件与已挂证据。',
      parameters: {
        projectId: { type: 'string', description: '项目 id' },
        status: { type: 'string', description: `只看这个状态（${TASK_STATUSES.join(' / ')}），可空` },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          let list = store.listTasks(args.projectId)
          if (typeof args.status === 'string' && args.status.trim() !== '') {
            list = list.filter((t) => t.status === args.status)
          }
          if (list.length === 0) return { text: '（没有匹配的任务）' }
          const lines = list.map((t) => {
            const acc = t.acceptance.length > 0 ? `\n    验收：${t.acceptance.join(' / ')}` : ''
            const ev = t.evidence.length > 0 ? `\n    证据：${t.evidence.join(' / ')}` : ''
            return `- ${taskLine(t)}${acc}${ev}`
          })
          return { text: lines.join('\n') }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_claim_task',
      description: '认领任务（必须带当前 revision）。认领后其它 Agent 不能再认领同一任务。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '认领者 session id' },
        revision: { type: 'number', description: '任务当前 revision' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const t = store.claimTask({
            taskId: args.taskId,
            sessionId: args.sessionId,
            expectedRevision: Number(args.revision),
          })
          return { text: `✅ 已认领 ${taskLine(t)}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_report_progress',
      description:
        '报进度：改状态（claimed/in_progress/review/blocked/failed/cancelled）并可附一句说明 + 证据。'
        + '⚠ 不能设成 completed——完成要走 project_complete_task。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '你的 session id' },
        revision: { type: 'number', description: '任务当前 revision' },
        status: { type: 'string', description: `新状态（${TASK_STATUSES.filter((s) => s !== 'ready' && s !== 'completed').join(' / ')}）` },
        note: { type: 'string', description: '一句话说明（可空）' },
        evidence: { type: 'string', description: '证据，/ 分隔（可空）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const ev =
            typeof args.evidence === 'string' && args.evidence.trim() !== ''
              ? args.evidence.split(/[;；\n]/).map((x: string) => x.trim()).filter((x: string) => x !== '')
              : undefined
          const t = store.updateTask({
            taskId: args.taskId,
            sessionId: args.sessionId,
            expectedRevision: Number(args.revision),
            status: args.status as TaskStatus,
            note: typeof args.note === 'string' ? args.note : undefined,
            ...(ev !== undefined ? { evidence: ev } : {}),
          })
          return { text: `✅ ${taskLine(t)}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_attach_evidence',
      description: '只挂证据、不改状态（文件路径 / 命令输出 / 测试结果）。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '你的 session id' },
        evidence: { type: 'string', description: '证据，/ 分隔' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const t = store.getTask(args.taskId)
          if (t === null) return { text: `❌ 任务 ${args.taskId} 不存在` }
          const ev = String(args.evidence ?? '')
            .split(/[;；\n]/)
            .map((x) => x.trim())
            .filter((x) => x !== '')
          if (ev.length === 0) return { text: '❌ 没给证据' }
          store.appendEvent(t.projectId, 'EVIDENCE_ATTACHED', { evidence: ev }, args.taskId, args.sessionId)
          return { text: `✅ 已挂证据到 ${args.taskId}：${ev.join(' / ')}\n（注意：只挂证据不改状态）` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_complete_task',
      description:
        '申请完成任务。要求当前状态已是 review，且必须带证据——不许自己宣布干完了。'
        + '⚠ 这是结构验收（状态机 + 证据非空），不是内容验收；测试跑没跑过要外部验证器。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '你的 session id' },
        revision: { type: 'number', description: '任务当前 revision' },
        evidence: { type: 'string', description: '证据，/ 分隔（至少一条）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const ev = String(args.evidence ?? '')
            .split(/[;；\n]/)
            .map((x) => x.trim())
            .filter((x) => x !== '')
          const outcome = store.completeTask({
            taskId: args.taskId,
            sessionId: args.sessionId,
            expectedRevision: Number(args.revision),
            evidence: ev,
          })
          const t = outcome.task
          // 完成会解锁依赖它的任务，把结果一并告诉模型
          const after = store.listTasks(t.projectId).filter((x) => x.ready)
          const unlocked = after.length > 0 ? `\n现在可开始：${after.map((x) => `${x.taskId} ${x.title}`).join(' · ')}` : ''
          // 验证强度必须回报：模型有权知道这次「完成」到底验到了什么程度，
          // 否则它会以为一切都验过了——那正是 v1–v3 的病根（只验证据非空）。
          const verif =
            outcome.verification === 'verified'
              ? `\n验证强度：已验（${t.acceptance.length} 条验收条件机器判定全部通过）`
              : outcome.verification === 'partial'
                ? `\n⚠ 验证强度：部分（${outcome.declarative.length} 条条件机器判不了，未核实：${outcome.declarative.map((d) => `「${d.condition}」`).join(' / ')}）——不许对外声称已验收`
                : `\n⚠ 验证强度：仅证据（该任务没写验收条件，这次完成**只确认了证据非空**，等同于未验收）`
          return { text: `✅ 完成 ${taskLine(t)}${verif}${unlocked}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_block_task',
      description: '报阻塞：卡在哪 + 下一步做什么 + 何时再看。三样都要，否则账单会说谎。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '你的 session id' },
        revision: { type: 'number', description: '任务当前 revision' },
        reason: { type: 'string', description: '卡在哪' },
        nextAction: { type: 'string', description: '下次要做什么' },
        reviewAt: { type: 'string', description: '何时再看（ISO 或 +2h / +1d）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const reviewAt = parseReviewAt(args.reviewAt)
          const t = store.updateTask({
            taskId: args.taskId,
            sessionId: args.sessionId,
            expectedRevision: Number(args.revision),
            status: 'blocked',
            note: `卡在：${args.reason}｜下一步：${args.nextAction}｜复查：${reviewAt}`,
            blocked: { reason: args.reason, nextAction: args.nextAction, reviewAt },
          })
          return {
            text: `✅ 已报阻塞 ${taskLine(t)}\n卡在：${args.reason}\n下一步：${args.nextAction}\n复查：${reviewAt}`
              + '\n（到期前它不会出现在每一步的注入里——只有「N 阻塞」那个计数会一直可见）',
          }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_release_task',
      description: '释放任务所有权（交给别人 / 放弃）。释放后回到 ready，别人可认领。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
        sessionId: { type: 'string', description: '你的 session id' },
        revision: { type: 'number', description: '任务当前 revision' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const t = store.getTask(args.taskId)
          if (t === null) return { text: `❌ 任务 ${args.taskId} 不存在` }
          if (t.revision !== Number(args.revision)) {
            return { text: `❌ revision 过期（库里 ${t.revision}，你给 ${args.revision}）——先 project_list_tasks 取最新` }
          }
          store.appendEvent(t.projectId, 'TASK_RELEASED', {}, args.taskId, args.sessionId)
          db.prepare(
            `UPDATE project_tasks SET status = 'ready', owner_session_id = NULL,
             revision = revision + 1, updated_at = ? WHERE task_id = ?`,
          ).run(new Date().toISOString(), args.taskId)
          db.prepare('UPDATE project_sessions SET assigned_task_id = NULL WHERE session_id = ? AND assigned_task_id = ?').run(
            args.sessionId,
            args.taskId,
          )
          store.rebuildSnapshot(t.projectId)
          const after = store.getTask(args.taskId)!
          return { text: `✅ 已释放 ${taskLine(after)}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  // ─────────────────────── v4：外部操作日志 / 恢复 / 对账 ───────────────────────

  tools.push(
    defineTool({
      name: 'project_record_operation',
      description:
        '记一条外部操作及其回执。凡产生外部副作用的动作（拉数据 / 跑命令 / 写远端 / 调接口 / 删文件）都要记：'
        + '**没有回执，就没有任何东西能揭穿静默失败**。特别是「接口不报错但静默降级」「超时不知道成没成」这类。',
      parameters: {
        projectId: { type: 'string', description: '项目 id（给了 taskId 可省，会从任务推出）' },
        taskId: { type: 'string', description: '关联任务 id（可空）' },
        kind: { type: 'string', description: '类型：fetch / run / write / delete / call' },
        target: { type: 'string', description: '外部对象：URL / 绝对路径 / 服务名 / 节点' },
        receipt: { type: 'string', description: '回执（JSON 字符串）：状态码 / 行数 / 字节数 / 返回摘要。没回执就别编，留空' },
        status: { type: 'string', description: 'ok / failed / unknown（超时成没成不知道就填 unknown，别硬猜）' },
        sessionId: { type: 'string', description: '你的 session id' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          let projectId: string | undefined = args.projectId
          if (projectId === undefined && args.taskId !== undefined) {
            projectId = store.getTask(args.taskId)?.projectId
          }
          if (typeof projectId !== 'string' || projectId === '') {
            return { text: '❌ 需要 projectId（或给一个存在的 taskId 让我推出来）' }
          }
          let receipt: Record<string, unknown> = {}
          if (typeof args.receipt === 'string' && args.receipt.trim() !== '') {
            try {
              const parsed = JSON.parse(args.receipt)
              if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                receipt = parsed as Record<string, unknown>
              } else {
                receipt = { value: parsed }
              }
            } catch (e) {
              // 回执本身坏掉也是信息——记下来，别丢
              receipt = { _parseError: (e as Error).message, _raw: args.receipt }
            }
          }
          const op = store.recordOperation({
            projectId,
            taskId: args.taskId,
            kind: args.kind,
            target: args.target,
            receipt,
            status: args.status,
            actorSessionId: args.sessionId,
          })
          return {
            text: `✅ 已记外部操作 ${op.opId}\n类型：${op.kind}｜目标：${op.target}｜状态：${op.status}`
              + `\n回执：${Object.keys(op.receipt).length === 0 ? '（空——记了操作但外部没给回执，这是**可查询的缺席**）' : JSON.stringify(op.receipt)}`,
          }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_list_operations',
      description: '查外部操作记录（最近优先）。恢复时用它回答「这个任务到底对外部世界做过什么、结果如何」。',
      parameters: {
        taskId: { type: 'string', description: '按任务过滤' },
        projectId: { type: 'string', description: '按项目过滤' },
        limit: { type: 'number', description: '条数，默认 50' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const ops = store.listOperations({
            taskId: args.taskId,
            projectId: args.projectId,
            limit: args.limit === undefined ? undefined : Number(args.limit),
          })
          if (ops.length === 0) return { text: '（无外部操作记录）' }
          const lines = ops.map(
            (o) =>
              `· ${o.opId} ${o.kind} ${o.target} → ${o.status}`
              + `${Object.keys(o.receipt).length > 0 ? ` 回执=${JSON.stringify(o.receipt).slice(0, 120)}` : ' 回执=空'}`
              + ` （${o.createdAt}）`,
          )
          return { text: `外部操作 ${ops.length} 条：\n${lines.join('\n')}` }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_reclaim_leases',
      description:
        '回收过期租约：把「认领者已经消失、租约已过期」的任务解回 ready/draft。'
        + '不回收会造成静默死锁——别人认领会一直报「已被 X 认领」，而 X 早就不在了。'
        + '**恢复的第一步就该调它**。',
      parameters: {
        projectId: { type: 'string', description: '限定项目（省略=全部项目）' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const { reclaimed } = store.reclaimExpiredLeases(
            args.projectId === undefined ? {} : { projectId: args.projectId },
          )
          if (reclaimed.length === 0) return { text: '（没有过期租约）' }
          const lines = reclaimed.map(
            (r) =>
              `· ${r.taskId} ${r.title}：${r.previousStatus} → ${r.nextStatus}`
              + `（原认领者 ${r.ownerSessionId ?? '未知'}，租约 ${r.leaseExpiredAt} 已过期`
              + `${r.overdueMs === null ? '' : ` ${Math.round(r.overdueMs / 60000)} 分钟`}）`,
          )
          return {
            text: `♻ 回收 ${reclaimed.length} 条过期租约：\n${lines.join('\n')}`
              + '\n（只解死锁、不自动重新派活——派活是判断，判断归你）',
          }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  tools.push(
    defineTool({
      name: 'project_reconcile_task',
      description:
        '对账：拿外部事实核这个任务的状态，报出不一致（状态说完成了但验收不成立 / 证据指向的路径不存在 / 有失败的外部操作）。'
        + '**只报告不改状态**——改要判断。恢复跨会话时用它，别靠对话历史猜。',
      parameters: {
        taskId: { type: 'string', description: '任务 id' },
      },
      output: textOut(),
      execute: (async (args: any) => {
        try {
          const r = store.reconcileTask({ taskId: args.taskId })
          const accLines = r.acceptance.map(
            (a) => `  ${a.state === 'ok' ? '✓' : a.state === 'missing' ? '✗' : '?'} ${a.condition} —— ${a.detail}`,
          )
          const evLines = r.evidenceProbes.map(
            (p) => `  ${p.exists === true ? '✓' : p.exists === false ? '✗' : '·'} ${p.entry} —— ${p.note}`,
          )
          const driftBlock =
            r.drift.length === 0
              ? '\n状态与外部事实一致（未发现漂移）'
              : `\n⚠ 漂移 ${r.drift.length} 处：\n${r.drift.map((d) => `  · ${d}`).join('\n')}`
          return {
            text:
              `对账 ${r.taskId}（当前 ${r.status}）`
              + `\n验收条件 ${r.acceptance.length} 条：\n${accLines.join('\n') || '  （未声明）'}`
              + `\n证据 ${r.evidenceProbes.length} 条：\n${evLines.join('\n') || '  （无）'}`
              + `\n外部操作 ${r.operations.length} 条`
              + driftBlock,
          }
        } catch (e) {
          return { text: renderError(e) }
        }
      }) as never,
    }) as ToolDefinition,
  )

  for (const tool of tools) ctx.tools.register(tool)
}
