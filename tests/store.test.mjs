/**
 * store.test.mjs — 项目状态中心的判据测试
 *
 * ## 这些测试在验什么
 *
 * README §3 有六条不变量。**不变量没有测试，就只是注释。**
 * 每条测试对应一条不变量，测的是「机制真的会拦住」，不是「代码跑得通」。
 *
 * | 不变量 | 测试 |
 * |---|---|
 * | ① 事件与投影同事务 | `CAS 冲突不留脏事件` |
 * | ② revision CAS 不是最后写入者赢 | `同一 revision 认领两次` / `两个 session 抢同一任务` |
 * | ③ ready 是推导值 | `不许直设 ready` / `依赖完成自动 ready` |
 * | ④ goal_source 必填无默认值 | `缺 goalSource 必须拒` |
 * | ⑤ completed 只能经 completeTask | `不许直设 completed` / `review 但证据空` |
 * | ⑥ 压缩后重新注入 | 不在此文件（要运行时，见 README §6.3） |
 *
 * 跑：`node --test "tests/*.test.mjs"`（Node 24，`node:sqlite` 内置）
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { openStateDb } from '../lib/db.js'
import { ProjectStore, StateError, StaleRevisionError } from '../lib/store.js'
import { renderProjectContext } from '../lib/context.js'

/** 每条测试一个独立内存库——测试之间不共享状态，失败不互相污染。 */
function fresh() {
  const db = openStateDb(':memory:')
  return { db, store: new ProjectStore(db) }
}

const PROJECT = {
  projectId: 'P001',
  title: '测试项目',
  goal: '验证状态中心的不变量',
  goalSource: 'tests/store.test.mjs:1',
}

/** 建好一个项目 + 一个注册好的 session，返回常用句柄。 */
function setup() {
  const { db, store } = fresh()
  store.createProject(PROJECT)
  store.registerSession({ sessionId: 'S100', projectId: 'P001', rootSessionId: 'S100', role: 'lead' })
  return { db, store }
}

// ─────────────────── 不变量 ④：goal_source 必填无默认值 ───────────────────

test('建项目缺 goalSource 必须拒（脑补的 goal 和原文长得一样，无法区分）', () => {
  const { store } = fresh()
  assert.throws(
    () => store.createProject({ ...PROJECT, goalSource: '' }),
    (error) => error instanceof StateError && /goalSource/.test(error.message),
  )
  // 空白串也算缺——`' '` 不是出处
  assert.throws(() => store.createProject({ ...PROJECT, goalSource: '   ' }), StateError)
  // 拒绝之后库里不该留下半个项目
  assert.equal(store.getProject('P001'), null)
})

test('goal 为空也拒（说不清这项目在做什么就不该建）', () => {
  const { store } = fresh()
  assert.throws(() => store.createProject({ ...PROJECT, goal: '  ' }), StateError)
})

test('重复建同一项目拒', () => {
  const { store } = setup()
  assert.throws(() => store.createProject(PROJECT), (e) => e instanceof StateError && /已存在/.test(e.message))
})

// ─────────────────── 不变量 ③：ready 是推导值，不是可设状态 ───────────────────

test('依赖未完成 ⇒ 建出 draft；依赖完成后自动转 ready', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '第一步' })
  const t2 = store.createTask({ taskId: 'T2', projectId: 'P001', title: '第二步', dependencies: ['T1'] })

  assert.equal(t2.status, 'draft', '依赖没完成就该是 draft')
  assert.equal(t2.depsSatisfied, false)
  assert.equal(t2.ready, false)

  // T1 走完整生命周期：claim → review → complete
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: ['tests:1 通过'] })

  const after = store.getTask('T2')
  assert.equal(after.status, 'ready', '依赖完成后必须自动解锁')
  assert.equal(after.ready, true)
})

test('不许把状态直设成 ready（它由依赖推导）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  assert.throws(
    () => store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0, status: 'ready' }),
    (e) => e instanceof StateError && /不可由模型设置/.test(e.message),
  )
})

