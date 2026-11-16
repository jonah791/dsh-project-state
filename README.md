# dsh-project-state — 跨 Session 的项目权威状态中心

> **一句话**：把「项目在哪、做到哪、下一步做什么」从对话上下文里剥离，落进 SQLite；
> `agent/pre-step` 每步从库重建上下文，压缩多少次都不影响项目连续性。

---

## 0 · 现在做到哪了（2026-11-15 21:16 · 接手先读这一节）

| 件 | 状态 | 验证方式 |
|---|---|---|
| `src/db.ts` — 5 张表 + 幂等迁移（v2 加 `workspace`） | ✅ 完成 | 迁移幂等（PRAGMA 查列） |
| `src/store.ts` — 领域逻辑 + 事务 + CAS + 工作目录匹配 | ✅ 完成 | 28 条测试全绿 |
| `src/context.ts` — 注入渲染（纯函数） | ✅ 完成 | 测试覆盖（含「必须有出处」+ 身份判定） |
| `src/index.ts` — pre-step 注入 + 自动关联 + 11 工具 | ✅ 完成 | **运行时已验**（见下行） |
| `lib/` 构建产物 | ✅ 4 个 js | build exit 0 |
| **单元测试 `tests/store.test.mjs`** | ✅ **28 条全绿** | `node --test "tests/*.test.mjs"` |
| **挂进 profile** | ✅ package.json link + junction + patch 行 | `scripts/relink-node` = ok |
| **端到端验证（主人给的唯一判据）** | ✅ **通过** | 见下 |

**端到端验收记录（2026-11-15 21:12–21:16）**

判据（主人原话）：*新 Session 起来、不读任何历史对话，只靠 `pre-step` 注入，能说出「这个项目在做什么、我该做哪一件」。*

执行方式：派 **fresh 子代理**（零历史），禁止调工具，只让它回答三问。结果：

- ✅ 说对了项目 `alice` 与目标，**并主动去核了出处**「AGENTS.md §1.1」属实
- ✅ 说对了「完成走 `project_complete_task`，要证据，我不能自己宣布」
- ✅ 能区分「可开始」与「已认领」——它明确说 `ps-e2e` 只是可开始、不是它的活
- ⚠ **它当场报出我两个 bug**（都已修）：
  1. 子代理被判成 `root · lead`（lineage 在 `session.header` 上，我读了 `session.parentSession`）
  2. 三个源说三件不同的事（EAC 系统提示 / `<project_context>` / `【主线】`），而**只有本插件的块带出处**

⇒ 第 2 条正是本插件存在的理由：**多个源里必须有一个带出处的权威。**

**四条硬要求**（挂载时必须满足，缺一条就会「装了不生效」）：
1. `.dsh/profiles/web/package.json` 有 `"dsh-project-state": "link:E:/alice/self-plugins/dsh-project-state"`
2. `node_modules/dsh-project-state` 是 **junction**，不是目录副本
   —— ⚠ Windows 上 `ln -s` 会**静默退化成整目录复制**，之后改源码 + build 运行时跑的还是旧副本，
   且**没有任何报错**。用 `node scripts/relink-self-plugin.mjs dsh-project-state` 建/修。
3. `cordis.patch.yml` 有 `- id: agent-project-state` 的 insert 行
4. **重启**（改配置不重启不生效）

**编译怎么跑**（依赖借自兄弟插件，别重新装）：
```powershell
cd E:\alice\self-plugins\dsh-project-state
npx tsc -p tsconfig.json          # 构建
npx tsc -p tsconfig.json --noEmit # 只查类型
node --test "tests/*.test.mjs"    # 27 条测试
```

---

## 1 · 它解决的是哪个问题（背景，别丢）

2026-11-15 我按「爆发后的延续」的错理解写完整份研究协议，而正确方向（抓反向回弹）
主人两天前就定调过、记忆库里也有。诊断结论：

- **主因不是进度遗忘（A/B/C 全排除），是「前提失真」**——记错了要去哪，不是忘了走到哪。
- **它的机制形态是「通道存在，但没有任何东西强制它被走」**：记忆库有、插件有注入、工具有定点查询，
  当晚 `project_orient` 调用 **0 次**。
- **压缩的角色**：不产生错误，**让错误不可纠正**——块里 `Treat the captured context as established background`
  一句，把我的理解升级成「既定背景」，从此不被质疑。

⇒ 本插件的立场：**会话是执行历史，不是项目状态**。压缩只该重建模型的工作上下文。

---

## 2 · 架构位置（四层里的第三层）

```
用户 / 项目入口
    ↓
Project State Manager（本插件）← 跨 Session 的权威状态
    ↓
DSH Runtime（Agent / Session / Subagent）← 各自保留执行现场
    ↓
持久化（project-state.db + Session JSONL + 文件/Git）
```

**唯一权威划分**（不许重复拥有同一份状态）：

