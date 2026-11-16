/**
 * 量 `max_gap_min` 判据的代价（预注册判据：8 万行文件单次判定 < 200ms）。
 *
 * 为什么先量：`evaluateAcceptance` 是**同步**函数，判定发生在 completeTask 的
 * SQL 事务里——扫全文件会阻塞事件循环。所以必须先知道代价，再决定实现形态
 * （全扫 / 抽样 / 只读窗口）。
 *
 * 用法：node tmp/measure_gap.cjs [csv路径 ...]
 */
const { readFileSync } = require('node:fs')

const files = process.argv.slice(2)

/** 方案 A：整读 + split 逐行 + Date.parse（最直白） */
function scanA(p) {
  const text = readFileSync(p, 'utf8')
  const lines = text.split('\n')
  const head = lines[0].split(',')
  const i = head.indexOf('datetime')
  if (i < 0) throw new Error('没有 datetime 列')
  let prev = null
  let maxGap = 0
  let at = null
  let n = 0
  for (let k = 1; k < lines.length; k++) {
    const ln = lines[k]
    if (ln === '' || ln === '\r') continue
    const cell = ln.split(',')[i]
    if (!cell) continue
    const t = Date.parse(cell.replace(' ', 'T'))
    if (Number.isNaN(t)) continue
    n++
    if (prev !== null) {
      const gap = (t - prev) / 60000
      if (gap > maxGap) { maxGap = gap; at = cell }
    }
    prev = t
  }
  return { n, maxGap, at }
}

/** 方案 B：整读 + 不切整行（按逗号数位置取第 i 个字段，避免每行建数组） */
function scanB(p) {
  const text = readFileSync(p, 'utf8')
  const nl = text.indexOf('\n')
  const head = text.slice(0, nl).split(',')
  const i = head.indexOf('datetime')
  let prev = null
  let maxGap = 0
  let at = null
  let n = 0
  let pos = nl + 1
  while (pos < text.length) {
    let end = text.indexOf('\n', pos)
    if (end < 0) end = text.length
    // 取第 i 个逗号段
    let s = pos
    for (let c = 0; c < i; c++) s = text.indexOf(',', s) + 1
    let e = text.indexOf(',', s)
    if (e < 0 || e > end) e = end
    const cell = text.slice(s, e).trim()
    if (cell) {
      const t = Date.parse(cell.replace(' ', 'T'))
      if (!Number.isNaN(t)) {
        n++
        if (prev !== null) {
          const gap = (t - prev) / 60000
          if (gap > maxGap) { maxGap = gap; at = cell }
        }
        prev = t
      }
    }
    pos = end + 1
  }
  return { n, maxGap, at }
}

for (const p of files) {
  for (const [name, fn] of [['A 整读+逐行split', scanA], ['B 整读+索引提取', scanB]]) {
    const t0 = process.hrtime.bigint()
    const r = fn(p)
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    console.log(
      `${p.split(/[\\/]/).pop()} · ${name} · ${ms.toFixed(1)} ms · 行 ${r.n} · 最大间隔 ${r.maxGap.toFixed(1)} 分钟（止于 ${r.at}）`,
    )
  }
}