test('悬空依赖拒（别建指向不存在任务的依赖）', () => {
  const { store } = setup()
  assert.throws(
    () => store.createTask({ taskId: 'T2', projectId: 'P001', title: 'x', dependencies: ['T9'] }),
    (e) => e instanceof StateError && /不存在/.test(e.message),
  )
})

// ─────────────────── 不变量 ②：revision CAS，不是最后写入者赢 ───────────────────

test('同一 revision 认领两次 ⇒ 第二次 StaleRevisionError', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })

  const first = store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  assert.equal(first.status, 'claimed')
  assert.equal(first.revision, 1)

  // 拿着过期的 revision 再来一次——必须拒，不能「最后写入者赢」
  assert.throws(
    () => store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 }),
    (e) => e instanceof StaleRevisionError && e.expected === 0,
  )
})

test('两个 session 抢同一任务：只有一个有效认领成功', () => {
  const { store } = setup()
  store.registerSession({ sessionId: 'S200', projectId: 'P001', rootSessionId: 'S100', role: 'worker' })
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })

  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  // 第二个占的人被所有权拦住（不是静默抢走）
  assert.throws(
    () => store.claimTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 0 }),
    (e) => e instanceof StateError && /已被 S100 认领/.test(e.message),
  )
  assert.equal(store.getTask('T1').ownerSessionId, 'S100', '所有权必须还是 S100')
})

test('别人不能改我的任务', () => {
  const { store } = setup()
  store.registerSession({ sessionId: 'S200', projectId: 'P001', rootSessionId: 'S100' })
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  assert.throws(
    () => store.updateTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 1, status: 'blocked' }),
    (e) => e instanceof StateError && /无权修改/.test(e.message),
  )
})

// ─────────────────── 不变量 ①：事件与投影同事务 ───────────────────

test('CAS 冲突不留脏事件（失败的操作不能留下「已发生」的记录）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  const before = store.getEvents('P001').length
  assert.throws(() => store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 }), StaleRevisionError)
  const after = store.getEvents('P001').length

  assert.equal(after, before, '事务必须回滚——冲突的认领不许留 TASK_CLAIMED 事件')
})

test('每次状态变化都留下事件，且事件类型对得上', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: ['ok'] })

  const types = store.getEvents('P001').map((e) => e.eventType)
  assert.deepEqual(types, [
    'PROJECT_CREATED',
    'SESSION_ATTACHED',
    'TASK_CREATED',
    'TASK_CLAIMED',
    'TASK_REVIEW_REQUESTED',
    'TASK_COMPLETED',
  ])
})

// ─────────────────── 不变量 ⑤：completed 只能经 completeTask ───────────────────

test('不许直接把状态设成 completed', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  assert.throws(
    () => store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0, status: 'completed' }),
    (e) => e instanceof StateError && /complete_task/.test(e.message),
  )
  assert.equal(store.getTask('T1').status, 'ready', '被拒之后状态不能变')
})

test('review 但证据为空 ⇒ completeTask 拒', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })

  assert.throws(
    () => store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: [] }),
    (e) => e instanceof StateError && /证据/.test(e.message),
  )
  assert.equal(store.getTask('T1').status, 'review')
})

test('未到 review 就 completeTask 拒（先自证，再申请）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  assert.throws(
    () => store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, evidence: ['随便写点什么'] }),
    (e) => e instanceof StateError && /先报到 review/.test(e.message),
  )
})

test('review + 证据 ⇒ completed，证据被合并保留', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({
    taskId: 'T1',
    sessionId: 'S100',
    expectedRevision: 1,
    status: 'review',
    evidence: ['中间证据'],
  })
  // v4 起 completeTask 返回 { task, verification, ... }，不再是裸 Task
  const done = store.completeTask({
    taskId: 'T1',
    sessionId: 'S100',
    expectedRevision: 2,
    evidence: ['收尾证据'],
  })

  assert.equal(done.task.status, 'completed')
  assert.deepEqual(done.task.evidence, ['中间证据', '收尾证据'], '证据是累积的，不是覆盖')
  // 这个任务没写 acceptance ⇒ 强度必须是 evidence-only，不许自称 verified
  assert.equal(done.verification, 'evidence-only')
})

