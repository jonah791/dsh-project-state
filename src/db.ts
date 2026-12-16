/**
 * db.ts — 项目状态库（SQLite，用 Node 24 内置的 `node:sqlite`）
 *
 * ## 设计判据（2026-11-15 主人给的架构文档 + 我今天栽过的坑）
 *
 * **① 事件日志是审计历史，快照是当前项目/任务行的物化聚合。**
 *   ⇒ 业务写命令在同一事务里更新行、追加事件并重算投影/水位。事件载荷不足以还原全部行，
 *   本版不承诺事件重放恢复；`rebuildSnapshot` 只从当前行重算，不重放事件。
 *
 * **② `goal` 只能来自工程正本，`goal_source` 必填。**
 *   2026-11-15 我按「爆发后的延续」的错理解写完整份研究协议，
 *   根因就是「这个策略是什么」从来没有被强制标注出处——
 *   我脑补的版本和原文长得一模一样，进上下文后无法区分。
 *   ⇒ 这一列是 `NOT NULL`，且**没有默认值**：写不出发源就别建项目。
 *
 * **③ 状态只能由工具面写，不许手改库。**（AGENTS.md 对 taskboard 的同一条纪律）
 *
 * **④ `node:sqlite` 而不是 better-sqlite3**：少一个重依赖 = 少一条「装不上就起不来」的路径。
 */
import { DatabaseSync } from 'node:sqlite'

/**
 * 当前 schema 版本。改表结构必须 +1 并在 `migrate` 里补一段幂等迁移。
 *
 * v2（2026-11-15）：`projects` 增 `workspace` 列。
 * 为什么现在加：注入要生效，必须有一条**不靠模型想起来**的 session→project 关联路径。
 * 最可靠的判据是「这个 session 的工作目录属于哪个项目」——我这台机器上有两个工程
 * （`E:\alice` 与 `C:\...\assassin_system`），只靠「唯一 active 项目」猜会指错对象，
 * 而**指错对象比不注入更糟**（注入本来就为治「前提失真」）。
 *
 * v3（2026-11-15）：`project_tasks` 增 `blocked_reason` / `next_action` / `review_at` 三列。
 *
 * **为什么**：阻塞三件套此前只写进事件日志（`project_events.data.note`，形如
 * 「卡在：…｜下一步：…｜复查：…」），任务表看不到 ⇒ 每步注入只能报标题，
 * 报不出「卡在哪、下次做什么、何时该再看」。
 *
 * **为什么落表而不是每步读事件**：三样里只有 `review_at` 是**判据性**的——它决定这条
 * 阻塞该不该出现在这一次注入里。放事件流意味着每步注入都要回溯算一次；放表里一次
 * 查询就够。且「当前状态」与「历史」本就该分开存（同 `archivedReasonType` 与 `source`
 * 分离的理由）。
 *
 * **依据**：DevNous（IST 2026）把「观察但不出声」（NO_ACTION）与「静默更新」
 * （UPDATE_CONTEXT）分成两个独立动作。我的对应是——**阻塞任务只在该复查时出声**；
 * 不到期就静默（否则每步一行不变的「阻塞：…」是纯租金零信息量，还会让
 * 「我还欠着什么」这个判断长期悬着）。
 *
 * v4（2026-11-16）：`project_operations` 表 —— **外部操作日志**（创新点一的 X 分量）。
 *
 * **为什么加这张表**：v1–v3 的状态只能表达「我做了什么」，表达不了「外部系统回了什么」。
 * 后果在本工程上是实测过的：2026-11-15 深夜快期 token 失效时接口**静默降级成匿名**、
 * 不报错，我据此认为「有全量权限」，直到拉 2021 年数据没被 403 才发现。那次能发现纯属
 * 运气（越界窗口恰好可用作探针）。**外部操作没有回执，就没有任何东西能揭穿这类静默降级。**
 *
 * **`receipt` 为什么 `NOT NULL DEFAULT '{}'` 而不是可空**：空对象仍表示「这条操作被记录过、
 * 但没有回执」，是**可查询的缺席**；NULL 则与「根本没记录过」不可区分。两者在恢复时的
 * 含义完全不同：前者该去补回执，后者该去查是不是漏记了。
 *
 * **`status` 为什么有 `unknown`**：外部调用超时时，"成没成"本身就是未知的。把它硬归成
 * ok/failed 任何一个都是在**发明事实**——而这正是本系统要治的病。
 */
export const SCHEMA_VERSION = 4

