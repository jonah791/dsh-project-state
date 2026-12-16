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
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import path from 'node:path'
import { MODEL_SETTABLE_STATUSES, type TaskStatus } from './db.ts'

// ─────────────────────── 验收条件判定（v4 · 创新点三） ───────────────────────

/**
 * 一条验收条件的判定结果。
 *
 * `unsupported` 是**必须存在的第三态**：验收条件可以是自然语言（「跑通全池回测」），
 * 机器判不了。把它硬归成 ok 是撒谎（等于放行），归成 missing 是永远卡死（等于自锁）。
 * 诚实做法是如实报「这条我没能力判」——由调用方决定要不要接受一个**部分验证**的完成。
 */
export interface AcceptanceResult {
  condition: string
  state: 'ok' | 'missing' | 'unsupported'
  detail: string
}

/** 把验收条件里的路径解析成绝对路径。相对路径以 project.workspace 为根。 */
function resolveAcceptancePath(p: string, workspace: string | null): string {
  const raw = p.trim()
  if (path.isAbsolute(raw)) return raw
  if (workspace === null || workspace === '') {
    throw new Error(`相对路径 ${raw} 无法解析：该项目未登记 workspace`)
  }
  return path.resolve(workspace, raw)
}

/**
 * 数一个文件有多少行，最多数到 `limit` 行就返回（**不整读**：期货 CSV 动辄百万行，
 * 为一个验收条件把 500 MB 读进内存是不可接受的）。
 *
 * 判据：以 `\n` 分隔。**末行是否算一行，取决于最后一个字节是不是换行符**——
 * `"a\nb\n"` 是 2 行（2 个换行、末字节是 `\n`），`"a\nb"` 也是 2 行（末字节非 `\n` 要补算）。
 * 这条最初写错成「读完后一律 +1」，导致 3 行文件数成 4 行、`min_lines:10` 的报错文案
 * 变成「仅 4 行」——**验收器的读数本身不许出错，否则它比不验更糟**（会给出错误的通过/拒绝理由）。
 */
function countLinesUpTo(abs: string, limit: number): number {
  const fd = openSync(abs, 'r')
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let lines = 0
    let offset = 0
    let lastByte = -1
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, offset)
      if (n <= 0) break
      for (let i = 0; i < n; i += 1) if (buf[i] === 0x0a) lines += 1
      lastByte = buf[n - 1] ?? -1
      offset += n
      if (lines >= limit) return lines
    }
    if (offset === 0) return 0
    // 末字节不是换行 ⇒ 还有一行没被换行符终止
    return lastByte === 0x0a ? lines : lines + 1
  } finally {
    closeSync(fd)
  }
}

/**
 * 读文件**头尾两端**的「第一个 / 最后一个含日期（YYYY-MM-DD）的行」，返回各自的日期串。
 *
 * ## 为什么只读两端（2026-11-16）
 *
 * `min_lines:<path>:1000` 是弱判据：一份 1,000 行的文件可能是**残缺样本**——
 * 比如目标要 8 万行、时间跨度 6 年，而实际只有最近 3 天的 1,000 行，`min_lines` 照样报
 * 已验（exp-03 实测：5 行 vs 1000 行要求差 250 倍，但「碰巧过 1000 行」是结构性问题）。
 * 时间跨度判据能抓住这一类，而它**只需要读两端各 64KB**——验收必须廉价，不许为了判据
 * 把 8 万行数据全解析一遍（那会让 `completeTask` 的 SQL 事务被 IO 拖长）。
 *
 * ## 它治不了什么（诚实标注）
 *
 * 只读两端 ⇒ **中间有大洞查不出来**（首末日期都对，中间缺半年）。那需要全量扫描，
 * 代价完全不同，由独立的 `max_gap_days` 判据承担（2026-11-16 已实现。注意单位是「天」不是「分钟」，
 * 理由见 `scanMaxGapDays` 头注：分钟级数据跨休市天然是大缺口，按分钟写会与「缺口」混在一起）。
 * ⇒ 本判据的定位是「防残缺样本」，不是「防所有数据质量问题」。
 */
function readHeadTailDates(abs: string, windowBytes = 65536): { first: string | null; last: string | null } {
  const st = statSync(abs, { throwIfNoEntry: false })
  if (st === undefined || !st.isFile() || st.size === 0) return { first: null, last: null }
  const RE = /(\d{4}-\d{2}-\d{2})/
  const fd = openSync(abs, 'r')
  try {
    if (st.size <= windowBytes) {
      // 小文件：一次读完，头尾都用这一份
      const buf = Buffer.alloc(st.size)
      readSync(fd, buf, 0, st.size, 0)
      const lines = buf.toString('utf8').split('\n')
      let first: string | null = null
      let last: string | null = null
      for (const ln of lines) {
        const m = RE.exec(ln)
        if (m) { if (first === null) first = m[1]!; last = m[1]! }
      }
      return { first, last }
    }
    // 文件头：取前 windowBytes，最后一段可能被截断（没读到换行）⇒ 丢掉
    const headLen = windowBytes
    const headBuf = Buffer.alloc(headLen)
    readSync(fd, headBuf, 0, headLen, 0)
    const headLines = headBuf.toString('utf8').split('\n')
    headLines.pop()
    let first: string | null = null
    for (const ln of headLines) {
      const m = RE.exec(ln)
      if (m) { first = m[1]!; break }
    }
    // 文件尾：取末 windowBytes，第一段可能从行中截断 ⇒ 丢掉
    const tailLen = windowBytes
    const tailBuf = Buffer.alloc(tailLen)
    readSync(fd, tailBuf, 0, tailLen, st.size - tailLen)
    const tailLines = tailBuf.toString('utf8').split('\n')
    tailLines.shift()
    let last: string | null = null
    for (const ln of tailLines) {
      const m = RE.exec(ln)
      if (m) last = m[1]!
    }
    return { first, last }
  } finally {
    closeSync(fd)
  }
}

/**
 * 全量扫一遍时间戳列，返回相邻两行的最大间隔（单位：**天**）。
 *
 * ## 为什么这条必须全扫，而 `time_span` 只读两端
 *
 * `time_span` 只证明「首末覆盖到位」——中间缺半年它看不见（首末都对）。这一条补那个洞。
 * 代价是**一次全文件解析**，所以先量代价再写：2026-11-16 实测（8.3 万行 / 8.4 MB 的
 * MA605.csv）最直白写法（整读 + 逐行 split + Date.parse）68.7 ms，按逗号位索引提取 35.3 ms
 * —— 远低于预注册的 200 ms 上限，所以同步实现可接受（`evaluateAcceptance` 是同步函数，
 * 跑在 `completeTask` 的 SQL 事务里，异步会把它拆成两段）。
 *
 * ## 单位为什么是「天」而不是「分钟」
 *
 * 最初的设计是 `max_gap_min`（相邻时间戳 ≤ n 分钟）。**实测直接否掉它**：分钟级 K 线只含
 * 交易时段，跨周末与长假天然就是大缺口——MA605 最大相邻间隔 15,481 分钟（10.75 天）、
 * MA103 11,161 分钟（7.75 天），那是春节与国庆，不是数据问题。要让分钟判据不误报，n 得设到
 * 17,000 以上，于是「11 天的假 vs 12 天的洞」它分不开。⇒ 改用「天」，阈值取 15
 * （中国最长连续休市 ≈ 9 天春节 + 周末），既能抓「缺半年」，又不会被正常休市顶红。
 *
 * ## 边界（诚实标注）
 *
 * - 只抓**相邻两行之间**的空洞。它**不能替代**另外两条：`min_lines` 管量、
 *   `time_span` 管首末、本条管中间——三者互补，任一单独用都会留假绿。
 * - 不认时区：按本机时区解析。全文件口径一致时只影响绝对值、不影响间隔。
 * - 非单调（时间倒退）⇒ 返回失败而不是硬算：乱序下「相邻差」没有意义。
 * - 列名按**表头精确匹配**（不猜别名）。表头缺失或列名写错 ⇒ 报 unsupported，让人改条件，
 *   而不是悄悄跳过（把判据跳过 = 假绿）。
 */