// ─────────────────── 快照：可从事件重建 ───────────────────

test('rebuildSnapshot 后与事件计数一致（快照坏了能从事件救回来）', () => {
  const { db, store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'a' })
  store.createTask({ taskId: 'T2', projectId: 'P001', title: 'b' })
  store.createTask({ taskId: 'T3', projectId: 'P001', title: 'c', dependencies: ['T1'] })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: ['ok'] })

  const truth = store.getSnapshot('P001')
  assert.equal(truth.counts.total, 3)
  assert.equal(truth.counts.completed, 1)

  // 人为把快照写坏——模拟「投影与事件不一致」
  db.prepare('UPDATE project_snapshots SET payload = ? WHERE project_id = ?').run(
    JSON.stringify({ projectId: 'P001', counts: { total: 999, completed: 0 } }),
    'P001',
  )

  const rebuilt = store.rebuildSnapshot('P001')
  assert.deepEqual(rebuilt.counts, truth.counts, '重建必须还原到与事件一致')
  assert.equal(rebuilt.snapshot_sequence, truth.snapshot_sequence)
  // 快照记的事件序号 == 库里事件总数（本项目的）
  assert.equal(rebuilt.snapshot_sequence, store.getEvents('P001').length > 0
    ? store.getEvents('P001').at(-1).sequence
    : 0)
})

test('快照的 nextReadyTasks 与 listTasks 的 ready 判定一致', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'a' })
  store.createTask({ taskId: 'T2', projectId: 'P001', title: 'b', dependencies: ['T1'] })

  const snap = store.getSnapshot('P001')
  const readyFromTasks = store.listTasks('P001').filter((t) => t.ready).map((t) => t.taskId)
  const readyFromSnap = snap.nextReadyTasks.map((t) => t.taskId)

  assert.deepEqual(readyFromSnap, readyFromTasks, '两处推导必须同源，否则注入会撒谎')
  assert.deepEqual(readyFromSnap, ['T1'])
})

// ─────────────────── Session 映射 ───────────────────

test('Session 注册幂等：重复注册只刷新最后活动时间，不重复记事件', () => {
  const { store } = setup()
  const before = store.getEvents('P001').length
  store.registerSession({ sessionId: 'S100', projectId: 'P001', rootSessionId: 'S100', role: 'lead' })
  const after = store.getEvents('P001').length

  assert.equal(after, before, '幂等注册不该再追加 SESSION_ATTACHED')
  assert.equal(store.getSessionLink('S100').projectId, 'P001')
})

test('认领任务会把任务挂到 session 的 assigned_task_id 上', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  assert.equal(store.getSessionLink('S100').assignedTaskId, 'T1')
})

// ─────────────────── 注入渲染：模型这一轮要看到什么 ───────────────────

test('注入里必须同时有「目标」和「出处」——这是 11-15 事故的直接对策', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '写测试' })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: null,
  })

  assert.match(text, /<project_context project="P001">/)
  assert.match(text, /目标：验证状态中心的不变量/)
  assert.match(text, /出处：tests\/store\.test\.mjs:1/, '没有出处的 goal 必须也显示出来，否则无法区分脑补与原文')
  assert.match(text, /可开始：T1 写测试/)
  assert.match(text, /<\/project_context>/)
})

test('worker 与 root 看到的身份标签不同；有任务时报任务和验收条件', () => {
  const { store } = setup()
  store.createTask({
    taskId: 'T1',
    projectId: 'P001',
    title: '写测试',
    acceptance: ['六条不变量全绿', 'npm test exit 0'],
  })
  const task = store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  const rootText = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: task,
  })
  assert.match(rootText, /你是：root（root session S100）/)
  assert.match(rootText, /你的任务：T1 写测试 · claimed（revision 1）/)
  assert.match(rootText, /验收条件：六条不变量全绿 \/ npm test exit 0/)
  // 自己的任务不该同时出现在「可开始」里
  assert.doesNotMatch(rootText, /可开始：T1/)

  store.registerSession({ sessionId: 'S200', projectId: 'P001', rootSessionId: 'S100', agentPreset: 'developer' })
  const workerText = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S200'),
    myTask: null,
  })
  assert.match(workerText, /你是：worker · developer/)
  assert.doesNotMatch(workerText, /root session/, 'worker 不该看到 root session 行（那是误导）')

  // 空话比没有更糟：不重复 AGENTS.md 的判据，只报机制事实
  assert.doesNotMatch(workerText, /不得自行假设/, '注入里不该有「要求」，只该有「接口」')
})