/** 任务状态。`ready` 由依赖计算得出，不允许模型直接设。 */
export const TASK_STATUSES = [
  'draft',
  'ready',
  'claimed',
  'in_progress',
  'review',
  'blocked',
  'completed',
  'failed',
  'cancelled',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** 允许模型直接设的状态（`ready` 不在此列——它属于推导结果）。 */
export const MODEL_SETTABLE_STATUSES: readonly TaskStatus[] = [
  'draft',
  'claimed',
  'in_progress',
  'review',
  'blocked',
  'failed',
  'cancelled',
]

/** 打开（并迁移）状态库。WAL 让读写并发更稳；内存库不支持 WAL，跳过。 */
export function openStateDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  const isMemory = path === ':memory:'
  if (!isMemory) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
    } catch {
      // WAL 不可用（只读介质 / 网络盘）不该让整个插件起不来
    }
  }
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

/** 建表与迁移。**幂等**：重复调用不改变已有数据。 */
export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      project_id   TEXT PRIMARY KEY,
      title        TEXT NOT NULL,
      goal         TEXT NOT NULL,
      goal_source  TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'active',
      revision     INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_sessions (
      session_id        TEXT PRIMARY KEY,
      project_id        TEXT NOT NULL REFERENCES projects(project_id),
      root_session_id   TEXT NOT NULL,
      parent_session_id TEXT,
      agent_preset      TEXT,
      role              TEXT NOT NULL DEFAULT 'worker',
      assigned_task_id  TEXT,
      state             TEXT NOT NULL DEFAULT 'active',
      registered_at     TEXT NOT NULL,
      last_seen_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON project_sessions(project_id);

    CREATE TABLE IF NOT EXISTS project_tasks (
      task_id         TEXT PRIMARY KEY,
      project_id      TEXT NOT NULL REFERENCES projects(project_id),
      title           TEXT NOT NULL,
      status          TEXT NOT NULL,
      revision        INTEGER NOT NULL DEFAULT 0,
      dependencies    TEXT NOT NULL DEFAULT '[]',
      owner_session_id TEXT,
      acceptance      TEXT NOT NULL DEFAULT '[]',
      evidence        TEXT NOT NULL DEFAULT '[]',
      lease_expires_at TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON project_tasks(project_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_owner ON project_tasks(owner_session_id);

    CREATE TABLE IF NOT EXISTS project_events (
      sequence         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id       TEXT NOT NULL,
      event_type       TEXT NOT NULL,
      task_id          TEXT,
      actor_session_id TEXT,
      data             TEXT NOT NULL DEFAULT '{}',
      created_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_project ON project_events(project_id, sequence);

    CREATE TABLE IF NOT EXISTS project_snapshots (
      project_id        TEXT PRIMARY KEY,
      snapshot_sequence INTEGER NOT NULL,
      project_revision  INTEGER NOT NULL,
      payload           TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    );

    -- v4：外部操作日志（创新点一的 X 分量）。理由见文件头 v4 段。
    CREATE TABLE IF NOT EXISTS project_operations (
      op_id            TEXT PRIMARY KEY,
      project_id       TEXT NOT NULL REFERENCES projects(project_id),
      task_id          TEXT,
      kind             TEXT NOT NULL,
      target           TEXT NOT NULL,
      receipt          TEXT NOT NULL DEFAULT '{}',
      status           TEXT NOT NULL DEFAULT 'unknown',
      actor_session_id TEXT,
      created_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ops_project ON project_operations(project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ops_task ON project_operations(task_id);
  `)

  // ── v2 迁移：projects.workspace（幂等：先查列在不在） ──
  // 注意：不能写「IF NOT EXISTS ADD COLUMN」——SQLite 不支持。必须查 PRAGMA。
  const projectCols = db.prepare('PRAGMA table_info(projects)').all() as { name?: string }[]
  if (!projectCols.some((c) => c.name === 'workspace')) {
    db.exec('ALTER TABLE projects ADD COLUMN workspace TEXT')
  }

  // ── v3 迁移：project_tasks 阻塞三件套（幂等：逐列查 PRAGMA） ──
  // 理由见文件头 v3 段：这三样要从事件日志提到任务表，注入才能按 `review_at` 判「该不该出声」。
  // 存量 blocked 任务三列均为 NULL ⇒ 渲染判据把「无 review_at」当「一直该出声」，
  // 与迁移前行为一致（不静默吞掉既有阻塞）。
  const taskCols = db.prepare('PRAGMA table_info(project_tasks)').all() as { name?: string }[]
  const taskColNames = new Set(taskCols.map((c) => c.name))
  if (!taskColNames.has('blocked_reason')) db.exec('ALTER TABLE project_tasks ADD COLUMN blocked_reason TEXT')
  if (!taskColNames.has('next_action')) db.exec('ALTER TABLE project_tasks ADD COLUMN next_action TEXT')
  if (!taskColNames.has('review_at')) db.exec('ALTER TABLE project_tasks ADD COLUMN review_at TEXT')

  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as
    | { value: string }
    | undefined
  if (row === undefined) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION))
  } else if (Number(row.value) !== SCHEMA_VERSION) {
    // 版本号必须跟上实际结构，否则下一个迁移判据会读错起点
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(SCHEMA_VERSION), 'schema_version')
  }
}