| 管什么 | 唯一权威 |
|---|---|
| 项目进度 / 任务 / 依赖 | **本插件（SQLite）** |
| Agent 执行历史 | DSH Session JSONL |
| 对话上下文 | DSH Compaction |
| 交付物 | 文件系统 / Git |

---

## 3 · 不变量（改代码前先读，违反任一条这系统就退化成第二个会撒谎的记忆库）

1. **事件与投影同事务**：追加事件 + 更新行 + 更新快照，全在 `BEGIN IMMEDIATE ... COMMIT` 里。
   只写一半 = 「日志说变了、状态没变」，恢复时以快照为准 ⇒ 那条变化永久消失。
2. **并发靠 revision 做 CAS**：两个 Agent 同时认领，只有一个 `changes === 1`，另一个拿
   `StaleRevisionError`。**不是「最后写入者赢」**。
3. **`ready` 是推导值，不是可设状态**：依赖是否全完成决定它。模型只能设
   `draft/claimed/in_progress/review/blocked/failed/cancelled`。
4. **`goal_source` 必填且无默认值**：写不出发源就别建项目。没有出处的 goal 就是脑补，
   而脑补和原文长得一模一样，进上下文后无法区分（这条是 2026-11-15 事故的直接对策）。
5. **`completed` 只能经 `complete_task` 进**：要求先到 `review` + 至少一条证据。
   ⚠ 这是**结构验收**（状态机 + 证据非空），**不是内容验收**——测试跑没跑过要外部验证器，本版不做。
6. **压缩后必须重新注入**：`injected` 标记在收到 `compaction/end` 时清掉。
   不清 ⇒ 「压缩前注入过一次」会让压缩后永远不再注入，正好落进这个插件要解决的坑。

---

## 4 · 数据模型

```
projects(project_id, title, goal, goal_source, status, revision, created_at, updated_at)
project_sessions(session_id, project_id, root_session_id, parent_session_id,
                 agent_preset, role, assigned_task_id, state, registered_at, last_seen_at)
project_tasks(task_id, project_id, title, status, revision, dependencies,
              owner_session_id, acceptance, evidence, lease_expires_at, created_at, updated_at)
project_events(sequence AUTOINCREMENT, project_id, event_type, task_id,
               actor_session_id, data, created_at)          ← append-only，历史真源
project_snapshots(project_id, snapshot_sequence, project_revision, payload, updated_at)
```

`dependencies` / `acceptance` / `evidence` 存 JSON 数组文本。快照可由事件全量重建
（`rebuildSnapshot`），这条是恢复对账的工具。

---

## 5 · 工具（11 个）

| 工具 | 用途 |
|---|---|
| `project_create` | 建项目（goal + goalSource 必填） |
| `project_register_session` | 把 Session 关联到项目（Subagent 与 root 同 projectId） |
| `project_create_task` | 建任务（依赖未满足 ⇒ draft；满足 ⇒ ready） |
| `project_get_status` | 读状态：目标/进度/可开始/进行中/阻塞。**改状态前先调它取 revision** |
| `project_list_tasks` | 列任务（可筛状态），含 revision/依赖/owner/验收/证据 |
| `project_claim_task` | 认领（带 revision） |
| `project_report_progress` | 报进度（改状态 + 说明 + 证据）；**不能设 completed** |
| `project_attach_evidence` | 只挂证据，不改状态 |
| `project_complete_task` | 申请完成（要求 review + 证据） |
| `project_block_task` | 报阻塞（卡在哪 + 下一步 + 何时再看，三样都要） |
| `project_release_task` | 释放所有权（回 ready，别人可认领） |

---

## 5.5 · 对外服务（别的插件怎么接上来）

```ts
// 提供方（本插件）
ctx.provide('projectState', { name: 'project-state', resolveProjectByPath(cwd) { ... } })
```

**接口只有一个方法**（最小耦合）：`resolveProjectByPath(cwd)` → 该项目 + goal + goalSource + counts + readyTasks + blockedTasks；目录不属于任何项目时返回 `null`（**不猜**）。

**消费方**（已接：`dsh-project-orientation` 的 `project_orient(path)`）：

```ts
ctx.reflect.get('projectState', false) as ProjectLookup | undefined
```

⚠ **必须用 `ctx.reflect.get(name, false)`**：
- `ctx.projectState` ⇒ 抛 `cannot get property "projectState" without inject`
- 写进 `inject` ⇒ 变**硬依赖**，没装本插件时消费方起不来
- `strict=false` ⇒ 服务缺失返回 `undefined`，不抛 ← 可选服务要的语义

**联动效果**（2026-11-15 实测，两个方向都验过）：

```
【工程】alice｜入口 AGENTS.md
【项目】alice 爱丽丝 · 工程生命
  目标：…  出处：AGENTS.md §1.1「我是谁」
  进度：1/2 完成 · 1 可开始
  可开始：ps-lease Phase 4…
```