test('子代理拿不到父 session 时不能冒充 root（rootSessionId 退化会骗人）', () => {
  const { store } = setup()
  // 模拟 autoAttach 的真实退化：拿不到 parentSession ⇒ rootSessionId 退化成自己，但 role=worker
  store.registerSession({
    sessionId: 'S-SUB',
    projectId: 'P001',
    rootSessionId: 'S-SUB', // 退化：指向自己
    role: 'worker',
    auto: true,
  })
  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S-SUB'),
    myTask: null,
  })

  assert.match(text, /你是：worker/)
  assert.doesNotMatch(text, /你是：root/, 'root 判据必须用 role，不能用 sessionId === rootSessionId')
  assert.doesNotMatch(text, /root session/, '身份不确定时宁可不显示，也不能显示错的')
  // 但项目与可做的事仍然要给——身份判错不该连带把上下文也丢掉
  assert.match(text, /目标：验证状态中心的不变量/)
})

test('阻塞任务会出现在注入里（我能不能动，看这一行）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '卡住的活' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  // v3 起 blocked 必须带三件套；这条用**已过期**的复查时刻，保证它一定出声
  // （未到期那条走另一个用例：★ 未到复查时刻的阻塞不进注入）
  store.updateTask({
    taskId: 'T1',
    sessionId: 'S100',
    expectedRevision: 1,
    status: 'blocked',
    note: '等外部接口',
    blocked: {
      reason: '等外部接口',
      nextAction: '催对接方',
      reviewAt: new Date(Date.now() - 3_600_000).toISOString(),
    },
  })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: store.getTask('T1'),
  })
  assert.match(text, /阻塞：T1 卡住的活/)
})

// ─────────────── 自动关联：session→project 靠工作目录，不靠模型想起来 ───────────────

test('按工作目录找项目：子目录算命中，且取最具体的那个', () => {
  const { store } = fresh()
  store.createProject({ ...PROJECT, workspace: 'E:/alice' })
  store.createProject({
    projectId: 'P002',
    title: '子项目',
    goal: '验证最具体优先',
    goalSource: 'test:2',
    workspace: 'E:/alice/self-plugins',
  })

  // 子目录命中两个（ancestor + 更具体），必须取 workspace 更长的
  const hits = store.findProjectsByWorkspace('E:/alice/self-plugins/dsh-project-state/src')
  assert.deepEqual(hits.map((p) => p.projectId), ['P002', 'P001'], '更具体的排前面')

  // 不属于任何项目的目录 ⇒ 空（不猜一个给出去）
  assert.deepEqual(store.findProjectsByWorkspace('D:/别的盘'), [])
  // 空 cwd 也不能匹配到根项目
  assert.deepEqual(store.findProjectsByWorkspace(''), [])
})

test('路径匹配对大小写与分隔符不敏感（Windows 盘符大小写不稳定）', () => {
  const { store } = fresh()
  store.createProject({ ...PROJECT, workspace: 'E:\\alice\\nested' })
  assert.equal(store.findProjectsByWorkspace('e:/ALICE/nested/sub').length, 1)
  assert.equal(store.findProjectsByWorkspace('E:\\alice\\nested').length, 1)
  // 前缀相似但不同目录不能命中（`/nested2` 不是 `/nested` 的子目录）
  assert.equal(store.findProjectsByWorkspace('E:/alice/nested2').length, 0)
})

