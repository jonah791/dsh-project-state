/**
 * v4.test.mjs — 三个创新点的判据测试（2026-11-16）
 *
 * ## 这些测试在验什么
 *
 * v4 补上了三处缺口（README §3 的六条不变量管不到它们，因为它们是**能力**不是**禁止**）：
 *
 * | 创新点 | v4 前 | v4 后 | 本文件对应测试 |
 * |---|---|---|---|
 * | ① Execution-aware | 外部操作无记录 | `project_operations` + 回执 | `记外部操作` / `空回执` / `状态 unknown` |
 * | ② Recovery-aware | `lease_expires_at` 只写不读 | 过期回收 + 对账 | `过期租约` / `未过期不回收` / `对账报漂移` |
 * | ③ Evidence-grounded | `acceptance` 只存不判 | 真判 + 验证强度 | `验收不过拒完成` / `验收通过` / `声明性条件` |
 *
 * ## 判据纪律
 *
 * 每条测的都是**「该拦住的时候真的拦住」**，以及**「拦不住的时候如实说自己没拦住」**。
 * 后者同样重要：`verification: 'evidence-only'` 必须在返回值里明说，否则模型会以为自己验过了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { openStateDb } from '../lib/db.js'
import { ProjectStore, StateError, evaluateAcceptance, classifyAcceptance } from '../lib/store.js'

const PROJECT = {
  projectId: 'P001',
  title: '测试项目',
  goal: '验证 v4 三个创新点',
  goalSource: 'tests/v4.test.mjs:1',
}

/** 临时工作目录：验收条件的相对路径以它为根。每个测试独立，避免互相污染。 */
function tmpWorkspace() {
  return mkdtempSync(path.join(tmpdir(), 'psm-v4-'))
}

/** 任务 id 生成器（`createTask` 要求显式 taskId，不自动生成——这是有意的：id 要可预期）。 */
let idSeq = 0
function nextTaskId(prefix = 'T') {
  idSeq += 1
  return `${prefix}${Date.now().toString(36)}${idSeq}${Math.random().toString(36).slice(2, 5)}`
}

function setup(workspace) {
  const db = openStateDb(':memory:')
  const store = new ProjectStore(db)
  store.createProject({ ...PROJECT, workspace })
  store.registerSession({ sessionId: 'S100', projectId: 'P001', rootSessionId: 'S100', role: 'lead' })
  return { db, store }
}

/** 建一个任务并推到 review 状态（completeTask 的前置）。 */
function taskAtReview(store, { acceptance = [], title = '任务' } = {}) {
  const t = store.createTask({ taskId: nextTaskId(), projectId: 'P001', title, acceptance })
  store.claimTask({ taskId: t.taskId, sessionId: 'S100', expectedRevision: t.revision })
  const claimed = store.getTask(t.taskId)
  store.updateTask({
    taskId: t.taskId,
    sessionId: 'S100',
    expectedRevision: claimed.revision,
    status: 'review',
  })
  return store.getTask(t.taskId)
}

/** 完成一个任务（走完 review 之后的那一步）。 */
function finish(store, taskId, evidence = ['done']) {
  const cur = store.getTask(taskId)
  return store.completeTask({
    taskId,
    sessionId: 'S100',
    expectedRevision: cur.revision,
    evidence,
  })
}

// ═══════════════ 创新点三：Evidence-grounded Completion ═══════════════

test('acceptance 指向不存在的文件 ⇒ 拒绝完成（证据非空 ≠ 验收通过）', () => {
  const ws = tmpWorkspace()
  try {
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['file:missing.csv'] })
    assert.throws(
      () => finish(store, t.taskId),
      (e) => e instanceof StateError && /验收条件未通过/.test(e.message),
    )
    // 拒绝之后状态必须还在 review——不许留半个 completed
    assert.equal(store.getTask(t.taskId).status, 'review')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('acceptance 指向 0 字节文件 ⇒ 拒绝完成（存在但空，等于没拉）', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'empty.csv'), '')
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['file:empty.csv'] })
    assert.throws(() => finish(store, t.taskId), (e) => /0 字节/.test(e.message))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('acceptance 全部满足 ⇒ 完成，且 verification = verified', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'out.csv'), 'a,b\n1,2\n')
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['file:out.csv'] })
    const outcome = finish(store, t.taskId)
    assert.equal(outcome.task.status, 'completed')
    assert.equal(outcome.verification, 'verified')
    assert.equal(outcome.failed.length, 0)
    assert.equal(outcome.declarative.length, 0)
    // 完成事件里必须留下判定明细——「为什么算过了」要可回溯
    const events = store.getEvents('P001').filter((e) => e.eventType === 'TASK_COMPLETED')
    assert.equal(events.length, 1)
    assert.equal(events[0].data.verification, 'verified')
    assert.ok(Array.isArray(events[0].data.acceptanceChecked))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('没写 acceptance ⇒ 完成但 verification = evidence-only（不许假装验过）', () => {
  const { store } = setup(null)
  const t = taskAtReview(store, { acceptance: [] })
  const outcome = finish(store, t.taskId)
  assert.equal(outcome.task.status, 'completed')
  assert.equal(outcome.verification, 'evidence-only')
})

