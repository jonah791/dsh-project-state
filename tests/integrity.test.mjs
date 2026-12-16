/**
 * 第三批权威状态完整性回归：证据同事务、释放事务化、状态机/owner、快照水位诚实。
 * 全部在独立内存库或 ':memory:' 工具注册表执行，不触生产库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { openStateDb } from '../lib/db.js'
import { ProjectStore, StateError, StaleRevisionError } from '../lib/store.js'
import { apply } from '../lib/index.js'

const PROJECT = {
  projectId: 'P001',
  title: '完整性测试',
  goal: '证明权威状态不说谎',
  goalSource: 'tests/integrity.test.mjs:1',
}

function setup(workspace = null) {
  const db = openStateDb(':memory:')
  const store = new ProjectStore(db)
  store.createProject({ ...PROJECT, workspace })
  store.registerSession({ sessionId: 'S100', projectId: 'P001', rootSessionId: 'S100', role: 'lead' })
  store.registerSession({ sessionId: 'S200', projectId: 'P001', rootSessionId: 'S100', role: 'worker' })
  return { db, store }
}

function newTask(store, taskId, extra = {}) {
  return store.createTask({ taskId, projectId: 'P001', title: taskId, ...extra })
}

function claimed(store, taskId = 'T1', sessionId = 'S100') {
  newTask(store, taskId)
  return store.claimTask({ taskId, sessionId, expectedRevision: 0 })
}

function accepted(store, taskId = 'T1') {
  claimed(store, taskId)
  const t = store.updateTask({ taskId, sessionId: 'S100', expectedRevision: 1, status: 'review' })
  return store.completeTask({ taskId, sessionId: 'S100', expectedRevision: t.revision, evidence: ['done'] }).task
}

function eventTypes(store) {
  return store.getEvents('P001', 0, 1000).map((e) => e.eventType)
}

function assertSnapshotAligned(store, db, projectId = 'P001') {
  const snap = store.getSnapshot(projectId)
  const last = store.getEvents(projectId, 0, 1000).at(-1)
  assert.ok(snap !== null)
  assert.equal(snap.snapshot_sequence, last?.sequence ?? 0, '快照水位应等于该项目最大事件序号')
  const tasks = store.listTasks(projectId)
  assert.deepEqual(snap.counts, {
    total: tasks.length,
    completed: tasks.filter((t) => t.status === 'completed').length,
    active: tasks.filter((t) => t.status === 'claimed' || t.status === 'in_progress').length,
    review: tasks.filter((t) => t.status === 'review').length,
    blocked: tasks.filter((t) => t.status === 'blocked').length,
    ready: tasks.filter((t) => t.ready).length,
  }, '快照是当前任务行的物化聚合，计数须与行一致')
}

// ─────────────────────── attachEvidence：行与事件同事务 ───────────────────────

test('attach：行、列表、对账均可见；revision+1、恰一条事件、水位对齐', () => {
  const { db, store } = setup()
  claimed(store)
  const t = store.attachEvidence({ taskId: 'T1', sessionId: 'S100', evidence: ['tests 1/1'], expectedRevision: 1 })
  assert.deepEqual(store.getTask('T1').evidence, ['tests 1/1'])
  assert.deepEqual(store.listTasks('P001')[0].evidence, ['tests 1/1'])
  assert.equal(t.revision, 2)
  assert.deepEqual(store.reconcileTask({ taskId: 'T1' }).evidenceProbes.map((p) => p.entry), ['tests 1/1'])
  const events = store.getEvents('P001', 0, 1000).filter((e) => e.eventType === 'EVIDENCE_ATTACHED')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].data.evidence, ['tests 1/1'])
  assert.equal(events[0].actorSessionId, 'S100')
  assertSnapshotAligned(store, db)
})

test('attach → review → complete：先挂的证据被保留并可与完成证据合并', () => {
  const { store } = setup()
  claimed(store)
  store.attachEvidence({ taskId: 'T1', sessionId: 'S100', evidence: ['A'] })
  const review = store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, status: 'review' })
  assert.throws(
    () => store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: review.revision, evidence: [] }),
    (e) => e instanceof StateError && /证据/.test(e.message),
  )
  const done = store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: review.revision, evidence: ['B'] })
  assert.deepEqual(done.task.evidence, ['A', 'B'])
  assert.equal(done.task.ownerSessionId, null)
  assert.equal(done.task.leaseExpiresAt, null)
})

test('attach 幂等：重复证据不变更 revision、不追加事件；可选 revision 过期按 Stale 拒绝', () => {
  const { store } = setup()
  claimed(store)
  const first = store.attachEvidence({ taskId: 'T1', sessionId: 'S100', evidence: ['A', 'A'] })
  assert.equal(first.revision, 2)
  const before = eventTypes(store).length
  const duplicate = store.attachEvidence({ taskId: 'T1', sessionId: 'S100', evidence: ['A'] })
  assert.equal(duplicate.revision, 2)
  assert.equal(eventTypes(store).length, before)
  assert.throws(
    () => store.attachEvidence({ taskId: 'T1', sessionId: 'S100', evidence: ['B'], expectedRevision: 1 }),
    StaleRevisionError,
  )
  assert.deepEqual(store.getTask('T1').evidence, ['A'])
  assert.equal(eventTypes(store).length, before)
})

test('attach 权限与终态：非 owner、completed/cancelled/failed 均拒绝且零副作用', () => {
  const { store } = setup()
  claimed(store)
  const before = eventTypes(store).length
  assert.throws(
    () => store.attachEvidence({ taskId: 'T1', sessionId: 'S200', evidence: ['越权'] }),
    (e) => e instanceof StateError && /无权挂证据/.test(e.message),
  )
  assert.deepEqual(store.getTask('T1').evidence, [])
  assert.equal(store.getTask('T1').revision, 1)
  assert.equal(eventTypes(store).length, before)

  accepted(store, 'DONE')
  for (const [id, transition] of [['FAIL', 'failed'], ['CANCEL', 'cancelled']]) {
    claimed(store, id)
    store.attachEvidence({ taskId: id, sessionId: 'S100', evidence: ['历史'] })
    store.updateTask({ taskId: id, sessionId: 'S100', expectedRevision: 2, status: transition })
    const rev = store.getTask(id).revision
    assert.throws(() => store.attachEvidence({ taskId: id, sessionId: 'S100', evidence: ['迟到'] }), /已终结/)
    assert.equal(store.getTask(id).revision, rev)
    assert.deepEqual(store.getTask(id).evidence, ['历史'])
  }
  const revDone = store.getTask('DONE').revision
  assert.throws(() => store.attachEvidence({ taskId: 'DONE', sessionId: 'S100', evidence: ['迟到'] }), /已终结/)
  assert.equal(store.getTask('DONE').revision, revDone)
})

// ─────────────────────── releaseTask：事务、owner、状态、清租约/指针 ───────────────────────

test('release 正常路径：owner 释放后 ready、owner/lease/指针清空、事件与快照同事务对齐', () => {
  const { db, store } = setup()
  claimed(store)
  assert.equal(store.getSessionLink('S100').assignedTaskId, 'T1')
  const released = store.releaseTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1 })
  assert.equal(released.status, 'ready')
  assert.equal(released.ownerSessionId, null)
  assert.equal(released.leaseExpiresAt, null)
  assert.equal(released.revision, 2)
  assert.equal(store.getSessionLink('S100').assignedTaskId, null)
  const ev = store.getEvents('P001', 0, 1000).filter((e) => e.eventType === 'TASK_RELEASED')
  assert.equal(ev.length, 1)
  assert.deepEqual(ev[0].data, { previousStatus: 'claimed', previousOwnerSessionId: 'S100', nextStatus: 'ready' })
  assertSnapshotAligned(store, db)
  assert.equal(store.claimTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 2 }).ownerSessionId, 'S200')
})

test('release 非 owner / 过期 revision / 无主：拒绝且行、事件、revision 全部不变', () => {
  const { store } = setup()
  claimed(store)
  newTask(store, 'FREE')
  for (const [input, ErrorType] of [
    [{ taskId: 'T1', sessionId: 'S200', expectedRevision: 1 }, StateError],
    [{ taskId: 'T1', sessionId: 'S100', expectedRevision: 0 }, StaleRevisionError],
    [{ taskId: 'FREE', sessionId: 'S100', expectedRevision: 0 }, StateError],
  ]) {
    const before = store.getTask(input.taskId)
    const n = eventTypes(store).length
    assert.throws(() => store.releaseTask(input), ErrorType)
    assert.deepEqual(store.getTask(input.taskId), before)
    assert.equal(eventTypes(store).length, n)
  }
})

test('release 终态不可重置：completed、cancelled、failed 一律拒绝', () => {
  const { store } = setup()
  accepted(store, 'DONE')
  for (const [id, target] of [['FAILED', 'failed'], ['CANCELLED', 'cancelled']]) {
    claimed(store, id)
    store.updateTask({ taskId: id, sessionId: 'S100', expectedRevision: 1, status: target })
  }
  for (const id of ['DONE', 'FAILED', 'CANCELLED']) {
    const before = store.getTask(id)
    const n = eventTypes(store).length
    assert.throws(
      () => store.releaseTask({ taskId: id, sessionId: 'S100', expectedRevision: before.revision }),
      (e) => e instanceof StateError && /无权释放|无人持有|只有 claimed/.test(e.message),
    )
    assert.deepEqual(store.getTask(id), before)
    assert.equal(eventTypes(store).length, n)
  }
})

test('release 清阻塞三件套与租约；依赖未满足时回到 draft；review 可由 owner 撤回 ready', () => {
  const { db, store } = setup()
  claimed(store)
  const iso = '2026-12-01T00:00:00.000Z'
  const blocked = store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'blocked', blocked: { reason: 'r', nextAction: 'n', reviewAt: iso } })
  assert.ok(blocked.blockedReason)
  const unblocked = store.releaseTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: blocked.revision })
  assert.equal(unblocked.status, 'ready')
  assert.equal(unblocked.blockedReason, null)
  assert.equal(unblocked.nextAction, null)
  assert.equal(unblocked.reviewAt, null)
  assert.equal(unblocked.leaseExpiresAt, null)

  claimed(store, 'REV')
  store.updateTask({ taskId: 'REV', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  const back = store.releaseTask({ taskId: 'REV', sessionId: 'S100', expectedRevision: 2 })
  assert.equal(back.status, 'ready')
  assert.equal(back.ownerSessionId, null)

  claimed(store, 'DEP')
  db.prepare('UPDATE project_tasks SET dependencies = ? WHERE task_id = ?').run(JSON.stringify(['NOT_DONE']), 'DEP')
  const draft = store.releaseTask({ taskId: 'DEP', sessionId: 'S100', expectedRevision: 1 })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.ready, false)
})

test('release 快照写入失败时整笔回滚：行与事件都不留半状态', () => {
  const { store } = setup()
  claimed(store)
  const before = store.getTask('T1')
  const n = eventTypes(store).length
  const original = store.refreshSnapshotInner
  store.refreshSnapshotInner = () => { throw new Error('injected snapshot failure') }
  try {
    assert.throws(() => store.releaseTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1 }), /injected snapshot failure/)
  } finally {
    store.refreshSnapshotInner = original
  }
  assert.deepEqual(store.getTask('T1'), before)
  assert.equal(eventTypes(store).length, n)
})

// ─────────────────────── 状态机与 owner ───────────────────────

test('updateTask：未认领 ready 仅可 blocked/cancelled；禁止绕 claim 进入 claimed/in_progress/review', () => {
  const { store } = setup()
  newTask(store, 'T1')
  for (const status of ['claimed', 'in_progress', 'review']) {
    assert.throws(() => store.updateTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 0, status }), StateError)
    assert.equal(store.getTask('T1').status, 'ready')
  }
  const blocked = store.updateTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 0, status: 'blocked', blocked: { reason: '等外部', nextAction: '稍后看', reviewAt: '2026-12-01T00:00:00.000Z' } })
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.ownerSessionId, null)
  newTask(store, 'T2')
  assert.equal(store.updateTask({ taskId: 'T2', sessionId: 'S200', expectedRevision: 0, status: 'cancelled' }).status, 'cancelled')
})

test('终态 completed/cancelled/failed 不能经 updateTask 复活；cancelled/failed 清 owner 与租约', () => {
  const { store } = setup()
  accepted(store, 'DONE')
  claimed(store, 'FAIL')
  const failed = store.updateTask({ taskId: 'FAIL', sessionId: 'S100', expectedRevision: 1, status: 'failed' })
  assert.equal(failed.ownerSessionId, null)
  assert.equal(failed.leaseExpiresAt, null)
  claimed(store, 'CANCEL')
  const cancelled = store.updateTask({ taskId: 'CANCEL', sessionId: 'S100', expectedRevision: 1, status: 'cancelled' })
  assert.equal(cancelled.ownerSessionId, null)
  assert.equal(cancelled.leaseExpiresAt, null)
  for (const id of ['DONE', 'FAIL', 'CANCEL']) {
    const before = store.getTask(id)
    const n = eventTypes(store).length
    for (const status of ['in_progress', 'review', 'cancelled']) {
      assert.throws(() => store.updateTask({ taskId: id, sessionId: 'S100', expectedRevision: before.revision, status }), StateError)
    }
    assert.deepEqual(store.getTask(id), before)
    assert.equal(eventTypes(store).length, n)
  }
})

test('blocked 可重复报阻塞：owned 的复查时间/原因可更新，无主 blocked 也可 fenced 更新，不续租且水位对齐', () => {
  const { db, store } = setup()
  const oldBlocked = { reason: '旧原因', nextAction: '旧动作', reviewAt: '2026-12-01T00:00:00.000Z' }
  const newBlocked = { reason: '新原因', nextAction: '新动作', reviewAt: '2026-12-02T00:00:00.000Z' }
  claimed(store, 'OWNED')
  const first = store.updateTask({ taskId: 'OWNED', sessionId: 'S100', expectedRevision: 1, status: 'blocked', blocked: oldBlocked })
  const again = store.updateTask({ taskId: 'OWNED', sessionId: 'S100', expectedRevision: first.revision, status: 'blocked', blocked: newBlocked })
  assert.equal(again.status, 'blocked')
  assert.equal(again.revision, 3)
  assert.equal(again.ownerSessionId, 'S100')
  assert.equal(again.leaseExpiresAt, null)
  assert.deepEqual({ reason: again.blockedReason, nextAction: again.nextAction, reviewAt: again.reviewAt }, newBlocked)
  assert.equal(store.getEvents('P001', 0, 1000).filter((e) => e.eventType === 'TASK_BLOCKED' && e.taskId === 'OWNED').length, 2)

  newTask(store, 'FREE')
  const free1 = store.updateTask({ taskId: 'FREE', sessionId: 'S200', expectedRevision: 0, status: 'blocked', blocked: oldBlocked })
  const free2 = store.updateTask({ taskId: 'FREE', sessionId: 'S200', expectedRevision: free1.revision, status: 'blocked', blocked: newBlocked })
  assert.equal(free2.revision, 2)
  assert.equal(free2.ownerSessionId, null)
  assert.equal(free2.blockedReason, '新原因')
  assertSnapshotAligned(store, db)
})

test('review 可由 owner 退回 in_progress；非 owner 修改或完成均被拒且无脏事件', () => {
  const { store } = setup()
  claimed(store)
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  const before = store.getTask('T1')
  const n = eventTypes(store).length
  assert.throws(() => store.updateTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: before.revision, status: 'in_progress' }), /无权修改/)
  assert.throws(() => store.completeTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: before.revision, evidence: ['冒充'] }), /只有持有它的 owner/)
  assert.deepEqual(store.getTask('T1'), before)
  assert.equal(eventTypes(store).length, n)
  const back = store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: before.revision, status: 'in_progress' })
  assert.equal(back.status, 'in_progress')
  assert.ok(back.leaseExpiresAt)
})

test('claim：终态/review 不可复活；已 claimed 同 owner 只续租且保留状态；无主 blocked 可被接管并清三件套', () => {
  const { store } = setup()
  accepted(store, 'DONE')
  assert.throws(() => store.claimTask({ taskId: 'DONE', sessionId: 'S100', expectedRevision: 3 }), /已终结/)
  claimed(store, 'ACTIVE')
  store.updateTask({ taskId: 'ACTIVE', sessionId: 'S100', expectedRevision: 1, status: 'in_progress' })
  const renewed = store.claimTask({ taskId: 'ACTIVE', sessionId: 'S100', expectedRevision: 2 })
  assert.equal(renewed.status, 'in_progress')
  assert.equal(renewed.revision, 3)
  assert.ok(store.getEvents('P001', 0, 1000).some((e) => e.eventType === 'TASK_CLAIMED' && e.taskId === 'ACTIVE' && e.data.renewal === true))
  claimed(store, 'RV')
  store.updateTask({ taskId: 'RV', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  assert.throws(() => store.claimTask({ taskId: 'RV', sessionId: 'S100', expectedRevision: 2 }), /不能认领/)
  newTask(store, 'ORPHAN')
  store.updateTask({ taskId: 'ORPHAN', sessionId: 'S200', expectedRevision: 0, status: 'blocked', blocked: { reason: 'r', nextAction: 'n', reviewAt: '2026-12-01T00:00:00.000Z' } })
  const adopted = store.claimTask({ taskId: 'ORPHAN', sessionId: 'S200', expectedRevision: 1 })
  assert.equal(adopted.status, 'claimed')
  assert.equal(adopted.ownerSessionId, 'S200')
  assert.equal(adopted.blockedReason, null)
  assert.ok(adopted.leaseExpiresAt)
})

test('claim 过期租约拒绝并指向 reclaim；回收后清指针、回 ready，才可被新会话认领', () => {
  const { db, store } = setup()
  claimed(store)
  db.prepare('UPDATE project_tasks SET lease_expires_at = ? WHERE task_id = ?').run('2026-01-01T00:00:00.000Z', 'T1')
  assert.throws(() => store.claimTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1 }), /project_reclaim_leases/)
  const r = store.reclaimExpiredLeases({ now: '2026-01-01T00:01:00.000Z' })
  assert.equal(r.reclaimed.length, 1)
  assert.equal(store.getSessionLink('S100').assignedTaskId, null)
  assert.equal(store.getTask('T1').status, 'ready')
  assert.equal(store.getTask('T1').ownerSessionId, null)
  assert.equal(store.claimTask({ taskId: 'T1', sessionId: 'S200', expectedRevision: 2 }).status, 'claimed')
  assert.deepEqual(store.reclaimExpiredLeases({ now: '2026-01-01T00:01:00.000Z' }).reclaimed, [])
})

// ─────────────────────── 快照水位与语义诚实 ───────────────────────

test('快照水位：新 session、完成的验收拒绝都同步推进；rebuildSnapshot 从当前行重算而非事件重放', () => {
  const { db, store } = setup()
  store.registerSession({ sessionId: 'S300', projectId: 'P001', rootSessionId: 'S100', role: 'worker' })
  assertSnapshotAligned(store, db)
  claimed(store, 'T1')
  store.updateTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 1, status: 'review' })
  db.prepare('UPDATE project_tasks SET acceptance = ? WHERE task_id = ?').run(JSON.stringify(['file:never-there.csv']), 'T1')
  const before = store.getTask('T1')
  assert.throws(
    () => store.completeTask({ taskId: 'T1', sessionId: 'S100', expectedRevision: 2, evidence: ['声称完成'] }),
    /验收条件未通过/,
  )
  assert.equal(store.getTask('T1').status, 'review')
  assert.ok(store.getEvents('P001', 0, 1000).some((e) => e.eventType === 'TASK_ACCEPTANCE_REJECTED'))
  assertSnapshotAligned(store, db)
  // 人为只在事件里塞一条证据（模拟历史 seq53 的分叉形态）。rebuild 只重算当前行，不会凭空恢复事件证据。
  store.appendEvent('P001', 'EVIDENCE_ATTACHED', { evidence: ['仅事件，不在行'] }, 'T1', 'S100')
  assert.equal(store.getTask('T1').revision, before.revision)
  assert.equal(store.rebuildSnapshot('P001').snapshot_sequence, store.getEvents('P001', 0, 1000).at(-1).sequence)
  assert.deepEqual(store.listTasks('P001')[0].evidence, [])
  assert.equal(store.getTask('T1').revision, before.revision)
})

// ─────────────────────── 工具层：project_attach_evidence / project_release_task ───────────────────────

function toolRegistry() {
  const tools = new Map()
  const handlers = new Map()
  const ctx = {
    tools: { register: (t) => tools.set(t.name, t) },
    provide: () => {},
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
    },
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  }
  apply(ctx, { enabled: true, dbPath: ':memory:', injectEnabled: false, autoAttach: false })
  const call = async (name, args) => {
    const tool = tools.get(name)
    assert.ok(tool, `工具 ${name} 应已注册`)
    const result = await tool.execute(args)
    return result.text
  }
  const emit = async (name, ...args) => {
    for (const handler of handlers.get(name) ?? []) await handler(...args)
  }
  return { call, emit }
}

test('工具面：attach_evidence 真落行、release_task 走事务且终态重置被拒', async () => {
  const { call } = toolRegistry()
  assert.match(await call('project_create', { ...PROJECT }), /项目 P001 已建/)
  assert.match(await call('project_create_task', { projectId: 'P001', taskId: 'TOOL-1', title: '工具任务' }), /rev0/)
  assert.match(await call('project_claim_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 0 }), /claimed.*rev1/)
  assert.match(await call('project_attach_evidence', { taskId: 'TOOL-1', sessionId: 'S100', evidence: '工具证据', revision: 1 }), /rev2.*工具证据/)
  const listed = await call('project_list_tasks', { projectId: 'P001' })
  assert.match(listed, /证据：工具证据/)
  assert.match(await call('project_release_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 2 }), /ready.*rev3.*无所有者|ready.*rev3/)
  assert.equal((await call('project_release_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 2 })).startsWith('❌'), true)
  assert.match(await call('project_claim_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 3 }), /claimed.*rev4/)
  await call('project_report_progress', { taskId: 'TOOL-1', sessionId: 'S100', revision: 4, status: 'review', evidence: '完成证据' })
  assert.match(await call('project_complete_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 5, evidence: '收尾' }), /✅ 完成/)
  const before = await call('project_release_task', { taskId: 'TOOL-1', sessionId: 'S100', revision: 6 })
  assert.match(before, /^❌/)
  assert.match(await call('project_list_tasks', { projectId: 'P001' }), /TOOL-1 \[completed\] rev6/)
})

test('工具面：只有成功压缩（compaction/summary）才清注入去重键；失败 end{error} 不重复注入', async () => {
  const tools = new Map()
  const handlers = new Map()
  const ctx = {
    tools: { register: (t) => tools.set(t.name, t) },
    provide: () => {},
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
    },
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  }
  apply(ctx, { enabled: true, dbPath: ':memory:', injectEnabled: true, autoAttach: false })
  const call = async (name, args) => (await tools.get(name).execute(args)).text
  assert.match(await call('project_create', { ...PROJECT }), /项目 P001 已建/)
  assert.match(await call('project_register_session', { projectId: 'P001', sessionId: 'S100', rootSessionId: 'S100', role: 'lead' }), /S100|已关联|注册/)
  const emit = async (name, ...args) => {
    for (const handler of handlers.get(name) ?? []) await handler(...args)
  }
  const preStep = handlers.get('agent/pre-step')[0]
  const agent = { id: 'S100', session: { id: 'S100', header: { origin: 'root' } } }
  const signal = { throwIfAborted() {} }
  const next = async () => ({ kind: 'enter', messages: [] })
  const run = async () => preStep({ agent, step: 1, signal }, next)
  const countInjections = (decision) => decision.messages.filter((m) => m.source?.kind === 'dsh-project-state').length

  assert.equal(countInjections(await run()), 1, '首步注入一次')
  assert.equal(countInjections(await run()), 0, '同一轮不重复')
  await emit('session/event', { id: 'S100' }, { type: 'compaction/end', data: { error: '压缩失败' } })
  assert.equal(countInjections(await run()), 0, '失败压缩未替换上下文，不得重复注入')
  await emit('session/event', { id: 'S100' }, { type: 'compaction/summary', data: {} })
  assert.equal(countInjections(await run()), 1, '成功压缩后下一 pre-step 恰好重注一次')
  assert.equal(countInjections(await run()), 0, '重注后再次去重')
})