test('同一工作目录不许挂两个项目（否则自动关联会指错对象）', () => {
  const { store } = fresh()
  store.createProject({ ...PROJECT, workspace: 'E:/alice/x' })
  assert.throws(
    () =>
      store.createProject({
        projectId: 'P002',
        title: '撞车',
        goal: 'g',
        goalSource: 'test:3',
        workspace: 'E:/alice/x/',
      }),
    (e) => e instanceof StateError && /占用/.test(e.message),
  )
})

test('workspace 缺省为 null，且不参与匹配', () => {
  const { store } = setup()
  assert.equal(store.getProject('P001').workspace, null)
  assert.deepEqual(store.findProjectsByWorkspace('E:/alice'), [], '没有 workspace 的项目不能被自动挂上')
})

test('自动关联的事件必须标 auto=true（区分「模型说的」与「机制判的」）', () => {
  const { store } = setup()
  // setup 里那次是显式注册（auto 未给 ⇒ false）
  const explicit = store.getEvents('P001').find((e) => e.eventType === 'SESSION_ATTACHED')
  assert.equal(explicit.data.auto, false)

  store.registerSession({
    sessionId: 'S900',
    projectId: 'P001',
    rootSessionId: 'S900',
    role: 'lead',
    auto: true,
  })
  const events = store.getEvents('P001').filter((e) => e.eventType === 'SESSION_ATTACHED')
  assert.equal(events.length, 2)
  assert.equal(events.at(-1).data.auto, true, '自动挂上的关联必须与模型主动建立的区分开')
})

// ─────────────── 报错必须指向真因 ───────────────

test('缺 revision / revision 不是整数 ⇒ 报参数错，不能伪装成并发冲突', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })

  // 2026-11-15 实测：把参数名写成 expectedRevision（schema 里叫 revision），
  // Number(undefined) === NaN ⇒ SQL 里 revision = NaN 永不匹配 ⇒ 报「revision NaN 已过期」，
  // 把一个「参数写错了」伪装成「别的 Agent 抢先改了」。
  for (const bad of [undefined, null, Number.NaN, -1, 1.5, '0']) {
    assert.throws(
      () => store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: bad }),
      (e) => e instanceof StateError && /revision 不是有效整数/.test(e.message),
      `expectedRevision=${String(bad)} 必须报参数错，不能报 StaleRevisionError`,
    )
  }
  // 报错之后任务状态不能变（参数错不该有副作用）
  assert.equal(store.getTask('T1').status, 'ready')
  assert.equal(store.getEvents('P001').filter((e) => e.eventType === 'TASK_CLAIMED').length, 0)
})

// ─────────────── 注入不能有「零信息量的租金」 ───────────────

test('已完成的任务不再占「你的任务」那一行（做完了就该消失，不是变成徽章）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '干完的活', acceptance: ['证据要有'] })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: ['ok'] })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: store.getTask('T1'), // 已 completed
  })

  // 2026-11-15 实测：ps-e2e 完成后每步仍打「你的任务：… completed（revision 3）」+「验收条件：…」
  assert.doesNotMatch(text, /你的任务：T1/, '已完成任务不能再占「你的任务」')
  assert.doesNotMatch(text, /验收条件：/, '已完成任务不该再报验收条件')
  assert.match(text, /你的任务：无（用 project_claim_task 认领一个）/)
})

test('已取消的任务同样不占「你的任务」', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '取消掉的活' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'cancelled' })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: store.getTask('T1'),
  })
  assert.doesNotMatch(text, /你的任务：T1/)
})

test('进行中的任务照常显示（别把「过滤已完成」写成了「过滤一切」）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '正在干', acceptance: ['x'] })
  const task = store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: task,
  })
  assert.match(text, /你的任务：T1 正在干 · claimed（revision 1）/)
  assert.match(text, /验收条件：x/)
})

// ─────────────── 跨项目串台（2026-11-16 线上实测） ───────────────
//
// 事故形状：本会话 link.projectId = alice，注入里却写着
// 「你的任务：p2 探针任务 … review（revision 2）」——p2 属于 probe-v42。
// 同一时刻 `project_get_status alice` 报「0 待验收」，两个读数矛盾却没人对账。
// 根因：`project_sessions.assigned_task_id` 是**裸任务 id、无项目归属**，
// claimTask 无条件覆盖它。下面两条测试分别钉住读侧与写侧。