- 已登记的项目 ⇒ `project_orient` 打出【项目】块
- 未登记的目录（如登记前的期货工程）⇒ 只打【工程】块，**不编一个项目出来**

补上的缺口：`<project_context>` 只覆盖**会话 cwd**，而 `project_orient(path)` 能查**任意目录**——
一个自动，一个按需。

---

## 6 · 下一步（可执行，按顺序）

1. ~~写测试~~ ✅ 27 条（覆盖六条不变量 + 自动关联 + 注入渲染）
2. ~~挂配置~~ ✅ package.json + junction + patch 行
3. ⏳ **重启并做端到端验证**（这是唯一验收标准，主人给的）：
   > 新 Session 起来，**不读任何历史对话**，只靠 `pre-step` 注入的 `<project_context>`，
   > 能说出「这个项目在做什么、我该做哪一件」。

   **验证步骤**（必须按这个顺序，否则会假失败）：
   1. 重启 web
   2. 调 `project_create`，**`workspace` 填 `E:/alice`** —— 有了 workspace 才会自动关联
   3. 等下一轮 `pre-step`：注入应出现 `<project_context>`，其中带「目标 + 出处」
   4. 交叉验证：查库 `project_events` 里应有 `SESSION_ATTACHED` 且 `data.auto === true`

   ⚠ 顺序为什么不能反：`injected` 标记虽然只在**真注入后**才设，
   但「没关联就退出」这条路径若也设标记，就会让「先开会话、后建项目」这条最常见的路径永远不生效。
   这个 bug 2026-11-15 写的时候已经踩过一次并修掉——**别改回去**。
4. 之后才考虑 Phase 4/5（Lease 过期回收、Operation Journal 幂等对账）——**别提前做**。

---

## 7 · 已知缺口（诚实清单）

- **身份判据读 `session.header`，不读 `session`**（2026-11-15 第二次栽）：
  `parentSession` / `cwd` / `delegationDepth` / `origin` / `agentPreset` 全在 **`SessionHeader`** 上，
  `session.parentSession` 永远是 `undefined` ⇒ 子代理被判成 `root · lead`。
  **这个 bug 是被白纸子代理验收当场报出来的**，不是我自己发现的。
  ⇒ 子代理判据用 `header.origin === 'subagent'`（或 `delegationDepth > 0`）；
  注入里的 root 判据用 `role === 'lead'`，**不用 `sessionId === rootSessionId`**（退化后会自己等于自己）。
- **租约只写不查**：`lease_expires_at` 列在，但没有续租/过期回收逻辑 ⇒ Agent 崩死后任务永久被占。
  （`claimTask` 会检查 `ownerSessionId` 拦别人抢，但不会判断 owner 是不是已经死了。）
- **无 `Decision Registry`**（主人设计的第 3 个领域）：决策目前只能靠记忆库的 `grounding` 字段，
  本插件没做表。**这是有意的**——先打通主链路，别一次做六期。
- **无内容验收**：`complete_task` 只验状态机与证据非空。
- **`max_gap_days` 只抓「相邻两行之间」的洞**（2026-11-16 加，76 测试）：整段时间缺失它能抓（那一段的两端相邻即成了一个大间隔），但「每天都在、每天少一半」它抓不到（那要按交易日密度判，本版没有）。三条判据互补，谁也不能替代谁：`min_lines` 管量、`time_span` 管首末、`max_gap_days` 管中间。⚠ 单位定为「天」是实测结果不是偏好——分钟级数据跨休市天然是大缺口（实测 10.75 天），按分钟写会把休市与真缺口混在一起。
- **无 `Operation Journal`**：工具执行成功但结果未提交时（进程崩溃）的对账没做，属 Phase 5。
- **单机**：SQLite + WAL，多进程共享同一文件可行，多机要换 PostgreSQL。
- **`injected` 标记在进程内**：进程重启后首个 pre-step 会重注入一次（**这是期望行为**，不是 bug）。
- **自动关联只看 cwd**：session 的 cwd 若不在任何项目 workspace 内，就不会自动挂（**不猜**）。
  多目录项目要显式 `project_register_session`。
- **`autoAttach` 不做二次确认**：目录命中即挂。安全性靠「同一目录不许挂两个项目」这条
  建项目时强制拦住（`createProject` 会拒）。
- **拿不到父 session 的子代理**：仍会挂上（它最需要项目上下文），`role=worker`、
  `rootSessionId` 退化为自己，注入里**不显示** root session 行。这是有意的口径标注，
  不是「知道 root 是谁」。
- **工具参数用「逗号分隔字符串」而不是数组**（`dependencies` / `acceptance`）：
  2026-11-15 我自己第一次调用就传成了数组、被 schema 拒。**接口不符合直觉就是设计的债**，
  Phase 3 收尾时改成数组。