type GapScan =
  | { ok: true; maxDays: number; from: string | null; to: string | null; rows: number }
  | { ok: false; why: string; syntax: boolean }

function scanMaxGapDays(abs: string, col: string): GapScan {
  const text = readFileText(abs)
  const nl = text.indexOf('\n')
  if (nl < 0) return { ok: false, why: '文件只有一行（没有数据行）', syntax: true }
  const head = text.slice(0, nl).replace(/^\uFEFF/, '').split(',').map((s) => s.trim())
  const idx = head.indexOf(col)
  if (idx < 0) {
    const shown = head.slice(0, 8).join(',') + (head.length > 8 ? ' …' : '')
    return { ok: false, why: `表头没有列 ${col}（表头：${shown}）`, syntax: true }
  }
  let prevT = Number.NaN
  let prevCell = ''
  let maxDays = 0
  let from: string | null = null
  let to: string | null = null
  let rows = 0
  let pos = nl + 1
  while (pos < text.length) {
    let end = text.indexOf('\n', pos)
    if (end < 0) end = text.length
    // 只取到第 idx 个逗号为止：够用，且不必为每行建一个数组（实测快一倍）
    let s = pos
    let broken = false
    for (let c = 0; c < idx; c += 1) {
      const comma = text.indexOf(',', s)
      if (comma < 0 || comma > end) { broken = true; break }
      s = comma + 1
    }
    let e = broken ? -1 : text.indexOf(',', s)
    if (e < 0 || e > end) e = end
    const cell = broken ? '' : text.slice(s, e).trim()
    pos = end + 1
    if (cell === '') continue
    const t = Date.parse(cell.replace(' ', 'T'))
    if (Number.isNaN(t)) continue
    rows += 1
    if (!Number.isNaN(prevT)) {
      if (t < prevT) {
        return { ok: false, why: `时间戳非单调：${prevCell} → ${cell}（本判据要求按时间升序）`, syntax: false }
      }
      const d = (t - prevT) / 86_400_000
      if (d > maxDays) { maxDays = d; from = prevCell; to = cell }
    }
    prevT = t
    prevCell = cell
  }
  if (rows < 2) return { ok: false, why: `可用时间戳只有 ${rows} 行（至少 2 行才能算相邻间隔）`, syntax: true }
  return { ok: true, maxDays, from, to, rows }
}

/**
 * 判定一组验收条件（v4 · 创新点三的核心）。
 *
 * ## 支持的机器可判语法
 *
 * | 语法 | 含义 |
 * |---|---|
 * | `file:<path>` | 文件存在且非空 |
 * | `min_lines:<path>:<n>` | 文件至少有 n 行 |
 * | `time_span:<path>:<start>:<end>` | 文件**头尾**的日期覆盖 [start, end]（YYYY-MM-DD，只读两端 64KB） |
 * | `max_gap_days:<path>:<col>:<n>` | **中间**没有大洞：时间戳列相邻两行的最大间隔 ≤ n 天（全扫） |
 * | `json_key:<path>:<key>` | 文件是 JSON 对象且含该顶层键 |
 *
 * 其余一律 `unsupported`（声明性条件）。
 *
 * `min_lines` / `time_span` / `max_gap_days` 是**互补的三条**，不是三条可选的越强越好：
 * 量、首末、中间各管一件事，任一单独用都会留假绿（§8 L7 说的「机制只执行被声明的条件」）。
 *
 * ## 为什么不是「更多语法」
 *
 * 曾考虑支持 `exit0:<command>`（重跑命令看退出码）。**否决**：`completeTask` 跑在 SQL
 * 事务里，在那里执行任意命令有两个问题——① 命令可能失败重试、把事务拖长甚至阻塞；
 * ② 它把「验收」变成了任意代码执行入口，而验收条件的来源是模型写的字符串。
 * 外部命令验证该由调用方在**事务之外**跑完，再把结果作为证据提交。
 */