test('别的项目的任务不占本项目的「你的任务」行', () => {
  const { store } = setup()
  store.createProject({ projectId: 'P002', title: '另一个项目', goal: 'g', goalSource: 'tests' })
  store.createTask({ taskId: 'X1', projectId: 'P002', title: '别的项目的活' })
  store.claimTask({ taskId: 'X1', sessionId: 'S100', expectedRevision: 0 })

  const text = renderProjectContext({
    snapshot: store.getSnapshot('P001'),
    link: store.getSessionLink('S100'),
    myTask: store.getTask('X1'), // ← 线上就是这样递进来的（从裸 id 反查）
  })

  assert.doesNotMatch(text, /你的任务：X1/, '别的项目的任务不能出现在本项目注入里')
  assert.doesNotMatch(text, /验收条件：/, '更不能把它的验收条件带过来')
  assert.match(text, /你的任务：无（用 project_claim_task 认领一个）/)
})

test('跨项目认领不改写本会话的任务指针（权威归属在任务行上）', () => {
  const { store } = setup()
  store.createProject({ projectId: 'P002', title: '另一个项目', goal: 'g', goalSource: 'tests' })
  store.createTask({ taskId: 'X1', projectId: 'P002', title: '别的项目的活' })
  store.claimTask({ taskId: 'X1', sessionId: 'S100', expectedRevision: 0 })

  // 归属照常记在任务行上（这是权威）
  assert.equal(store.getTask('X1').ownerSessionId, 'S100')
  // 但会话行上的裸指针保持空——写进去就意味着下一次注入串台
  assert.equal(store.getSessionLink('S100').assignedTaskId, null)

  // 同项目内认领照常写指针（别把「跨项目不写」写成「永远不写」）
  store.createTask({ taskId: 'T1', projectId: 'P001', title: '本项目的活' })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  assert.equal(store.getSessionLink('S100').assignedTaskId, 'T1')
})

test('缺 sessionId ⇒ 报「缺 sessionId」，不能崩成 SQLite parameter 4', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x' })

  // 2026-11-15 实测：我两次调用漏传 sessionId，线上报
  // `Provided value cannot be bound to SQLite parameter 4`——第 4 个参数正是 actor_session_id，
  // 但错误消息既不提 sessionId 也不提哪个工具。报错必须在入口处就说清。
  for (const bad of [undefined, null, '', '   ']) {
    assert.throws(
      () => store.claimTask({ taskId: 'T1', sessionId: bad, expectedRevision: 0 }),
      (e) => e instanceof StateError && /缺 sessionId/.test(e.message),
      `claimTask sessionId=${JSON.stringify(bad)} 必须报缺参数`,
    )
    assert.throws(
      () => store.updateTask({ taskId: 'T1', sessionId: bad, expectedRevision: 0, status: 'blocked' }),
      (e) => e instanceof StateError && /缺 sessionId/.test(e.message),
      `updateTask sessionId=${JSON.stringify(bad)} 必须报缺参数`,
    )
    assert.throws(
      () => store.completeTask({ taskId: 'T1', sessionId: bad, expectedRevision: 0, evidence: ['x'] }),
      (e) => e instanceof StateError && /缺 sessionId/.test(e.message),
      `completeTask sessionId=${JSON.stringify(bad)} 必须报缺参数`,
    )
  }
  assert.equal(store.getTask('T1').status, 'ready', '被拒之后状态不能变')
})