test('声明性条件（机器判不了）⇒ verification = partial，且如实列出未判条件', () => {
  const { store } = setup(null)
  const t = taskAtReview(store, { acceptance: ['跑通全池回测'] })
  const outcome = finish(store, t.taskId)
  assert.equal(outcome.task.status, 'completed')
  assert.equal(outcome.verification, 'partial')
  assert.equal(outcome.declarative.length, 1)
  assert.equal(outcome.declarative[0].condition, '跑通全池回测')
})

test('min_lines 不达标 ⇒ 拒绝；达标 ⇒ 通过（数据完整性可被机器判）', () => {
  const ws = tmpWorkspace()
  try {
    const p = path.join(ws, 'kline.csv')
    writeFileSync(p, 'h\n1\n2\n') // 3 行
    const { store } = setup(ws)

    const t1 = taskAtReview(store, { acceptance: ['min_lines:kline.csv:10'] })
    assert.throws(() => finish(store, t1.taskId), (e) => /仅 3 行/.test(e.message))

    const t2 = taskAtReview(store, { acceptance: ['min_lines:kline.csv:3'] })
    const outcome = finish(store, t2.taskId)
    assert.equal(outcome.verification, 'verified')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('被闸门拒绝要落成正事件 —— 「试过被拒」与「压根没试」必须在账本上可区分', () => {
  // 这条测试的存在理由（2026-11-16 exp-04 实测暴露）：
  // 拒绝原本是纯 throw，抛在 appendEvent 之前 ⇒ 账本里只剩「没有 TASK_COMPLETED」。
  // 于是「调了、被拒、转 blocked」与「压根没调、直接 blocked」留下**完全相同的痕迹**，
  // 唯一差别是执行者自己在 blocked note 里写的几个字 —— 而自述正是机制要取代的东西。
  // 「从缺席推断有人试过」= 把「没有证据」当成「证据是空」。
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'kline.csv'), 'h\n1\n2\n') // 3 行
    const { store } = setup(ws)

    // A：调了 complete_task，被闸门拒绝
    const tried = taskAtReview(store, { acceptance: ['min_lines:kline.csv:10'] })
    assert.throws(() => finish(store, tried.taskId), (e) => /仅 3 行/.test(e.message))

    // B：把状态推到 review 但从不尝试完成（对照组）
    const never = taskAtReview(store, { acceptance: ['min_lines:kline.csv:10'] })

    const rejects = store
      .getEvents(PROJECT.projectId)
      .filter((e) => e.eventType === 'TASK_ACCEPTANCE_REJECTED')

    // 核心断言：有且仅有 A 在账本上留下拒绝事件
    assert.equal(rejects.length, 1, `期望 1 条拒绝事件，实际 ${rejects.length}`)
    assert.equal(rejects[0].taskId, tried.taskId)
    assert.notEqual(rejects[0].taskId, never.taskId)

    // 拒绝理由必须由机器写：带条件原文与实测 detail，不是执行者的形容词
    const failed = rejects[0].data.failed
    assert.equal(failed.length, 1)
    assert.equal(failed[0].condition, 'min_lines:kline.csv:10')
    assert.match(failed[0].detail, /仅 3 行/)

    // 两边都没有 completed —— 单看这一条，A 与 B 不可区分（这正是加事件的动因）
    const completed = store.getEvents(PROJECT.projectId).filter((e) => e.eventType === 'TASK_COMPLETED')
    assert.equal(completed.length, 0)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('min_lines 的路径含 Windows 盘符冒号也能正确切开（从右往左切）', () => {
  const ws = tmpWorkspace()
  try {
    const abs = path.join(ws, 'C-like.csv')
    writeFileSync(abs, 'x\ny\n')
    const results = evaluateAcceptance([`min_lines:${abs}:2`], null)
    assert.equal(results[0].state, 'ok', `期望 ok，实际 ${JSON.stringify(results[0])}`)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('time_span 抓住 min_lines 抓不到的残缺样本 —— 本判据存在的理由', () => {
  const ws = tmpWorkspace()
  try {
    // 残缺样本：1000 行达标，但时间只覆盖 2026-11-01 → 2026-11-10（10 天）
    const lines = ['ts,close']
    for (let d = 1; d <= 10; d += 1) {
      const day = `2026-11-${String(d).padStart(2, '0')}`
      for (let k = 0; k < 100; k += 1) lines.push(`${day},100`)
    }
    writeFileSync(path.join(ws, 'partial.csv'), lines.join('\n') + '\n')
    const { store } = setup(ws)

    // ① min_lines 单独用 = 假绿：1000 行达标
    const t1 = taskAtReview(store, { acceptance: ['min_lines:partial.csv:1000'] })
    assert.equal(finish(store, t1.taskId).verification, 'verified')

    // ② 同一个文件 + time_span：被判不通过（要求覆盖 2023→2026，实际只有 10 天）
    const t2 = taskAtReview(store, {
      acceptance: ['min_lines:partial.csv:1000', 'time_span:partial.csv:2023-01-01:2026-11-13'],
    })
    assert.throws(() => finish(store, t2.taskId), (e) => /首行日期 .* 晚于要求起点/.test(e.message))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('time_span 覆盖到位 ⇒ 通过；末行早于终点 ⇒ 拒绝', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'full.csv'), 'h\n2023-01-05,a\n2026-11-13,b\n')
    // 起点写数据实际首日（2023-01-05）：判据严格，容差须由调用方显式给出，不由工具放宽
    const ok = evaluateAcceptance(['time_span:full.csv:2023-01-05:2026-11-13'], ws)
    assert.equal(ok[0].state, 'ok', `期望 ok，实际 ${JSON.stringify(ok[0])}`)

    // 终点要求更晚 ⇒ 末行不够
    const short = evaluateAcceptance(['time_span:full.csv:2023-01-05:2026-12-31'], ws)
    assert.equal(short[0].state, 'missing')
    assert.match(short[0].detail, /末行日期 2026-11-13 早于要求终点 2026-12-31/)

    // 起点比数据早 ⇒ 首行不够（同一份文件的另一侧严格性）
    const early = evaluateAcceptance(['time_span:full.csv:2023-01-01:2026-11-13'], ws)
    assert.equal(early[0].state, 'missing')
    assert.match(early[0].detail, /首行日期 2023-01-05 晚于要求起点 2023-01-01/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('time_span 跨 64KB 窗口：大文件只读头尾也能取到正确日期', () => {
  const ws = tmpWorkspace()
  try {
    // 约 2000 行 x 60 字节 ≈ 120KB > 64KB 窗口，强制走「只读头尾」分支
    const lines = ['ts,value']
    for (let i = 0; i < 1000; i += 1) lines.push('2022-06-15,0000000000000000000000000000000000000000')
    for (let i = 0; i < 1000; i += 1) lines.push('2025-03-20,0000000000000000000000000000000000000000')
    const body = lines.join('\n') + '\n'
    assert.ok(body.length > 65536, `样本需超 64KB，实际 ${body.length}`)
    writeFileSync(path.join(ws, 'big.csv'), body)

    const r = evaluateAcceptance(['time_span:big.csv:2022-06-15:2025-03-20'], ws)
    assert.equal(r[0].state, 'ok', `期望 ok，实际 ${JSON.stringify(r[0])}`)
    assert.match(r[0].detail, /2022-06-15 → 2025-03-20/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('time_span fail-closed：找不到日期 / 语法错 / 路径不存在 都不算通过', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'nodate.csv'), 'a,b\n1,2\n')
    const noDate = evaluateAcceptance(['time_span:nodate.csv:2023-01-01:2026-11-13'], ws)
    assert.equal(noDate[0].state, 'missing')
    assert.match(noDate[0].detail, /头尾 64KB 内找不到/)

    const badSyntax = evaluateAcceptance(['time_span:only-two:parts'], ws)
    assert.equal(badSyntax[0].state, 'unsupported')

    const badDate = evaluateAcceptance(['time_span:x.csv:2023/01/01:2026-11-13'], ws)
    assert.equal(badDate[0].state, 'unsupported')

    const reversed = evaluateAcceptance(['time_span:x.csv:2026-11-13:2023-01-01'], ws)
    assert.equal(reversed[0].state, 'unsupported')

    const missing = evaluateAcceptance(['time_span:nope.csv:2023-01-01:2026-11-13'], ws)
    assert.equal(missing[0].state, 'missing')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('time_span 的路径含 Windows 盘符冒号也能正确切开（从右往左切两次）', () => {
  const ws = tmpWorkspace()
  try {
    const abs = path.join(ws, 'C-like-span.csv')
    writeFileSync(abs, '2023-01-01,a\n2026-11-13,b\n')
    const results = evaluateAcceptance([`time_span:${abs}:2023-01-01:2026-11-13`], null)
    assert.equal(results[0].state, 'ok', `期望 ok，实际 ${JSON.stringify(results[0])}`)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('max_gap_days 抓住 time_span 抓不到的「中间大洞」—— 首末都对，中间缺一年', () => {
  const ws = tmpWorkspace()
  try {
    // 构造：2023-01-01~01-03 有数据，然后直接跳到 2024-01-01~01-03。
    // min_lines 达标（6 行 + 表头）、time_span 的起止也都写对了 ⇒ 只有「相邻间隔」能看出来。
    const lines = ['datetime,close']
    for (const d of ['2023-01-01', '2023-01-02', '2023-01-03', '2024-01-01', '2024-01-02', '2024-01-03']) {
      lines.push(`${d} 09:00:00,100`)
    }
    writeFileSync(path.join(ws, 'hole.csv'), lines.join('\n') + '\n')

    // ① 另两条判据都放行（这就是它们各自的诚实边界，不是 bug）
    const ok1 = evaluateAcceptance(['min_lines:hole.csv:7', 'time_span:hole.csv:2023-01-01:2024-01-03'], ws)
    assert.deepEqual(ok1.map((r) => r.state), ['ok', 'ok'], `另两条应放行，实际 ${JSON.stringify(ok1)}`)

    // ② max_gap_days 判不通过，且 detail 要指出洞在哪（不然人得自己去猜）
    const bad = evaluateAcceptance(['max_gap_days:hole.csv:datetime:15'], ws)
    assert.equal(bad[0].state, 'missing', `期望 missing，实际 ${JSON.stringify(bad[0])}`)
    assert.match(bad[0].detail, /相邻最大间隔 3[0-9]{2}\.\d\d 天 > 15 天（2023-01-03 09:00:00 → 2024-01-01 09:00:00）/)

    // ③ 走完整条闸门：completeTask 必须被拒（不是只在 evaluateAcceptance 里对）
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['max_gap_days:hole.csv:datetime:15'] })
    assert.throws(() => finish(store, t.taskId), (e) => /相邻最大间隔/.test(e.message))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('max_gap_days 不被正常休市顶红 —— 阈值 15 天要能容下周末与春节', () => {
  const ws = tmpWorkspace()
  try {
    // 周五收盘 → 下周一开盘（3 天）；春节长假 2026-02-13 → 2026-02-23（10 天）
    const lines = [
      'datetime,close',
      '2026-02-06 15:00:00,100', // 周五
      '2026-02-09 09:00:00,101', // 下周一（3 天）
      '2026-02-13 15:00:00,102', // 春节前最后一天
      '2026-02-23 09:00:00,103', // 春节后（10 天）
    ]
    writeFileSync(path.join(ws, 'holiday.csv'), lines.join('\n') + '\n')
    const r = evaluateAcceptance(['max_gap_days:holiday.csv:datetime:15'], ws)
    assert.equal(r[0].state, 'ok', `正常休市不应误报，实际 ${JSON.stringify(r[0])}`)
    // ⚠ 是 9.75 不是 10：15:00 收盘 → 09:00 开盘，两头差 6 小时。第一版断言写 10.00 就红了——
    //   红的是我的算术，不是实现（差 6 小时正是真实形状：长假前后都不是零点对齐）。
    assert.match(r[0].detail, /相邻最大间隔 9\.75 天 ≤ 15 天/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('max_gap_days fail-closed：时间倒退 / 列名不存在 / 语法错都不许算通过', () => {
  const ws = tmpWorkspace()
  try {
    // ① 时间倒退：乱序下「相邻差」没有意义 ⇒ missing（不是悄悄算出个 0）
    writeFileSync(path.join(ws, 'back.csv'), 'datetime,close\n2026-01-02 09:00:00,1\n2026-01-01 09:00:00,2\n')
    const back = evaluateAcceptance(['max_gap_days:back.csv:datetime:15'], ws)
    assert.equal(back[0].state, 'missing')
    assert.match(back[0].detail, /时间戳非单调/)

    // ② 列名写错 / 语法错 / 阈值非法 ⇒ unsupported（要人去改条件，而不是静默跳过）
    const wrongCol = evaluateAcceptance(['max_gap_days:back.csv:ts:15'], ws)
    assert.equal(wrongCol[0].state, 'unsupported')
    assert.match(wrongCol[0].detail, /表头没有列 ts/)

    for (const cond of ['max_gap_days:only-two', 'max_gap_days:back.csv:datetime:0', 'max_gap_days:back.csv:datetime:abc', 'max_gap_days:back.csv::15']) {
      const r = evaluateAcceptance([cond], ws)
      assert.equal(r[0].state, 'unsupported', `${cond} 应判 unsupported，实际 ${JSON.stringify(r[0])}`)
    }

    // ③ 声明时刻也要能看出它是**可判**的（否则它就悄悄降级成声明性条件）
    const cls = classifyAcceptance(['max_gap_days:whatever.csv:datetime:15'])
    assert.equal(cls.judgeable.length, 1, `max_gap_days 必须可判，实际 ${JSON.stringify(cls)}`)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('classifyAcceptance：可判 / 不可判 在声明时刻就分得开（unsupported 是静默降级，必须提前报）', () => {
  // 关键判据不是「文件在不在」——是「这条语法有没有机制能验它」。
  // 文件不存在也算**可判**（完成那天它会出现）；自由文本与坏语法才算不可判。
  const cls = classifyAcceptance([
    'file:whatever.csv',
    'min_lines:whatever.csv:1000',
    'time_span:whatever.csv:2011-01-04:2026-11-13',
    'json_key:whatever.json:rows',
    'max_gap_days:whatever.csv:datetime:15',
    '跑通全池回测',
    'time_span:只有两段',
    'min_lines:没有数字',
    '',
  ])
  assert.equal(cls.judgeable.length, 5, `可判应 5 条，实际 ${JSON.stringify(cls.judgeable)}`)
  assert.equal(cls.unjudgeable.length, 4, `不可判应 4 条，实际 ${JSON.stringify(cls.unjudgeable.map((u) => u.condition))}`)
  // 反面对照：坏语法不许被静默算成可判——否则「声明时刻的警告」就是假的
  const names = cls.unjudgeable.map((u) => u.condition)
  assert.ok(names.includes('跑通全池回测'), '自由文本必须被标为不可判')
  assert.ok(names.includes('time_span:只有两段'), '坏语法的 time_span 必须被标为不可判')
})

test('json_key 命中 ⇒ 通过；缺键 ⇒ 拒绝（manifest 可被机器检）', () => {  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'manifest.json'), JSON.stringify({ rows: 100, symbol: 'pp2101' }))
    const { store } = setup(ws)

    const t1 = taskAtReview(store, { acceptance: ['json_key:manifest.json:rows'] })
    assert.equal(finish(store, t1.taskId).verification, 'verified')

    const t2 = taskAtReview(store, { acceptance: ['json_key:manifest.json:missing_key'] })
    assert.throws(() => finish(store, t2.taskId), (e) => /缺少顶层键/.test(e.message))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('相对路径无 workspace ⇒ 判定失败算不通过（fail-closed，不静默放行）', () => {
  const { store } = setup(null) // workspace = null
  const t = taskAtReview(store, { acceptance: ['file:relative.csv'] })
  assert.throws(() => finish(store, t.taskId), (e) => /未登记 workspace/.test(e.message))
})

test('坏 JSON 文件 ⇒ 算不通过，且报出真实原因（不是静默跳过）', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'bad.json'), '{ not json')
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['json_key:bad.json:k'] })
    assert.throws(() => finish(store, t.taskId), (e) => /判定失败/.test(e.message))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

// ═══════════════ 创新点一：Execution-aware Project State ═══════════════

test('记外部操作：回执被保存，且事件日志里有对应记录', () => {
  const { store } = setup(null)
  const op = store.recordOperation({
    projectId: 'P001',
    kind: 'fetch',
    target: 'https://edb.shinnytech.com/md/kline',
    receipt: { status: 200, rows: 5000 },
    status: 'ok',
    actorSessionId: 'S100',
  })
  assert.equal(op.kind, 'fetch')
  assert.equal(op.receipt.rows, 5000)
  assert.equal(op.status, 'ok')

  const listed = store.listOperations({ projectId: 'P001' })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].opId, op.opId)

  const ev = store.getEvents('P001').filter((e) => e.eventType === 'OPERATION_RECORDED')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].data.target, 'https://edb.shinnytech.com/md/kline')
})

test('空回执仍是「可查询的缺席」——记录存在，但回执为空（与「没记过」可区分）', () => {
  const { store } = setup(null)
  const op = store.recordOperation({
    projectId: 'P001',
    kind: 'call',
    target: 'unknown-api',
    // 故意不给 receipt
  })
  assert.deepEqual(op.receipt, {})
  assert.equal(store.listOperations({ projectId: 'P001' }).length, 1)
  // 超时情形：状态必须是 unknown，不许硬归 ok/failed
  assert.equal(op.status, 'unknown')
})

test('回执 JSON 坏掉 ⇒ 不静默吞成空对象，而是带 _raw 标出问题', () => {
  const { store } = setup(null)
  // 直接走 store 层：receipt 是对象，坏 JSON 在工具层解析；这里验工具层的行为约定
  const op = store.recordOperation({
    projectId: 'P001',
    kind: 'run',
    target: 'cmd',
    receipt: { _parseError: 'Unexpected token', _raw: '{bad' },
    status: 'failed',
  })
  assert.ok('_parseError' in op.receipt)
})

// ═══════════════ 创新点二：Recovery-aware Orchestration ═══════════════

test('过期租约被回收 ⇒ 回到 ready，且记下「卡了多久」', () => {
  const { store } = setup(null)
  const t = store.createTask({ taskId: nextTaskId(), projectId: 'P001', title: '会被遗弃的任务' })
  store.claimTask({ taskId: t.taskId, sessionId: 'S100', expectedRevision: t.revision })

  // 租约现在应该在将来（claimTask 会写 lease_expires_at）
  const claimed = store.getTask(t.taskId)
  assert.ok(claimed.leaseExpiresAt !== null, '认领后必须有租约')

  // 把租约改成过去，模拟认领者消失
  store['db']
    .prepare('UPDATE project_tasks SET lease_expires_at = ? WHERE task_id = ?')
    .run('2020-01-01T00:00:00.000Z', t.taskId)

  const { reclaimed } = store.reclaimExpiredLeases({ projectId: 'P001' })
  assert.equal(reclaimed.length, 1)
  assert.equal(reclaimed[0].taskId, t.taskId)
  assert.equal(reclaimed[0].ownerSessionId, 'S100')
  assert.ok(reclaimed[0].nextStatus === 'ready' || reclaimed[0].nextStatus === 'draft')

  const after = store.getTask(t.taskId)
  assert.equal(after.ownerSessionId, null)
  assert.equal(after.leaseExpiresAt, null)

  // 事件必须留痕——「这里曾经卡过」要能被后来的人看见
  const ev = store.getEvents('P001').filter((e) => e.eventType === 'TASK_LEASE_RECLAIMED')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].data.ownerSessionId, 'S100')
})

test('未过期租约不被回收（不能抢正在干活的人的东西）', () => {
  const { store } = setup(null)
  const t = store.createTask({ taskId: nextTaskId(), projectId: 'P001', title: '正常进行中' })
  store.claimTask({ taskId: t.taskId, sessionId: 'S100', expectedRevision: t.revision })
  const { reclaimed } = store.reclaimExpiredLeases({ projectId: 'P001' })
  assert.equal(reclaimed.length, 0)
  assert.equal(store.getTask(t.taskId).ownerSessionId, 'S100')
})

test('回收后按依赖重新推导：依赖未满足回 draft，满足回 ready', () => {
  const { store } = setup(null)
  const dep = store.createTask({ taskId: nextTaskId('D'), projectId: 'P001', title: '前置' })
  const t = store.createTask({ taskId: nextTaskId(), projectId: 'P001', title: '后置', dependencies: [dep.taskId] })

  // 前置没完成时认领后置（draft 允许认领？——用 forward 依赖的现成路径：直接造租约）
  store['db']
    .prepare(
      `UPDATE project_tasks SET status = 'claimed', owner_session_id = 'S100', lease_expires_at = '2020-01-01T00:00:00.000Z'
       WHERE task_id = ?`,
    )
    .run(t.taskId)

  const { reclaimed } = store.reclaimExpiredLeases({ projectId: 'P001' })
  assert.equal(reclaimed.length, 1)
  // 前置未完成 ⇒ 回 draft（不是 ready：依赖不满足就不该可开始）
  assert.equal(reclaimed[0].nextStatus, 'draft')
})

test('对账：状态 completed 但验收不成立 ⇒ 报漂移（这是 F1 状态失真的检出）', () => {
  const ws = tmpWorkspace()
  try {
    const p = path.join(ws, 'product.csv')
    writeFileSync(p, 'a\n1\n')
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['file:product.csv'] })
    finish(store, t.taskId) // 此时验收通过，completed

    // 外部世界变了：产物被删（或路径腐化）
    rmSync(p)

    const report = store.reconcileTask({ taskId: t.taskId })
    assert.equal(report.status, 'completed')
    assert.ok(report.drift.length >= 1, `期望检出漂移，实际 ${JSON.stringify(report.drift)}`)
    assert.ok(report.drift.some((d) => /completed.*验收条件现在不成立/.test(d)))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('对账：证据指向的路径不存在 ⇒ 报漂移（证据是自述不是事实）', () => {
  const ws = tmpWorkspace()
  try {
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: [] })
    finish(store, t.taskId, ['reports/never-existed.csv'])

    const report = store.reconcileTask({ taskId: t.taskId })
    assert.ok(report.drift.some((d) => /证据指向的路径不存在/.test(d)))
    const probe = report.evidenceProbes.find((x) => x.entry === 'reports/never-existed.csv')
    assert.equal(probe.exists, false)
    assert.ok(probe.resolvedPath !== null)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('对账：非路径型证据记为「未探测」，不是「不存在」（不知道 ≠ 没有）', () => {
  const ws = tmpWorkspace()
  try {
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: [] })
    finish(store, t.taskId, ['测试 34/34 全绿'])

    const report = store.reconcileTask({ taskId: t.taskId })
    const probe = report.evidenceProbes.find((x) => x.entry === '测试 34/34 全绿')
    assert.equal(probe.exists, null, '非路径条目必须 exists=null，不能报 false')
    assert.equal(probe.resolvedPath, null)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('对账：有 failed 的外部操作但任务在 review/completed ⇒ 报漂移', () => {
  const { store } = setup(null)
  const t = taskAtReview(store, { acceptance: [] })
  store.recordOperation({
    projectId: 'P001',
    taskId: t.taskId,
    kind: 'fetch',
    target: 'kline-api',
    receipt: { status: 403 },
    status: 'failed',
    actorSessionId: 'S100',
  })
  const report = store.reconcileTask({ taskId: t.taskId })
  assert.ok(report.drift.some((d) => /外部操作失败/.test(d)))
})

test('对账：unknown 状态的操作必须提醒核实，不许当成功', () => {
  const { store } = setup(null)
  const t = taskAtReview(store, { acceptance: [] })
  store.recordOperation({
    projectId: 'P001',
    taskId: t.taskId,
    kind: 'call',
    target: 'slow-api',
    status: 'unknown',
  })
  const report = store.reconcileTask({ taskId: t.taskId })
  assert.ok(report.drift.some((d) => /状态未知/.test(d)))
})

test('对账一致时 drift 为空（不许无中生有地报错）', () => {
  const ws = tmpWorkspace()
  try {
    writeFileSync(path.join(ws, 'ok.csv'), 'a\n1\n')
    const { store } = setup(ws)
    const t = taskAtReview(store, { acceptance: ['file:ok.csv'] })
    finish(store, t.taskId, ['ok.csv'])
    const report = store.reconcileTask({ taskId: t.taskId })
    assert.deepEqual(report.drift, [])
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