export function evaluateAcceptance(conditions: string[], workspace: string | null): AcceptanceResult[] {
  return conditions.map((raw) => {
    const cond = raw.trim()
    try {
      if (cond === '') return { condition: raw, state: 'unsupported', detail: '空条件，跳过' }

      if (cond.startsWith('file:')) {
        const abs = resolveAcceptancePath(cond.slice('file:'.length), workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        if (st === undefined) return { condition: cond, state: 'missing', detail: `文件不存在：${abs}` }
        if (!st.isFile()) return { condition: cond, state: 'missing', detail: `不是常规文件：${abs}` }
        if (st.size === 0) return { condition: cond, state: 'missing', detail: `文件为 0 字节：${abs}` }
        return { condition: cond, state: 'ok', detail: `${abs}（${st.size} 字节）` }
      }

      if (cond.startsWith('min_lines:')) {
        // 从右往左切：路径里含 Windows 盘符冒号（C:\...），只能靠最后一个冒号定位 n
        const rest = cond.slice('min_lines:'.length)
        const cut = rest.lastIndexOf(':')
        if (cut <= 0) return { condition: cond, state: 'unsupported', detail: '语法应为 min_lines:<path>:<n>' }
        const n = Number(rest.slice(cut + 1))
        if (!Number.isInteger(n) || n <= 0) {
          return { condition: cond, state: 'unsupported', detail: `行数下限不是正整数：${rest.slice(cut + 1)}` }
        }
        const abs = resolveAcceptancePath(rest.slice(0, cut), workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        if (st === undefined) return { condition: cond, state: 'missing', detail: `文件不存在：${abs}` }
        if (!st.isFile()) return { condition: cond, state: 'missing', detail: `不是常规文件：${abs}` }
        const lines = countLinesUpTo(abs, n)
        if (lines < n) return { condition: cond, state: 'missing', detail: `仅 ${lines} 行（要求 ${n}）：${abs}` }
        return { condition: cond, state: 'ok', detail: `${abs} 至少 ${lines} 行` }
      }

      if (cond.startsWith('json_key:')) {
        const rest = cond.slice('json_key:'.length)
        const cut = rest.lastIndexOf(':')
        if (cut <= 0) return { condition: cond, state: 'unsupported', detail: '语法应为 json_key:<path>:<key>' }
        const key = rest.slice(cut + 1)
        const abs = resolveAcceptancePath(rest.slice(0, cut), workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        if (st === undefined) return { condition: cond, state: 'missing', detail: `文件不存在：${abs}` }
        if (!st.isFile()) return { condition: cond, state: 'missing', detail: `不是常规文件：${abs}` }
        // 只解析小文件：验收用的 JSON（manifest / 状态快照）本身应该很小
        if (st.size > 8 * 1024 * 1024) {
          return { condition: cond, state: 'unsupported', detail: `文件 ${st.size} 字节过大，不做 JSON 解析` }
        }
        const obj = JSON.parse(readFileText(abs)) as unknown
        if (obj === null || typeof obj !== 'object' || !(key in (obj as Record<string, unknown>))) {
          return { condition: cond, state: 'missing', detail: `JSON 缺少顶层键 ${key}：${abs}` }
        }
        return { condition: cond, state: 'ok', detail: `${abs} 含键 ${key}` }
      }

      if (cond.startsWith('time_span:')) {
        // 从右往左切两次：先切出 end，再切出 start，剩下的是 path。
        // 必须从右切——Windows 盘符含冒号（C:\...），从左切会把路径切碎。
        const rest = cond.slice('time_span:'.length)
        const cutEnd = rest.lastIndexOf(':')
        const cutStart = cutEnd > 0 ? rest.lastIndexOf(':', cutEnd - 1) : -1
        if (cutStart <= 0 || cutEnd <= cutStart) {
          return {
            condition: cond,
            state: 'unsupported',
            detail: '语法应为 time_span:<path>:<start>:<end>（日期 YYYY-MM-DD）',
          }
        }
        const pathArg = rest.slice(0, cutStart)
        const startArg = rest.slice(cutStart + 1, cutEnd)
        const endArg = rest.slice(cutEnd + 1)
        const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
        if (!DATE_RE.test(startArg) || !DATE_RE.test(endArg)) {
          return {
            condition: cond,
            state: 'unsupported',
            detail: `起止日期须为 YYYY-MM-DD：start=${startArg} end=${endArg}`,
          }
        }
        if (startArg > endArg) {
          return { condition: cond, state: 'unsupported', detail: `起点 ${startArg} 晚于终点 ${endArg}` }
        }
        const abs = resolveAcceptancePath(pathArg, workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        if (st === undefined) return { condition: cond, state: 'missing', detail: `文件不存在：${abs}` }
        if (!st.isFile()) return { condition: cond, state: 'missing', detail: `不是常规文件：${abs}` }
        const { first, last } = readHeadTailDates(abs)
        // 读不到日期 ⇒ 判不了 ⇒ **不通过**（fail-closed：判不了不等于通过）
        if (first === null || last === null) {
          return {
            condition: cond,
            state: 'missing',
            detail: `头尾 64KB 内找不到 YYYY-MM-DD 日期：${abs}（首=${first ?? '—'} 末=${last ?? '—'}）`,
          }
        }
        // YYYY-MM-DD 字典序 = 时间序，可直接字符串比较
        if (first > startArg) {
          return {
            condition: cond,
            state: 'missing',
            detail: `首行日期 ${first} 晚于要求起点 ${startArg}：${abs}`,
          }
        }
        if (last < endArg) {
          return {
            condition: cond,
            state: 'missing',
            detail: `末行日期 ${last} 早于要求终点 ${endArg}：${abs}`,
          }
        }
        return {
          condition: cond,
          state: 'ok',
          detail: `${abs} 覆盖 ${first} → ${last}（要求 ${startArg} → ${endArg}）`,
        }
      }

      if (cond.startsWith('max_gap_days:')) {
        // 从右往左切两次：先切出 n，再切出列名，剩下的是 path。
        // 顺序不能反——Windows 盘符与列名都可能含冒号，只有 n 的位置是确定的（在最右）。
        const rest = cond.slice('max_gap_days:'.length)
        const cutN = rest.lastIndexOf(':')
        const cutCol = cutN > 0 ? rest.lastIndexOf(':', cutN - 1) : -1
        if (cutCol <= 0 || cutN <= cutCol) {
          return {
            condition: cond,
            state: 'unsupported',
            detail: '语法应为 max_gap_days:<path>:<col>:<n>（n 为正整数天）',
          }
        }
        const pathArg = rest.slice(0, cutCol)
        const colArg = rest.slice(cutCol + 1, cutN).trim()
        const nArg = rest.slice(cutN + 1).trim()
        if (colArg === '') {
          return { condition: cond, state: 'unsupported', detail: '时间戳列名不能为空' }
        }
        const n = Number(nArg)
        if (!Number.isInteger(n) || n <= 0) {
          return { condition: cond, state: 'unsupported', detail: `间隔上限须为正整数天：${nArg}` }
        }
        const abs = resolveAcceptancePath(pathArg, workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        if (st === undefined) return { condition: cond, state: 'missing', detail: `文件不存在：${abs}` }
        if (!st.isFile()) return { condition: cond, state: 'missing', detail: `不是常规文件：${abs}` }
        const scan = scanMaxGapDays(abs, colArg)
        if (!scan.ok) {
          // 语法/列名/行数不足 ⇒ unsupported（条件写错，要人去改）；
          // 其余（读失败、非单调）⇒ missing（判不了就不通过，fail-closed）
          return {
            condition: cond,
            state: scan.syntax ? 'unsupported' : 'missing',
            detail: `${scan.why}：${abs}`,
          }
        }
        if (scan.maxDays > n) {
          return {
            condition: cond,
            state: 'missing',
            detail: `相邻最大间隔 ${scan.maxDays.toFixed(2)} 天 > ${n} 天（${scan.from} → ${scan.to}）：${abs}`,
          }
        }
        return {
          condition: cond,
          state: 'ok',
          detail: `${abs} 相邻最大间隔 ${scan.maxDays.toFixed(2)} 天 ≤ ${n} 天（${scan.rows} 行）`,
        }
      }

      return { condition: cond, state: 'unsupported', detail: '声明性条件（无机器可判语法）' }
    } catch (err) {
      // 判定本身出错（路径非法 / JSON 坏 / 权限）——**fail-closed**：算不通过，并说明原因。
      // 不许当成 ok 放行，也不许静默跳过（跳过会让「完成」在没有验收的情况下通过）。
      return { condition: cond, state: 'missing', detail: `判定失败：${(err as Error).message}` }
    }
  })
}

/**
 * 按「能不能被机器判定」给验收条件分档——**在写下的那一刻**回答这个问题。
 *
 * ## 为什么需要它（2026-11-16 实测出来的洞）
 *
 * `unsupported` 是**静默降级**：一条写错语法的判据不会报错，只会在 `reconcileTask` 里
 * 变成一个问号、在 `completeTask` 里把验证强度降成「部分」。而这两处都发生在
 * **活已经干完之后**——那时改判据已经晚了，模型也更容易把「部分」读成「差不多通过」。
 *
 * 更隐蔽的一种：判据的**实现在代码里、也在构建产物里，但跑着的进程还是旧的**。
 * 同一个 `unsupported` 会原样出现，看不出是「语法写错」还是「构建没重载」。
 * 2026-11-16 亲眼见到：`time_span:` 单测全绿、`lib/` 比 `src/` 新，运行时却判
 * 「声明性条件（无机器可判语法）」——**判据的成本必须在声明时刻暴露，不在交付时刻**。
 *
 * 只按 `unsupported` 分档：`ok` / `missing` 取决于文件此刻在不在，和语法无关。
 * 传 `workspace = null` 即可——相对路径解析失败会走 catch 变成 `missing`（语法本身是合法的），
 * 正好不会污染这里的判据。
 */
export function classifyAcceptance(
  conditions: string[],
  workspace: string | null = null,
): { judgeable: string[]; unjudgeable: AcceptanceResult[] } {
  const judgeable: string[] = []
  const unjudgeable: AcceptanceResult[] = []
  for (const r of evaluateAcceptance(conditions, workspace)) {
    if (r.state === 'unsupported') unjudgeable.push(r)
    else judgeable.push(r.condition)
  }
  return { judgeable, unjudgeable }
}

/** 小文件整读（仅用于验收用的 JSON）。 */
function readFileText(abs: string): string {
  return readFileSync(abs, 'utf8')
}

/** 外部操作日志的一条记录（v4 · 创新点一的 X 分量）。 */
export interface Operation {
  opId: string
  projectId: string
  taskId: string | null
  /** fetch / run / write / delete / call —— 自由词表，不加枚举（外部系统种类无法穷举） */
  kind: string
  /** 外部对象标识：URL / 绝对路径 / 服务名 / 集群节点 */
  target: string
  /** 回执：外部系统返回的可核验结果（状态码 / 行数 / 字节数 / 返回体摘要）。空对象 = 无回执。 */
  receipt: Record<string, unknown>
  /** ok / failed / unknown —— `unknown` 是超时等「不知道成没成」的情形，不许硬归类 */
  status: string
  actorSessionId: string | null
  createdAt: string
}

/**
 * 完成判定强度。**三档不是修饰，是三种不同的证据处境**：
 *
 * | 档 | 含义 | 调用方该做什么 |
 * |---|---|---|
 * | `verified` | 全部验收条件机器判定通过 | 可以据此向下游承诺 |
 * | `partial` | 部分条件通过，另有声明性条件机器判不了 | **不许声称已验证**；需人工或外部核实 |
 * | `evidence-only` | 任务没写验收条件，只确认了「证据非空」 | 等同于「未验收」——这是 v1–v3 的行为 |
 *
 * 引入它的理由：把「验过」和「没验过」压成同一个 `completed` 状态，正是 F3 的成因。
 * 状态必须单调，所以强度只能作为**伴随信息**返回，而不是第四种状态。
 */
export type VerificationStrength = 'verified' | 'partial' | 'evidence-only'

/** `completeTask` 的返回值：任务本体 + 这次完成的验证强度与未决条件。 */
export interface CompletionOutcome {
  task: Task
  verification: VerificationStrength
  /** 机器可判但未通过的条件（verification === 'verified' 时必为空；非空时调用方收到了异常，正常不会走到这里） */
  failed: AcceptanceResult[]
  /** 无法机器判定的声明性条件 */
  declarative: AcceptanceResult[]
}

/** 一条被回收的过期租约。 */
export interface ReclaimedLease {
  taskId: string
  title: string
  previousStatus: TaskStatus
  /** 按依赖重新推导出的状态（不回到认领前的状态——能算的不该存） */
  nextStatus: TaskStatus
  /** 消失的那个认领者（回收后该值已清空，这里保留是为了追责与复盘） */
  ownerSessionId: string | null
  leaseExpiredAt: string | null
  /** 过期了多久才被发现（毫秒）。**这是「静默死锁持续了多长时间」的读数。** */
  overdueMs: number | null
}

/** 证据探针：证据条目在外部事实上是否还成立。 */
export interface EvidenceProbe {
  entry: string
  /** 解析出的绝对路径（非路径条目为 null） */
  resolvedPath: string | null
  /** 存在与否；`null` = 未探测（不是「不存在」——两者必须可区分） */
  exists: boolean | null
  note: string
}

/** 对账报告。**只报告，不改状态**——改状态需要判断，判断归主体。 */
export interface ReconcileReport {
  taskId: string
  status: TaskStatus
  acceptance: AcceptanceResult[]
  evidenceProbes: EvidenceProbe[]
  operations: Operation[]
  /** 不一致项。空数组 = 状态与外部事实一致。 */
  drift: string[]
}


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

/**
 * 认领租约时长（毫秒）。默认 30 分钟。
 *
 * **为什么需要租约而不是「认领即永久」**：认领者会消失——会话被杀、进程崩溃、agent 被停。
 * 没有租约，任务就永久停在 `claimed`，别人认领只会得到「已被 X 认领（租约到 无期）」，
 * 而 X 早就不在了。这是**静默死锁**：没有任何东西在跑，也没有任何东西报错。
 *
 * **到期不等于自动重派**：`reclaimExpiredLeases` 只把任务解回 `ready`/`draft` 并留事件，
 * 不替任何人做「派给谁」这个判断。
 *
 * 长任务靠 `updateTask` 报进度续租（见 `updateTask` 里的 `touchLease`）。
 */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000

/**
 * `project_report_progress` 允许的 from → to 转移。
 * - `claimTask` 是 ready → claimed 的唯一入口；`updateTask` 只在已 claimed 时允许同名续报。
 * - completed / cancelled / failed 是终态汇点；重开必须走未来显式的恢复命令，不能借 report_progress 复活。
 * - ready / draft 无人持有，可报阻塞或取消；不能直接跳到进行中、claimed 或 review。
 * - blocked 的无主旧行可经 claimTask 接管（清阻塞三件套）；有主时恢复由 owner 报进度。
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  draft: ['blocked', 'cancelled'],
  ready: ['blocked', 'cancelled'],
  claimed: ['claimed', 'in_progress', 'review', 'blocked', 'failed', 'cancelled'],
  in_progress: ['in_progress', 'review', 'blocked', 'failed', 'cancelled'],
  blocked: ['blocked', 'claimed', 'in_progress', 'review', 'failed', 'cancelled'],
  review: ['in_progress', 'review', 'blocked', 'failed', 'cancelled'],
  failed: [],
  completed: [],
  cancelled: [],
}

/** 仍处 ownership 期间、允许调用者主动交还的状态。 */
const RELEASABLE_STATUSES: readonly TaskStatus[] = ['claimed', 'in_progress', 'blocked', 'review']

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

function assertTaskId(value: unknown, where: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') {
    // 2026-11-16 第二次实测（同一个病的另一处）：`project_create_task` 漏传 taskId 时同样报
    // 「Provided value cannot be bound to SQLite parameter 1」。上一轮只给 projectId 加了闸，
    // 就是「修一个入口、漏一族入口」——所以这次把它放在**所有任务操作的共同入口**
    // （`getTaskInner`）与 `createTask` 的两处 SQL 之前，而不是每个工具各加一遍。
    throw new StateError(
      `${where} 缺 taskId（收到 ${JSON.stringify(value)}）。`
        + '任务 id 是显式参数、不自动生成（要可预期）；'
        + '留空会让 undefined 流进 SQLite 的 WHERE 子句，报出指向不了真因的「parameter 1 不能绑定」。',
    )
  }
}

function assertProjectId(value: unknown, where: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') {
    // 2026-11-16 实测：`project_get_status` 漏传 projectId 时报的是
    // 「Provided value cannot be bound to SQLite parameter 1」——**缺参数错被报成
    // 数据库绑定错**，于是人会去查库、查 schema，而真因是调用少了一个字段。
    // 与 `assertSessionId` 同一个病，只是位置不同：判据要在**进入 SQL 之前**拦。
    throw new StateError(
      `${where} 缺 projectId（收到 ${JSON.stringify(value)}）。`
        + '传项目 id（如 alice / probe-v42）；'
        + '留空会让 undefined 一路流进 SQLite 的 WHERE 子句，报出「parameter 1 不能绑定」这种指向不了真因的话。',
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

/**
 * 解析回执对象。**坏 JSON 不抛错、不静默吞成 `{}`**：返回一个带 `_raw` 的对象，
 * 让「回执坏了」这件事本身可见——静默变成空对象会与「本来就没回执」混淆，
 * 而那正是本系统要治的病（可查询的缺席 vs 不知道）。
 */
function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { _raw: raw, _note: '回执不是对象' }
  } catch {
    return { _raw: raw, _note: '回执 JSON 解析失败' }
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
      // SESSION_ATTACHED 也是该项目的事件：刷新快照水位，别让 snapshot_sequence 永久落后。
      // 更新已有 session 不追加事件，也顺手重算派生投影（幂等、不改变业务行）。
      this.refreshSnapshotInner(input.projectId)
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
    assertTaskId(input.taskId, '建任务')
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new StateError(`建任务 缺 title（收到 ${JSON.stringify(input.title)}）——标题是给人看的唯一抓手，不许空。`)
    }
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
    assertProjectId(projectId, '列任务')
    const rows = this.db.prepare('SELECT * FROM project_tasks WHERE project_id = ? ORDER BY created_at').all(projectId) as any[]
    return rows.map((r) => this.toTask(r))
  }

  /**
   * 注入层对账：会话行上的任务指针指向**别的项目**的任务时，落事件 + 自愈清指针。
   *
   * 为什么需要它（2026-11-16 事故）：`project_sessions.assigned_task_id` 是一列
   * **裸任务 id、没有项目归属**，写入侧曾经无条件覆盖它，于是 `probe-v42` 的任务
   * 被挂到 `alice` 的每步注入里。那次是靠我偶然 `project_list_tasks` 查了一眼才发现的
   * ——**机制侧没有任何东西会比对这个归属**。这条方法就是那个缺失的比对点。
   *
   * 自愈（清指针）与落事件放在同一个事务里：只清不记 = 静默修正，等于把「曾经串过台」
   * 这件事抹掉；只记不清 = 每一步都会重复报同一件事，变成噪音。
   */
  recordContextMismatch(input: { projectId: string; sessionId: string; taskId: string }): void {
    assertProjectId(input.projectId, '记录注入归属不一致')
    assertSessionId(input.sessionId, '记录注入归属不一致')
    const ts = nowIso()
    tx(this.db, () => {
      this.appendEventInner(input.projectId, 'PROJECT_CONTEXT_MISMATCH', input.taskId, input.sessionId, {
        reason: '会话行上的 assigned_task_id 指向别的项目的任务',
        taskId: input.taskId,
      })
      this.db
        .prepare(
          `UPDATE project_sessions SET assigned_task_id = NULL
           WHERE session_id = ? AND assigned_task_id = ?`,
        )
        .run(input.sessionId, input.taskId)
      this.db.prepare('UPDATE project_sessions SET last_seen_at = ? WHERE session_id = ?').run(ts, input.sessionId)
      this.refreshSnapshotInner(input.projectId)
    })
  }

  private getTaskInner(taskId: string): Task | null {
    // 所有任务操作的共同入口：缺 taskId 在这里拦一次，就覆盖 claim / report / complete /
    // block / release / reconcile / getTask 全部（不必每个工具各写一遍，写一遍就漏一处）。
    assertTaskId(taskId, '读任务')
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
    if (task.ownerSessionId !== null && task.ownerSessionId !== input.sessionId) {
      const expired = task.leaseExpiresAt !== null && Date.parse(task.leaseExpiresAt) <= Date.now()
      throw new StateError(`任务 ${input.taskId} 已被 ${task.ownerSessionId} 认领（租约到 ${task.leaseExpiresAt ?? '无期'}${expired ? '，已过期；先 project_reclaim_leases 回收' : ''}）`)
    }
    const nowMs = Date.now()
    const ts = new Date(nowMs).toISOString()
    const active = task.status === 'claimed' || task.status === 'in_progress'
    const renewal = active && task.ownerSessionId === input.sessionId
    if (renewal) {
      // 同 owner 只允许“续租”，不是重新认领；过期后回收权只归 reclaimExpiredLeases。
      if (task.leaseExpiresAt !== null && Date.parse(task.leaseExpiresAt) <= nowMs) {
        throw new StateError(`任务 ${input.taskId} 的租约已于 ${task.leaseExpiresAt} 过期——先 project_reclaim_leases 回收再认领`)
      }
      if (task.revision !== input.expectedRevision) {
        throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      }
    } else if ((task.status === 'ready' || task.status === 'draft' || task.status === 'blocked') && task.ownerSessionId === null) {
      if (!task.depsSatisfied) throw new StateError(`任务 ${input.taskId} 的前置依赖未完成，不能认领`)
    } else if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') {
      throw new StateError(`任务 ${input.taskId} 已终结（${task.status}），不能复活为 claimed`)
    } else {
      throw new StateError(`任务 ${input.taskId} 当前 ${task.status}${task.ownerSessionId === null ? '' : '（owner=' + task.ownerSessionId + '）'}，不能认领；由 owner 先释放或继续报进度`)
    }
    // 认领即签租约。**2026-11-16 之前这里没有这一行**，于是 `lease_expires_at` 是一列
    // 从来没有值的死列——报错文案「已被 X 认领（租约到 无期）」永远显示「无期」，
    // 而「认领者消失后任务永久卡死」也无从回收。同一件事的两半，缺一不可。
    const expiresAt = new Date(nowMs + DEFAULT_LEASE_MS).toISOString()
    return tx(this.db, () => {
      const res = renewal
        ? this.db
            .prepare(
              `UPDATE project_tasks SET lease_expires_at = ?, revision = revision + 1, updated_at = ?
               WHERE task_id = ? AND revision = ? AND owner_session_id = ?
                 AND status IN ('claimed', 'in_progress')
                 AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
            )
            .run(expiresAt, ts, input.taskId, input.expectedRevision, input.sessionId, ts)
        : this.db
            .prepare(
              `UPDATE project_tasks
               SET status = 'claimed', owner_session_id = ?, lease_expires_at = ?,
                   blocked_reason = NULL, next_action = NULL, review_at = NULL,
                   revision = revision + 1, updated_at = ?
               WHERE task_id = ? AND revision = ? AND owner_session_id IS NULL
                 AND status IN ('ready', 'draft', 'blocked')`,
            )
            .run(input.sessionId, expiresAt, ts, input.taskId, input.expectedRevision)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      this.appendEventInner(task.projectId, 'TASK_CLAIMED', input.taskId, input.sessionId, {
        leaseExpiresAt: expiresAt,
        ...(renewal ? { renewal: true, status: task.status } : {}),
      })
      // ⚠ 只在**同一项目**时写这一列：它是裸任务 id，没有项目归属。跨项目写入会把
      //   别的项目的任务挂到本项目的每步注入里（2026-11-16 实测：alice 的注入里出现
      //   probe-v42 的 p2）。任务归属的权威是 `project_tasks.owner_session_id`，
      //   这一列只是「本会话现在在干哪件」的便捷指针。
      this.db
        .prepare(
          `UPDATE project_sessions SET assigned_task_id = ?
           WHERE session_id = ? AND project_id = ?`,
        )
        .run(input.taskId, input.sessionId, task.projectId)
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  /**
   * 只追加证据、不改状态。任务行、revision 与 EVIDENCE_ATTACHED 事件同一事务提交，
   * 让列表/完成/对账读到的证据与事件日志一致。无 owner 的未认领任务允许挂证据；
   * 已有 owner 时只允许 owner 追加。expectedRevision 可选（兼容旧调用），给出即做 CAS。
   */
  attachEvidence(input: {
    taskId: string
    sessionId: string
    evidence: string[]
    expectedRevision?: number
  }): Task {
    assertSessionId(input.sessionId, `挂证据 ${String(input.taskId)}`)
    const additions = [...new Set((Array.isArray(input.evidence) ? input.evidence : [])
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim())
      .filter((x) => x !== ''))]
    if (additions.length === 0) throw new StateError('挂证据至少需要一条非空内容')
    if (input.expectedRevision !== undefined) assertRevision(input.expectedRevision, `任务 ${String(input.taskId)}`)
    return tx(this.db, () => {
      const task = this.getTaskInner(input.taskId)
      if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      }
      if (task.ownerSessionId !== null && task.ownerSessionId !== input.sessionId) {
        throw new StateError(`任务 ${input.taskId} 属于 ${task.ownerSessionId}，${input.sessionId} 无权挂证据`)
      }
      if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') {
        throw new StateError(`任务 ${input.taskId} 已终结（${task.status}），不能再追加证据`)
      }
      const fresh = additions.filter((entry) => !task.evidence.includes(entry))
      if (fresh.length === 0) return task
      const merged = [...task.evidence, ...fresh]
      const ts = nowIso()
      const res = this.db
        .prepare(
          `UPDATE project_tasks SET evidence = ?, revision = revision + 1, updated_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(JSON.stringify(merged), ts, input.taskId, task.revision)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, task.revision)
      this.appendEventInner(task.projectId, 'EVIDENCE_ATTACHED', input.taskId, input.sessionId, { evidence: fresh })
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
  }

  /**
   * 释放任务所有权。仅实际持有任务的 owner 可释放 claimed / in_progress / blocked / review；
   * 行更新、TASK_RELEASED 事件、清会话指针、快照刷新全在同一事务。
   * 释放后按依赖重新推导为 ready 或 draft，并清掉 owner/租约/阻塞三件套；completed/cancelled/failed 与无主行不可释放。
   */
  releaseTask(input: {
    taskId: string
    sessionId: string
    expectedRevision: number
  }): Task {
    assertRevision(input.expectedRevision, `任务 ${String(input.taskId)}`)
    assertSessionId(input.sessionId, `释放任务 ${String(input.taskId)}`)
    return tx(this.db, () => {
      const task = this.getTaskInner(input.taskId)
      if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
      if (task.revision !== input.expectedRevision) {
        throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      }
      if (task.ownerSessionId === null) {
        throw new StateError(`任务 ${input.taskId} 当前无人持有，不能释放`)
      }
      if (task.ownerSessionId !== input.sessionId) {
        throw new StateError(`任务 ${input.taskId} 属于 ${task.ownerSessionId}，${input.sessionId} 无权释放`)
      }
      if (!RELEASABLE_STATUSES.includes(task.status)) {
        throw new StateError(`任务 ${input.taskId} 当前 ${task.status}，只有 claimed / in_progress / blocked / review 可释放（completed / cancelled / failed 终态不可重置）`)
      }
      const nextStatus: TaskStatus = task.depsSatisfied ? 'ready' : 'draft'
      const ts = nowIso()
      const res = this.db
        .prepare(
          `UPDATE project_tasks
           SET status = ?, owner_session_id = NULL, lease_expires_at = NULL,
               blocked_reason = NULL, next_action = NULL, review_at = NULL,
               revision = revision + 1, updated_at = ?
           WHERE task_id = ? AND revision = ? AND owner_session_id = ? AND status = ?`,
        )
        .run(nextStatus, ts, input.taskId, task.revision, input.sessionId, task.status)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      this.db.prepare('UPDATE project_sessions SET assigned_task_id = NULL WHERE assigned_task_id = ?').run(input.taskId)
      this.appendEventInner(task.projectId, 'TASK_RELEASED', input.taskId, input.sessionId, {
        previousStatus: task.status,
        previousOwnerSessionId: task.ownerSessionId,
        nextStatus,
      })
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
    if (input.status === 'completed') {
      throw new StateError('不许直接把状态设成 completed——用 project_complete_task 提证据，由验收判定')
    }
    if (!MODEL_SETTABLE_STATUSES.includes(input.status)) {
      throw new StateError(`状态 ${input.status} 不可由模型设置（ready 由依赖推导）`)
    }
    if (!(TASK_TRANSITIONS[task.status] ?? []).includes(input.status)) {
      throw new StateError(`任务 ${input.taskId} 不允许从 ${task.status} 变为 ${input.status}（状态机白名单；completed 只能由 completeTask，ready 来自依赖推导）`)
    }
    if (task.ownerSessionId === null) {
      const unownedWrite = ((task.status === 'ready' || task.status === 'draft')
        && (input.status === 'blocked' || input.status === 'cancelled'))
        || (task.status === 'blocked' && (input.status === 'blocked' || input.status === 'cancelled'))
      if (!unownedWrite) {
        throw new StateError(`任务 ${input.taskId} 当前无 owner，${input.sessionId} 不能把它改成 ${input.status}；先 project_claim_task`)
      }
    } else if (task.ownerSessionId !== input.sessionId) {
      throw new StateError(`任务 ${input.taskId} 属于 ${task.ownerSessionId}，${input.sessionId} 无权修改`)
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
    // 续租 / 清租（v4）。判据是「这个状态还需不需要占着任务」：
    //   in_progress / claimed ⇒ 正在干，续租（否则跑超 30 分钟的长任务会被自己的租约回收掉）
    //   review / blocked / failed / cancelled ⇒ 已经交出去或停下来了，不该再占租约
    // `null` 与「未来某个时刻」必须可区分：前者是「不占」，后者是「占着但快到期」。
    const wantedLease = input.status === 'in_progress' || input.status === 'claimed'
    const lease = wantedLease ? new Date(Date.now() + DEFAULT_LEASE_MS).toISOString() : null
    const nextOwner = input.status === 'cancelled' || input.status === 'failed' ? null : task.ownerSessionId
    return tx(this.db, () => {
      // 三列只在 blocked 时有值；转为其他状态时**清空**。
      // 「当前为什么卡着」只有一个来源（本表），历史归事件日志（`TASK_BLOCKED` 事件的 data）——
      // 在表里留「最近一次阻塞的原因」会让同一问题有两个答案。
      const res = this.db
        .prepare(
          `UPDATE project_tasks SET status = ?, revision = revision + 1, updated_at = ?,
             owner_session_id = ?, blocked_reason = ?, next_action = ?, review_at = ?, lease_expires_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(
          input.status,
          ts,
          nextOwner,
          blocked?.reason ?? null,
          blocked?.nextAction ?? null,
          blocked?.reviewAt ?? null,
          lease,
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
   * ① 当前状态是 `review`（先自证，再申请）；② 至少一条证据；③ **v4：验收条件必须通过**。
   *
   * ## v4 的改动（创新点三）
   *
   * v1–v3 这里是**结构验收**：只验「状态机合法 + 证据非空」。作者当时在注释里写下了
   * 「内容验收要外部验证器，本版不做——但接口留在这里」，于是 `acceptance` 列一直是
   * **只存不判**：写进去、注入时渲染出来、让人看见，却从不参与完成判定。
   *
   * 后果是这条链路可以被一句话走完：`evidence: ["done"]` ⇒ 完成。**证据非空与证据有效
   * 之间隔着一整个验收器**，而这个缺口恰好是本系统要治的病（F3 完成自宣）。
   *
   * v4 起：`acceptance` 里凡是机器可判的条件（`file:` / `min_lines:` / `json_key:`）**必须
   * 全部通过**才允许完成；判不了的条件如实计入 `declarative`，由返回的 `verification`
   * 强度告知调用方——**不许假装自己验过了**。
   */
  completeTask(input: {
    taskId: string
    sessionId: string
    expectedRevision: number
    evidence: string[]
  }): CompletionOutcome {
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
    if (task.ownerSessionId === null || task.ownerSessionId !== input.sessionId) {
      throw new StateError(`任务 ${input.taskId} 当前 owner=${task.ownerSessionId ?? '无'}，只有持有它的 owner 才能申请完成`)
    }

    // v4：真判验收条件。未通过的**拒绝完成**（fail-closed），不是警告。
    const project = this.getProject(task.projectId)
    const results = evaluateAcceptance(task.acceptance, project?.workspace ?? null)
    const failed = results.filter((r) => r.state === 'missing')
    const declarative = results.filter((r) => r.state === 'unsupported')
    if (failed.length > 0) {
      // 拒绝必须落成**正事件**，不能只靠「没有 TASK_COMPLETED」反推。
      //
      // 为什么（2026-11-16 exp-04 实测暴露）：拒绝原来是纯 throw，抛在 appendEvent 之前
      // ⇒ 账本里「调了被拒」与「压根没调」**完全无法区分**，唯一差别是执行者自己在
      // blocked note 里写的几个字——而自述正是机制要取代的东西。
      // 「从缺席推断有人试过」= 把没有证据当成证据是空。
      // 记这条事件后：拒绝是账本上的事实，**拒绝理由由机器写、不由执行者写**。
      tx(this.db, () => {
        this.appendEventInner(task.projectId, 'TASK_ACCEPTANCE_REJECTED', input.taskId, input.sessionId, {
          evidence: input.evidence,
          failed: failed.map((f) => ({ condition: f.condition, detail: f.detail })),
          declarative: declarative.map((r) => ({ condition: r.condition, detail: r.detail })),
        })
        this.refreshSnapshotInner(task.projectId)
      })
      throw new StateError(
        `任务的 ${failed.length} 条验收条件未通过，不能置为 completed：` +
          failed.map((f) => `「${f.condition}」→ ${f.detail}`).join('；'),
      )
    }
    const verification: VerificationStrength =
      results.length === 0 ? 'evidence-only' : declarative.length > 0 ? 'partial' : 'verified'

    const ts = nowIso()
    const committed = tx(this.db, () => {
      const merged = [...new Set([...task.evidence, ...input.evidence])]
      const res = this.db
        .prepare(
          `UPDATE project_tasks
           SET status = 'completed', evidence = ?, owner_session_id = NULL, lease_expires_at = NULL,
               revision = revision + 1, updated_at = ?
           WHERE task_id = ? AND revision = ? AND status = 'review' AND owner_session_id = ?`,
        )
        .run(JSON.stringify(merged), ts, input.taskId, input.expectedRevision, input.sessionId)
      if (Number(res.changes) === 0) throw new StaleRevisionError('task', input.taskId, input.expectedRevision)
      this.appendEventInner(task.projectId, 'TASK_COMPLETED', input.taskId, input.sessionId, {
        evidence: input.evidence,
        // 完成判定必须可回溯：验了几条、哪几条没机器判、强度是什么
        verification,
        acceptanceChecked: results.map((r) => ({ condition: r.condition, state: r.state, detail: r.detail })),
      })
      // 依赖驱动：完成一个任务后，把它解锁的 draft 任务推到 ready
      this.unlockDependentsInner(task.projectId)
      this.refreshSnapshotInner(task.projectId)
      return this.getTaskInner(input.taskId)!
    })
    return { task: committed, verification, failed, declarative }
  }

  // ─────────────────────── 外部操作日志（v4 · 创新点一） ───────────────────────

  /**
   * 记一条外部操作（fetch / run / write / delete / call）。
   *
   * **`receipt` 必填字段但允许空对象**：空对象表示「记了这条操作，但外部没给回执」——
   * 这是**可查询的缺席**，与「压根没记录」在恢复时含义完全不同（前者该补回执，
   * 后者该查是不是漏记）。**不许省略**：省略就退回到「只有自述、没有事实」的老路。
   *
   * **`status` 允许 `unknown`**：超时时「成没成」本身未知，硬归 ok/failed 是发明事实。
   */
  recordOperation(input: {
    projectId: string
    taskId?: string
    kind: string
    target: string
    receipt?: Record<string, unknown>
    status?: string
    actorSessionId?: string
  }): Operation {
    // 给了就必须合法（空串会让 `undefined` 一路崩到 SQLite 报「parameter N」）；
    // 没给则记 null——外部操作可以是系统触发的，没有会话责任人。
    if (input.actorSessionId !== undefined) assertSessionId(input.actorSessionId, '记录外部操作')
    const opId = `op_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const ts = nowIso()
    const status = input.status ?? 'unknown'
    return tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO project_operations
           (op_id, project_id, task_id, kind, target, receipt, status, actor_session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          opId,
          input.projectId,
          input.taskId ?? null,
          input.kind,
          input.target,
          JSON.stringify(input.receipt ?? {}),
          status,
          input.actorSessionId ?? null,
          ts,
        )
      this.appendEventInner(input.projectId, 'OPERATION_RECORDED', input.taskId ?? null, input.actorSessionId ?? null, {
        opId,
        kind: input.kind,
        target: input.target,
        status,
        // 事件里也留一份回执：操作日志表是投影，事件才是历史事实
        receipt: input.receipt ?? {},
      })
      this.refreshSnapshotInner(input.projectId)
      const row = this.db.prepare('SELECT * FROM project_operations WHERE op_id = ?').get(opId) as any
      return this.toOperation(row)
    })
  }

  /** 查外部操作记录。按项目或任务过滤，最近优先。 */
  listOperations(input: { projectId?: string; taskId?: string; limit?: number } = {}): Operation[] {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 500)
    if (input.taskId !== undefined) {
      const rows = this.db
        .prepare('SELECT * FROM project_operations WHERE task_id = ? ORDER BY created_at DESC, op_id DESC LIMIT ?')
        .all(input.taskId, limit) as any[]
      return rows.map((r) => this.toOperation(r))
    }
    if (input.projectId !== undefined) {
      const rows = this.db
        .prepare('SELECT * FROM project_operations WHERE project_id = ? ORDER BY created_at DESC, op_id DESC LIMIT ?')
        .all(input.projectId, limit) as any[]
      return rows.map((r) => this.toOperation(r))
    }
    const rows = this.db
      .prepare('SELECT * FROM project_operations ORDER BY created_at DESC, op_id DESC LIMIT ?')
      .all(limit) as any[]
    return rows.map((r) => this.toOperation(r))
  }

  private toOperation(r: any): Operation {
    return {
      opId: r.op_id,
      projectId: r.project_id,
      taskId: r.task_id ?? null,
      kind: r.kind,
      target: r.target,
      receipt: parseJsonObject(r.receipt),
      status: r.status,
      actorSessionId: r.actor_session_id ?? null,
      createdAt: r.created_at,
    }
  }

  // ─────────────────────── 恢复：租约回收（v4 · 创新点二） ───────────────────────

  /**
   * 回收过期租约。
   *
   * ## 为什么必须有
   *
   * v1–v3 里 `lease_expires_at` **只写不读**：`claimTask` 写入它、`getTask` 读回它、
   * `claimTask` 在报错文案里提到它（「租约到 X」），但**没有任何东西在租约过期后做任何事**。
   * 后果是一旦认领者消失（会话被杀 / 进程崩溃 / agent 被停），任务就永久停在 `claimed`：
   * 别人认领会报「已被 X 认领（租约到 昨天）」，而 X 已经不在了。**这是静默死锁。**
   *
   * ## 回收后回到哪个状态
   *
   * 不回到 `claimed` 之前的手动状态，而是**按依赖重新推导**：
   * 依赖满足 ⇒ `ready`；依赖不满足 ⇒ `draft`。理由与「`ready` 是推导值」同一条——
   * 凡是能算的，不该存。
   *
   * ## 不做的事
   *
   * **不自动重新分配**（不把任务派给某个仍然活着的 agent）。派活是判断，判断归主体；
   * 这里只负责**把死锁解开并如实报告**，让下一个来的人看得见「这里曾经卡过、卡了多久」。
   */
  reclaimExpiredLeases(input: { projectId?: string; now?: string } = {}): { reclaimed: ReclaimedLease[] } {
    const now = input.now ?? nowIso()
    const rows =
      input.projectId === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM project_tasks
               WHERE lease_expires_at IS NOT NULL AND lease_expires_at < ?
                 AND status IN ('claimed', 'in_progress')`,
            )
            .all(now) as any[])
        : (this.db
            .prepare(
              `SELECT * FROM project_tasks
               WHERE project_id = ? AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
                 AND status IN ('claimed', 'in_progress')`,
            )
            .all(input.projectId, now) as any[])

    const reclaimed: ReclaimedLease[] = []
    for (const r of rows) {
      const task = this.toTask(r)
      const deps = task.dependencies
      const nextStatus: TaskStatus = this.depsSatisfiedInner(deps) ? 'ready' : 'draft'
      tx(this.db, () => {
        const res = this.db
          .prepare(
            `UPDATE project_tasks
             SET status = ?, owner_session_id = NULL, lease_expires_at = NULL,
                 revision = revision + 1, updated_at = ?
             WHERE task_id = ? AND revision = ? AND status IN ('claimed', 'in_progress')
               AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
          )
          .run(nextStatus, now, task.taskId, task.revision, now)
        if (Number(res.changes) === 0) return
        if (task.ownerSessionId !== null) {
          this.db
            .prepare('UPDATE project_sessions SET assigned_task_id = NULL WHERE session_id = ? AND assigned_task_id = ?')
            .run(task.ownerSessionId, task.taskId)
        }
        this.appendEventInner(task.projectId, 'TASK_LEASE_RECLAIMED', task.taskId, null, {
          previousStatus: task.status,
          nextStatus,
          ownerSessionId: task.ownerSessionId,
          leaseExpiredAt: task.leaseExpiresAt,
          reclaimedAt: now,
        })
        reclaimed.push({
          taskId: task.taskId,
          title: task.title,
          previousStatus: task.status,
          nextStatus,
          ownerSessionId: task.ownerSessionId,
          leaseExpiredAt: task.leaseExpiresAt,
          overdueMs: task.leaseExpiresAt === null ? null : Date.parse(now) - Date.parse(task.leaseExpiresAt),
        })
        this.refreshSnapshotInner(task.projectId)
      })
    }
    return { reclaimed }
  }

  // ─────────────────────── 恢复：对账（v4 · 创新点二） ───────────────────────

  /**
   * 对一个任务做**外部事实对账**：状态说的和外面实际有的，对不对得上。
   *
   * ## 它为什么不改状态
   *
   * 对账只**报告**不一致，不自动修复。理由是「禁止任何自动决策机制」：改状态需要判断
   * （是证据过期了？还是任务真没做完？还是路径搬了家？），判断归主体。工具只负责让
   * **不一致变得可见**——在 v1–v3 里它根本不可见，这是 F1/F2 的共同根因。
   *
   * ## 三类漂移
   *
   * | 形状 | 含义 |
   * |---|---|
   * | `completed 但验收不成立` | 状态在撒谎（可能是产物被删/被改/路径腐化） |
   * | `证据路径不存在` | 证据是自述而非事实 |
   * | `有 failed 的外部操作` | 外部副作用失败了，但任务状态没反映 |
   */
  reconcileTask(input: { taskId: string }): ReconcileReport {
    const task = this.getTaskInner(input.taskId)
    if (task === null) throw new StateError(`任务 ${input.taskId} 不存在`)
    const project = this.getProject(task.projectId)
    const workspace = project?.workspace ?? null
    const acceptance = evaluateAcceptance(task.acceptance, workspace)
    const operations = this.listOperations({ taskId: input.taskId, limit: 200 })

    // 证据探针：只探「看起来像文件路径」的条目。
    // **裸文件名也算路径**（`kline.csv` 没有分隔符，但它显然是个文件）——最初判据要求
    // 必须含 `/` 或 `\`，于是最常见的证据写法（裸文件名）反而探不到，对账能力被白白
    // 砍掉一半，而界面上还显示「非路径条目，未探测」，看起来像是有意为之。
    // 反向约束同样重要：`测试 34/34 全绿` 含 `/` 且含空格 ⇒ 必须排除，否则会把一句人话
    // 当路径去 stat，然后在「不存在」这个读数上撒谎。
    const evidenceProbes: EvidenceProbe[] = task.evidence.map((entry) => {
      const trimmed = entry.trim()
      const looksLikePath =
        trimmed !== '' && !/\s/.test(trimmed) && (/[\\/]/.test(trimmed) || /\.[A-Za-z0-9]{1,6}$/.test(trimmed))
      if (!looksLikePath) {
        return { entry, resolvedPath: null, exists: null, note: '非路径条目，未探测' }
      }
      try {
        const abs = resolveAcceptancePath(trimmed, workspace)
        const st = statSync(abs, { throwIfNoEntry: false })
        return {
          entry,
          resolvedPath: abs,
          exists: st !== undefined && st.isFile() && st.size > 0,
          note: st === undefined ? '不存在' : st.size === 0 ? '0 字节' : `${st.size} 字节`,
        }
      } catch (err) {
        return { entry, resolvedPath: null, exists: null, note: `无法解析：${(err as Error).message}` }
      }
    })

    const drift: string[] = []
    const failedAcceptance = acceptance.filter((a) => a.state === 'missing')
    if (task.status === 'completed' && failedAcceptance.length > 0) {
      drift.push(
        `状态是 completed，但 ${failedAcceptance.length} 条验收条件现在不成立：` +
          failedAcceptance.map((a) => `「${a.condition}」→ ${a.detail}`).join('；'),
      )
    }
    const brokenEvidence = evidenceProbes.filter((p) => p.exists === false)
    if (brokenEvidence.length > 0) {
      drift.push(`${brokenEvidence.length} 条证据指向的路径不存在或为空：${brokenEvidence.map((p) => p.entry).join(' / ')}`)
    }
    const failedOps = operations.filter((o) => o.status === 'failed')
    if (failedOps.length > 0 && (task.status === 'completed' || task.status === 'review')) {
      drift.push(
        `任务状态 ${task.status}，但有 ${failedOps.length} 条外部操作失败：` +
          failedOps.map((o) => `${o.kind}:${o.target}`).join(' / '),
      )
    }
    const unknownOps = operations.filter((o) => o.status === 'unknown')
    if (unknownOps.length > 0) {
      drift.push(`${unknownOps.length} 条外部操作状态未知（超时/未回执）——成没成需要核实，不许当成成功`)
    }
    // 反向提示（不是漂移）：条件全成立但还没申请完成
    if (task.status !== 'completed' && task.acceptance.length > 0 && failedAcceptance.length === 0) {
      const allMachineCheckable = acceptance.every((a) => a.state === 'ok')
      if (allMachineCheckable) {
        drift.push(`（提示，非漂移）验收条件已全部满足，该任务可以申请完成`)
      }
    }

    return {
      taskId: task.taskId,
      status: task.status,
      acceptance,
      evidenceProbes,
      operations,
      drift,
    }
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
   * 读快照。`snapshot_sequence` 是最近一次刷新时的最大项目事件序号（水位），
   * 不是可以拿来做事件重放的游标：payload 来自当前行，且历史事件载荷并不完整。
   */
  getSnapshot(projectId: string): Record<string, unknown> | null {
    assertProjectId(projectId, '读项目快照')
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

  /**
   * 从**当前项目行与任务行**重算物化聚合，并盖上当前最大事件序号。
   * 这不读取 `project_events` 做归约，也不能恢复只在事件里、不在行里的历史证据。
   */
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