test('对账：会话指针指向别的项目的任务 ⇒ 落事件 + 清指针（不是静默忽略）', () => {
  const { db, store } = setup()
  store.createProject({ projectId: 'P002', title: '另一个项目', goal: 'g', goalSource: 'tests' })
  store.createTask({ taskId: 'X1', projectId: 'P002', title: '别的项目的活' })

  // 造出漂移：直接写库，模拟修复前 claimTask 的无条件覆盖
  // （修复后公开路径已经写不出这个状态，但**库里可能还留着历史漂移行**——所以对账侧仍要能处理）
  db.prepare('UPDATE project_sessions SET assigned_task_id = ? WHERE session_id = ?').run('X1', 'S100')
  assert.equal(store.getSessionLink('S100').assignedTaskId, 'X1')

  store.recordContextMismatch({ projectId: 'P001', sessionId: 'S100', taskId: 'X1' })

  const hit = store.getEvents('P001').filter((e) => e.eventType === 'PROJECT_CONTEXT_MISMATCH')
  assert.equal(hit.length, 1, '漂移必须落成事件，不能静默修正')
  assert.equal(hit[0].taskId, 'X1')
  assert.match(String(hit[0].data.reason), /assigned_task_id/)
  assert.equal(
    store.getSessionLink('S100').assignedTaskId,
    null,
    '指针必须被清掉——只记不清的话，下一步还会串同一个台',
  )
})

test('缺 projectId ⇒ 报「缺 projectId」，不能崩成 SQLite parameter 1', () => {
  const { store } = setup()
  // 2026-11-16 实测：漏传 projectId，`project_get_status` 报的是
  // `Provided value cannot be bound to SQLite parameter 1`——缺参数错被报成数据库绑定错，
  // 于是人会去查库、查 schema，而真因是调用少了一个字段。
  for (const bad of [undefined, null, '', '   ']) {
    assert.throws(
      () => store.getSnapshot(bad),
      (e) => e instanceof StateError && /缺 projectId/.test(e.message),
      `getSnapshot projectId=${JSON.stringify(bad)} 必须报缺参数`,
    )
    assert.throws(
      () => store.listTasks(bad),
      (e) => e instanceof StateError && /缺 projectId/.test(e.message),
      `listTasks projectId=${JSON.stringify(bad)} 必须报缺参数`,
    )
  }
})

test('缺 taskId ⇒ 报「缺 taskId」，不能崩成 SQLite parameter 1（同一个病的第二处）', () => {
  const { store } = setup()
  // 2026-11-16 第二次实测：`project_create_task` 漏传 taskId 时同样报
  // `Provided value cannot be bound to SQLite parameter 1`。上一轮只给 projectId 加了闸，
  // 就是「修一个入口、漏一族入口」——这次闸放在所有任务操作的共同入口 getTaskInner 上。
  for (const bad of [undefined, null, '', '   ']) {
    assert.throws(
      () => store.createTask({ taskId: bad, projectId: 'P001', title: 't' }),
      (e) => e instanceof StateError && /缺 taskId/.test(e.message),
      `createTask taskId=${JSON.stringify(bad)} 必须报缺参数`,
    )
    assert.throws(
      () => store.getTask(bad),
      (e) => e instanceof StateError && /缺 taskId/.test(e.message),
      `getTask taskId=${JSON.stringify(bad)} 必须报缺参数`,
    )
  }
  // 反向：title 空也要报「缺 title」，而不是建出一个没有标题的任务
  assert.throws(
    () => store.createTask({ taskId: 'T-null-title', projectId: 'P001', title: '' }),
    (e) => e instanceof StateError && /缺 title/.test(e.message),
  )
})

test('appendEvent 传 undefined 的 actor 不崩（最后一关归一化）', () => {  const { store } = setup()
  // 防御纵深：就算有路径绕过 assertSessionId，落库这一关也不许把 undefined 送进 SQL
  const ev = store.appendEvent('P001', 'MANUAL_NOTE', { a: 1 }, undefined, undefined)
  assert.equal(ev.eventType, 'MANUAL_NOTE')
  assert.equal(ev.actorSessionId, null, 'undefined 必须归一化成 null')
  assert.equal(ev.taskId, null)
})

// ─────────── v3：阻塞三件套与「只在该出声时出声」 ───────────
//
// 这一组的判据都必须**能红**：删掉 context.ts 里的到期过滤，第一条会失败；
// 删掉 store.ts 的两向硬判据，第四、五条会失败。

/** 手写一份带阻塞任务的最小快照（纯函数测试用，不必落库） */
function snapshotWithBlocked(blockedTask) {
  return {
    projectId: 'P001',
    title: '测试项目',
    goal: '验证状态中心的不变量',
    goalSource: 'tests/store.test.mjs',
    counts: { total: 1, blocked: 1 },
    blockedTasks: [blockedTask],
  }
}

test('★ 未到复查时刻的阻塞不进注入（知道有，但不展开）', () => {
  const { store } = setup()
  const text = renderProjectContext({
    snapshot: snapshotWithBlocked({
      taskId: 'T1',
      title: '等外部',
      nextAction: '后天再看',
      reviewAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
    link: store.getSessionLink('S100'),
    myTask: null,
  })
  assert.doesNotMatch(text, /阻塞：/, '未到期就不该出现在注入里——每步一行不变的阻塞是纯租金')
  assert.match(text, /1 阻塞/, '但「有几条阻塞」必须一直可见：不展开 ≠ 不知道')
})

test('★ 到了复查时刻 ⇒ 阻塞展开，并带上「下一步」', () => {
  const { store } = setup()
  const text = renderProjectContext({
    snapshot: snapshotWithBlocked({
      taskId: 'T1',
      title: '等外部',
      nextAction: '催对方',
      reviewAt: new Date(Date.now() - 60_000).toISOString(),
    }),
    link: store.getSessionLink('S100'),
    myTask: null,
  })
  assert.match(text, /阻塞：.*T1 等外部/)
  assert.match(text, /下一步：催对方/, '出声时必须说清下一步，否则只是换个地方干瞪眼')
})

test('缺 reviewAt 的旧数据（v2 遗留）照常出声——容错方向不许静默吞掉阻塞', () => {
  const { store } = setup()
  const text = renderProjectContext({
    snapshot: snapshotWithBlocked({ taskId: 'T1', title: '遗留阻塞' }),
    link: store.getSessionLink('S100'),
    myTask: null,
  })
  assert.match(text, /阻塞：.*T1 遗留阻塞/)
})

test('★ 标 blocked 却不给三件套 ⇒ 抛错（不许造出「不知道为什么卡」的条目）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x', acceptance: [] })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  assert.throws(
    () =>
      store.updateTask({
        taskId: 'T1',
        sessionId: 'S100',
        expectedRevision: store.getTask('T1').revision,
        status: 'blocked',
      }),
    /必须带「卡在哪/,
  )
  assert.equal(store.getTask('T1').status, 'claimed', '被拒之后状态不能变')
})

test('★ 非 blocked 却带三件套 ⇒ 抛错（它们会被清空，静默丢弃会让人以为记下了）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x', acceptance: [] })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  assert.throws(
    () =>
      store.updateTask({
        taskId: 'T1',
        sessionId: 'S100',
        expectedRevision: store.getTask('T1').revision,
        status: 'in_progress',
        blocked: { reason: 'r', nextAction: 'n', reviewAt: new Date().toISOString() },
      }),
    /不是 blocked，不能带阻塞三件套/,
  )
})

test('三件套落表可读回；解除阻塞时三列清空（当前状态归表，历史归事件）', () => {
  const { store } = setup()
  store.createTask({ taskId: 'T1', projectId: 'P001', title: 'x', acceptance: [] })
  store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 })
  const iso = '2026-12-01T00:00:00.000Z'
  const t0 = store.getTask('T1')
  const blocked = store.updateTask({
    taskId: 'T1',
    sessionId: 'S100',
    expectedRevision: t0.revision,
    status: 'blocked',
    blocked: { reason: '卡住的原因', nextAction: '下次的动作', reviewAt: iso },
  })
  assert.equal(blocked.blockedReason, '卡住的原因')
  assert.equal(blocked.nextAction, '下次的动作')
  assert.equal(blocked.reviewAt, iso)

  const resumed = store.updateTask({
    taskId: 'T1',
    sessionId: 'S100',
    expectedRevision: blocked.revision,
    status: 'in_progress',
  })
  assert.equal(resumed.blockedReason, null, '解除阻塞必须清空，否则「为什么卡着」会有两个答案')
  assert.equal(resumed.nextAction, null)
  assert.equal(resumed.reviewAt, null)
})

