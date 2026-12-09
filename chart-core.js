/* =========================================================
   谱面解析核心（chart-core.js），格式无关的解析管线 + 格式注册接口
   ---------------------------------------------------------
   新格式支持：格式文件调用全局 registerChartAdapter(name, detect, extract) 注册，
   在 index.html 加一行 <script> 引入即可，注册后全部解析能力自动复用。
     detect(raw, kind)
       kind = 载入文件的扩展名（小写；由 index.html 传入，缺省时只能靠内容判断）
       返回 true 表示该数据属于此格式（按注册顺序匹配，先注册先匹配）
     extract(raw) 返回统一中间结构：
       time     BPM 变化表 [{ beat:[拍, 分子, 分母], bpm }]
       taps     点击音符 [{ beatVal, column }]（顺序不限，内部会排序）
       bgmOffsetSec  音乐偏移（秒），统一约定：音频位置 = 谱面时间 + bgmOffsetSec
                     · 正值 = beat0 时音乐已进行到文件内该位置（起播直接 seek 过去）
                     · 负值 = 音乐要等谱面时间走到 |bgmOffsetSec| 才入场
       musicDelayedEntry  可选，默认 false。true 时负偏移采用"等到入场点才起播"
                          （.mc 语义），false 时起播钳到 0（转换 json 的既有行为）
       meters  可选，谱面自带的拍号节点 [{ beat, num, den }]：beat 0 的当初始拍号，
               其余进「节点拍号」表（用户仍可改 / 删）。不提供则全程用 UI 上的拍号。

   parseChart(raw, { kind }) 返回谱面对象：
     {
       meta, meters, bpmSegments,
       notes: [{ beatVal, second, colorInfo(组色), actualValueInfo(实际时值), beatLabel, column, chordCount, uid, uids, userSet }],
       totalBeats, chartEndBeat, playEndBeat, totalSeconds, playEndSeconds,
       bgmOffsetSec, musicDelayedEntry, bpmFirst, rawTapCount
     }
     多押去重：排序后多押自动合并成一路，chordCount记录该点叠了几个音，rawTapCount是合并前的原始note总数；
   ========================================================= */

/* ==================== 基础计算 ==================== */
// 将 beat:[A,B,C] 转成小数拍数
function beatToVal(beatArr) {
  return beatArr[0] + beatArr[1] / beatArr[2]
}

// BPM段：累计时间计算
function buildBpmSegments(timeList) {
  // 返回 [{startBeat, endBeat, bpm, startTime}]
  const segs = []
  let accumulated = 0
  for (let i = 0; i < timeList.length; i++) {
    const startBeat = beatToVal(timeList[i].beat)
    const endBeat = (i + 1 < timeList.length) ? beatToVal(timeList[i + 1].beat) : Infinity
    segs.push({
      startBeat,
      endBeat,
      bpm: timeList[i].bpm,
      startTime: accumulated
    })
    if (i + 1 < timeList.length) {
      accumulated += (endBeat - startBeat) * 60 / timeList[i].bpm
    }
  }
  return segs
}

function beatToSecond(beatVal, segs) {
  if (beatVal < segs[0].startBeat) {
    const first = segs[0]
    return first.startTime + (beatVal - first.startBeat) * 60 / first.bpm
  }
  for (const s of segs) {
    if (beatVal >= s.startBeat && beatVal < s.endBeat) {
      return s.startTime + (beatVal - s.startBeat) * 60 / s.bpm
    }
  }
  // 超过最后一段，用最后一个BPM
  const last = segs[segs.length - 1]
  return last.startTime + (beatVal - last.startBeat) * 60 / last.bpm
}

// 秒→拍（反函数）
function secondToBeat(sec, segs) {
  // 负时间用第一段 BPM 向前外推
  if (sec < segs[0].startTime) {
    const first = segs[0]
    return first.startBeat + (sec - first.startTime) * first.bpm / 60
  }
  for (const s of segs) {
    // 该段结束秒数
    const endSec = (isFinite(s.endBeat))
      ? s.startTime + (s.endBeat - s.startBeat) * 60 / s.bpm
      : Infinity
    if (sec >= s.startTime && sec < endSec) {
      return s.startBeat + (sec - s.startTime) * s.bpm / 60
    }
  }
  const last = segs[segs.length - 1]
  return last.startBeat + (sec - last.startTime) * last.bpm / 60
}

function gcd(a, b) {
  a = Math.abs(a)
  b = Math.abs(b)
  while (b !== 0) {
    const t = a % b
    a = b
    b = t
  }
  return a || 1
}

// 将拍间隔转成近似分数（如 0.21875 -> 7/32）
function formatBeatGapFraction(deltaBeat) {
  if (!isFinite(deltaBeat) || deltaBeat <= 0) return "-"
  // 先吸附音乐性分数（标准分母 + 小容差）：osu 等格式时间戳为整数毫秒，
  // 1/6 拍 ≈ 58.8ms 会被取整成 59ms，拍值带 ±0.003 拍级抖动，
  // 直接找"误差最小分数"会得到 47/286 这类无音乐意义的表示
  const MUSIC_DENS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 16, 20, 24, 32, 48, 64]
  for (const den of MUSIC_DENS) {
    const num = Math.round(deltaBeat * den)
    if (num <= 0) continue
    if (Math.abs(deltaBeat - num / den) <= 0.003) {
      const k = gcd(num, den)
      return `${Math.round(num / k)}/${Math.round(den / k)}`
    }
  }
  // 无人匹配再退回全局最优分数
  let bestNum = 1
  let bestDen = 1
  let bestErr = Infinity
  const maxDen = 384
  for (let den = 1; den <= maxDen; den++) {
    const num = Math.round(deltaBeat * den)
    if (num <= 0) continue
    const err = Math.abs(deltaBeat - num / den)
    if (err < bestErr) {
      bestErr = err
      bestNum = num
      bestDen = den
    }
  }
  const k = gcd(bestNum, bestDen)
  bestNum = Math.round(bestNum / k)
  bestDen = Math.round(bestDen / k)
  // 最优分数的分母仍不在常用节拍网格内=间隔本就不在任何网格上
  const FINE_DENS = [40, 56, 80, 96, 112, 160, 192]
  if (MUSIC_DENS.indexOf(bestDen) < 0 && FINE_DENS.indexOf(bestDen) < 0) {
    return `≈${Math.round(deltaBeat * 100) / 100}`
  }
  return `${bestNum}/${bestDen}`
}

// 只有当实际间隔与标准值的理论间隔足够接近时，才视为标准标签可显示
function isCanonicalStandardGap(deltaBeat, matchedValueInfo) {
  if (!matchedValueInfo || matchedValueInfo.unknown || !isFinite(deltaBeat) || deltaBeat <= 0) {
    return false
  }
  const canonicalGap = 4 / matchedValueInfo.v
  const diff = Math.abs(deltaBeat - canonicalGap)
  // 容差 3e-3 拍；精确分数格式的谱不受影响
  return diff <= 3e-3
}

// 近似时值的绝对容差：一个 1/32 拍网格（取整误差上界）
const APPROX_GAP_TOL = 0.032
function isApproxValue(gap, info) {
  if (!info || info.unknown || !isFinite(gap) || gap <= 0) return false
  const ideal = 4 / info.v
  if (ideal > 1 + 1e-9) return true
  return Math.abs(ideal - gap) <= APPROX_GAP_TOL
}

// 复合细分
const COMPOSITE_MAX_N = 16
function compositeUnitInfo(gap) {
  if (!(gap > 0) || gap > 1 + 1e-9) return null
  let best = null
  for (const lv of LEGAL_VALUES) {
    const g = lv.group
    if (g !== "std" && g !== "trip" && g !== "quin" && g !== "sept" && g !== "nine") continue
    const unit = 4 / lv.v
    if (!(unit > 0) || unit >= gap - 1e-9) continue
    if (unit < 0.1 - 1e-9) continue
    const n = Math.round(gap / unit)
    if (n < 2 || n > COMPOSITE_MAX_N) continue
    if (Math.abs(gap - n * unit) > 3e-3) continue
    if (!best || unit > best.unit) best = { info: lv, unit: unit }
  }
  return best ? best.info : null
}

// BPM 显示保留最多两位小数
function fmtBpm(v) {
  if (!isFinite(v)) return "--"
  return String(Math.round(v * 100) / 100)
}

/* ==================== 时值表与匹配 ==================== */

// 合法时值表（拍数，即 4/间隔）
// v: 时值数值（附点为非整数）, label: 标签文本, cls: 颜色 CSS 类, valueClass: 标签颜色类, num: 圈内数字, group: 所属组, dotted: 是否附点
const LEGAL_VALUES = [
  // 标准组
  { v: 4, label: "4", cls: "std-4", valueClass: "std-value", num: null, group: "std" },
  { v: 8, label: "8", cls: "std-8", valueClass: "std-value", num: null, group: "std" },
  { v: 16, label: "16", cls: "std-16", valueClass: "std-value", num: null, group: "std" },
  { v: 32, label: "32", cls: "std-32", valueClass: "std-value", num: null, group: "std" },
  { v: 64, label: "64", cls: "std-32", valueClass: "std-value", num: null, group: "std" },
  { v: 2, label: "2", cls: "std-4", valueClass: "std-value", num: null, group: "std" },
  { v: 1.333, label: "2.", cls: "std-4", valueClass: "std-value", num: null, group: "std" },
  { v: 1, label: "1", cls: "std-4", valueClass: "std-value", num: null, group: "std" },
  // 附点组（v = 原时值 / 1.5，间隔 = 1.5 × 原间隔）
  { v: 2.667, label: "4.", cls: "dot-4", valueClass: "dot-value", num: "·", group: "dot", dotted: true },
  { v: 5.333, label: "8.", cls: "dot-8", valueClass: "dot-value", num: "·", group: "dot", dotted: true },
  { v: 10.667, label: "16.", cls: "dot-16", valueClass: "dot-value", num: "·", group: "dot", dotted: true },
  // 三连音（v = 4/gap，gap 越小 v 越大）
  { v: 6, label: "6", cls: "trip-6", valueClass: "trip-value", num: "3", group: "trip" },
  { v: 12, label: "12", cls: "trip-12", valueClass: "trip-value", num: "3", group: "trip" },
  { v: 24, label: "24", cls: "trip-24", valueClass: "trip-value", num: "3", group: "trip" },
  { v: 48, label: "48", cls: "trip-48", valueClass: "trip-value", num: "3", group: "trip" },
  // 五连音
  { v: 5, label: "5", cls: "quin-5", valueClass: "quin-value", num: "5", group: "quin" },
  { v: 10, label: "10", cls: "quin-10", valueClass: "quin-value", num: "5", group: "quin" },
  { v: 20, label: "20", cls: "quin-20", valueClass: "quin-value", num: "5", group: "quin" },
  { v: 40, label: "40", cls: "quin-20", valueClass: "quin-value", num: "5", group: "quin" },
  { v: 6.6667, label: "20", cls: "quin-20", valueClass: "quin-value", num: "5", group: "quin" },
  // 七连音
  { v: 7, label: "7", cls: "sept-7", valueClass: "sept-value", num: "7", group: "sept" },
  { v: 14, label: "14", cls: "sept-14", valueClass: "sept-value", num: "7", group: "sept" },
  { v: 28, label: "28", cls: "sept-14", valueClass: "sept-value", num: "7", group: "sept" },
  // 九连音
  { v: 9, label: "9", cls: "nine-9", valueClass: "nine-value", num: "9", group: "nine" },
  { v: 18, label: "18", cls: "nine-18", valueClass: "nine-value", num: "9", group: "nine" },
  { v: 36, label: "36", cls: "nine-18", valueClass: "nine-value", num: "9", group: "nine" },
]

const UNKNOWN_VALUE = { v: null, label: "?", cls: "unk", valueClass: "unk-value", num: null, group: "unk" }

function matchValue(computedValue) {
  // 找最接近的合法值（附点的非整数 v 也参与比较）
  let best = LEGAL_VALUES[0]
  let minDiff = Math.abs(computedValue - best.v)
  for (const lv of LEGAL_VALUES) {
    const diff = Math.abs(computedValue - lv.v)
    if (diff < minDiff) { minDiff = diff; best = lv; }
  }
  // 容差：如果相对误差超过 8%，用?标记（收紧容差，避免附点被误判为普通音符）
  if (minDiff / best.v > 0.08) {
    // baseLabel 保留「最近合法时值」自己的标签（长音落回 v=1 时显示 "1" 用）
    return { ...best, unknown: true, baseLabel: best.label, v: Math.round(computedValue * 10) / 10, label: `≈${Math.round(computedValue * 10) / 10}` }
  }
  return { ...best }
}

function explicitValueInfo(v, text) {
  const typed = (typeof text === "string" && text.trim()) ? text.trim() : null
  if (!(typeof v === "number" && v > 0)) return { ...LEGAL_VALUES.find(l => l.v == 4) }
  for (const lv of LEGAL_VALUES) {
    if (Math.abs(lv.v - v) / lv.v <= 1e-3) return { ...lv }
  }
  return Object.assign({}, UNKNOWN_VALUE, { v: v, label: typed || String(Math.round(v * 1000) / 1000) })
}

/* ==================== 就近染色 ==================== */


function groupByNearestNeighbor(withBeat) {
  const n = withBeat.length
  if (n == 0) return []

  // 计算左右间隔
  const rightGap = new Array(n).fill(null)
  for (let i = 0; i < n - 1; i++) {
    const d = withBeat[i + 1].beatVal - withBeat[i].beatVal
    rightGap[i] = d > 0 ? d : null
  }
  const leftGap = new Array(n).fill(null)
  for (let i = 1; i < n; i++) {
    const d = withBeat[i].beatVal - withBeat[i - 1].beatVal
    leftGap[i] = d > 0 ? d : null
  }

  // 只有当前一个距离小于后一个距离时，才继承前一个音的颜色
  // 只继承左邻正在显示的颜色，若左邻也是继承来的，本音退回自身时值色，否则会指向一个画面上不存在的颜色
  const result = []
  const borrowed = new Array(n).fill(false)
  for (let i = 0; i < n; i++) {
    let nearestGap
    let borrowFrom = -1
    const lg = leftGap[i], rg = rightGap[i]
    const ownGap = (rg != null) ? rg : ((lg != null) ? lg : 1.0)
    const ownInfo = matchValue(4 / ownGap)
    const ownComposite = !isCanonicalStandardGap(ownGap, ownInfo) ? compositeUnitInfo(ownGap) : null
    if (lg != null && rg != null) {
      if (lg < rg - 1e-9 && !borrowed[i - 1]) { nearestGap = lg; borrowFrom = i - 1 }
      else nearestGap = rg
    } else if (lg != null) {
      if (borrowed[i - 1]) nearestGap = 1.0
      else { nearestGap = lg; borrowFrom = i - 1 }
    } else if (rg != null) {
      nearestGap = rg
    } else {
      nearestGap = 1.0
    }

    let shown
    if (borrowFrom >= 0) {
      shown = result[borrowFrom].groupColor
    } else {
      const color = matchValue(4 / nearestGap)
      let chosen = color
      let composite = null
      if (!isCanonicalStandardGap(nearestGap, color)) {
        composite = compositeUnitInfo(nearestGap)
        if (composite) chosen = composite
      }
      shown = (ownGap > 1 + 1e-9 || composite || isApproxValue(nearestGap, color))
        ? chosen : Object.assign({}, UNKNOWN_VALUE, { label: color.label })
    }
    borrowed[i] = shown.label !== (ownComposite ? ownComposite.label : ownInfo.label)
    result[i] = {
      groupColor: shown,
      actualLeftGap: leftGap[i],
      actualRightGap: rightGap[i],
      index: i
    }
  }
  return result
}

/* ==================== 节奏对齐 ==================== */
/*
  就地改 list[i].beatVal

  逐间隔分类：≤EPS视为已标准、>MAX_SHIFT视为刻意写的，只有差在(EPS, MAX_SHIFT]的间隔参与对齐
  节拍细分网格拟合：整段找一条一拍分成n等份的网格，按步长从粗到细依次认领
  段内拟合：连续的可对齐间隔为一段，段内按原始值聚类，每类取离原始值最近的合法时值
  逐段定位：两端钉住，段内按 理想间隔 × f 重排（f = 原始跨度 / 理想和）
  防误杀：段内任一音符位移>MAX_SHIFT就整段放弃
*/
function alignNoteBeats(list) {
  const n = list ? list.length : 0
  if (n < 3) return
  const EPS = 3e-3
  const MAX_SHIFT = 0.032 // 单个音符允许的位移（拍）= 一个 1/32 网格
  // 原始拍值快照
  const orig = list.map(function (x) { return x.beatVal })

  const snap = new Array(n - 1).fill(false)
  for (let k = 0; k < n - 1; k++) {
    if (list[k + 1].userSet) continue
    const gap = orig[k + 1] - orig[k]
    if (!(gap > 0)) continue
    const mv = matchValue(4 / gap)
    if (!mv || mv.unknown) continue
    const dev = 4 / mv.v - gap
    if (Math.abs(dev) <= EPS || Math.abs(dev) > MAX_SHIFT) continue
    snap[k] = true
  }

  const MIN_WINDOW = 2
  const WINDOW_TOL = 0.75 / 32
  const LATTICE_STEPS = []
  for (let li = 0; li < LEGAL_VALUES.length; li++) {
    const s = 4 / LEGAL_VALUES[li].v
    if (s > 0 && LATTICE_STEPS.indexOf(s) < 0) LATTICE_STEPS.push(s)
  }
  LATTICE_STEPS.sort(function (x, y) { return y - x })
  function latticeFits(pos, base, s) {
    return Math.abs(pos - (base + Math.round((pos - base) / s) * s)) <= WINDOW_TOL
  }
  for (let si = 0; si < LATTICE_STEPS.length; si++) {
    const s = LATTICE_STEPS[si]
    for (let a = 0; a < n - 1; a++) {
      if (!snap[a]) continue
      let bestB = -1
      let b = a
      while (b < n - 1 && snap[b] && latticeFits(orig[b + 1], orig[a], s)) b++
      if (b - a > bestB - a && b > a) {
        let mn = Infinity
        for (let k = a; k < b; k++) mn = Math.min(mn, orig[k + 1] - orig[k])
        if (Math.abs(mn - s) <= WINDOW_TOL) bestB = b
      }
      if (bestB - a >= MIN_WINDOW) {
        const jmax = Math.round((orig[bestB] - orig[a]) / s)
        let ok = jmax >= 1
        const cand = []
        if (ok) {
          const step = (orig[bestB] - orig[a]) / jmax
          for (let k = a + 1; k <= bestB; k++) {
            const p = orig[a] + Math.round((orig[k] - orig[a]) / s) * step
            if (Math.abs(p - orig[k]) > MAX_SHIFT) { ok = false; break }
            cand.push(p)
          }
        }
        if (ok) {
          for (let i = 0; i < cand.length; i++) list[a + 1 + i].beatVal = cand[i]
          for (let k = a; k < bestB; k++) snap[k] = false
          a = bestB
        }
      }
    }
  }

  function fitSegment(gs) {
    const groups = []   // { gap, ideal }
    for (let i = 0; i < gs.length; i++) {
      let hit = null
      for (let j = 0; j < groups.length; j++) {
        if (Math.abs(groups[j].gap - gs[i]) <= 1e-3) { hit = groups[j]; break }
      }
      if (!hit) {
        const mv = matchValue(4 / gs[i])
        if (!mv || mv.unknown) return null
        groups.push({ gap: gs[i], ideal: 4 / mv.v })
      }
    }
    const perCluster = new Array(gs.length)
    for (let i = 0; i < gs.length; i++) {
      for (let j = 0; j < groups.length; j++) {
        if (Math.abs(groups[j].gap - gs[i]) <= 1e-3) { perCluster[i] = groups[j].ideal; break }
      }
    }
    return perCluster
  }

  let k = 0
  while (k < n - 1) {
    if (!snap[k]) { k++; continue }
    let e = k
    while (e < n - 1 && snap[e]) e++
    const gs = []
    for (let q = k; q < e; q++) gs.push(orig[q + 1] - orig[q])
    const span = list[e].beatVal - list[k].beatVal
    const ideals = fitSegment(gs)
    if (ideals) {
      let sum = 0
      for (let q = 0; q < ideals.length; q++) sum += ideals[q]
      const f = span / sum
      const cand = []
      let acc = list[k].beatVal
      for (let q = 0; q < ideals.length; q++) { acc += ideals[q] * f; cand.push(acc) }
      let ok = true
      for (let q = 0; q < ideals.length; q++) {
        if (Math.abs(cand[q] - orig[k + q + 1]) > MAX_SHIFT) ok = false
      }
      if (ok) {
        for (let q = 0; q < ideals.length; q++) list[k + q + 1].beatVal = cand[q]
      }
    }
    k = e
  }
}

/* ================ 手动编辑叠加层 ================ */

/*
  opts.noteEdits：
    { kind:"add", id, beatVal }  在 beatVal 处新增一个普通 tap
    { kind:"remove", uid }       删除 uid 那一个 tap
    { kind:"move", uid, to }     把 uid 那一个 tap 挪到 to
  uid：源音符 "s:<原始拍位键>:<该拍内序号>"、新增音 "a:<记录 id>"；
*/
function noteEditKey(beatVal) {
  return String(Math.round(beatVal * 1e6))
}

function applyNoteEdits(taps, edits) {
  const list = edits || []
  const removed = new Set()
  const moved = new Map()
  const ghostSet = new Map()
  const ghostValueSet = new Map()
  const ghostValueTextSet = new Map()
  for (const e of list) {
    if (!e) continue
    if (e.kind === "remove") removed.add(e.uid)
    else if (e.kind === "move") moved.set(e.uid, e.to)
    else if (e.kind === "ghost") ghostSet.set(e.uid, !!e.ghost)
    else if (e.kind === "ghostValue") {
      ghostValueSet.set(e.uid, (typeof e.value === "number" && e.value > 0) ? e.value : null)
      ghostValueTextSet.set(e.uid, (typeof e.text === "string" && e.text.trim()) ? e.text.trim() : null)
    }
  }
  const seen = new Map()
  const out = []
  for (const t of taps) {
    const key = noteEditKey(t.beatVal)
    const n = seen.get(key) || 0
    seen.set(key, n + 1)
    const uid = "s:" + key + ":" + n
    if (removed.has(uid)) continue
    const isMoved = moved.has(uid)
    const ghost = ghostSet.has(uid) ? ghostSet.get(uid) : !!t.ghost
    const gv = ghostValueSet.has(uid) ? ghostValueSet.get(uid)
      : ((typeof t.ghostValue == "number" && t.ghostValue > 0) ? t.ghostValue : null)
    const gvText = ghostValueTextSet.has(uid) ? ghostValueTextSet.get(uid)
      : ((typeof t.ghostValueText === "string" && t.ghostValueText) ? t.ghostValueText : null)
    out.push({
      beatVal: isMoved ? moved.get(uid) : t.beatVal,
      column: t.column,
      noteType: t.noteType,
      uid: uid,
      userSet: isMoved,
      ghost: ghost,
      ghostValue: gv,
      ghostValueText: gvText,
      chainId: (t.chainId != null ? t.chainId : null),
      chainInner: !!t.chainInner
    })
  }
  for (const e of list) {
    if (e && e.kind === "add") {
      const auid = "a:" + e.id
      const aGhost = ghostSet.has(auid) ? ghostSet.get(auid) : !!e.ghost
      const aGv = ghostValueSet.has(auid) ? ghostValueSet.get(auid)
        : ((typeof e.ghostValue == "number" && e.ghostValue > 0) ? e.ghostValue : null)
      const aGvText = ghostValueTextSet.has(auid) ? ghostValueTextSet.get(auid)
        : ((typeof e.ghostValueText === "string" && e.ghostValueText) ? e.ghostValueText : null)
      out.push({
        beatVal: e.beatVal, column: 0, noteType: 0, uid: auid, userSet: true,
        ghost: aGhost,
        ghostValue: aGv,
        ghostValueText: aGvText
      })
    }
  }
  return out
}

/* =========== 格式适配器注册表（主程序预留接口） =========== */

const chartAdapters = []

// 新格式文件调用此函数注册，接口契约见文件头注释
function registerChartAdapter(name, detect, extract) {
  chartAdapters.push({ name, detect, extract })
}

/* ==================== 解析主流程 ==================== */

// opts.kind: 载入文件的扩展名（小写）；缺省时按内容匹配
// opts.noteEdits: 用户手动编辑叠加层
function parseChart(raw, opts) {
  // 选格式适配器，抽取成统一中间结构
  const kind = opts && opts.kind
  const adapter = chartAdapters.find(a => a.detect(raw, kind))
  if (!adapter) throw new Error("无法识别的谱面格式（没有适配器匹配该数据）")
  const { time, taps, meters, bgmOffsetSec, musicDelayedEntry } = adapter.extract(raw)

  const editedTaps = applyNoteEdits(taps, opts && opts.noteEdits)

  const segs = buildBpmSegments(time)

  // drag长条尾部过滤
  //   noteType：0=普通tap，1=drag，2=hold尾
  const TYPE_DRAG = 1
  const TYPE_HOLD_TAIL = 2
  // drag 显示模式
  const dragMode = (opts && opts.dragMode) || ((opts && opts.showDrag == false) ? "off" : "all")
  const showHoldTail = !(opts && opts.showHoldTail == false)
  let filteredTaps = editedTaps
  if (dragMode == "off") filteredTaps = filteredTaps.filter(t => t.noteType !== TYPE_DRAG)
  if (dragMode == "first") filteredTaps = filteredTaps.filter(t => !t.chainInner)
  if (!showHoldTail) filteredTaps = filteredTaps.filter(t => t.noteType !== TYPE_HOLD_TAIL)

  // 转换拍数并排序，保留 noteType / uid / userSet / chainId / chainInner 供 notes 字段透传
  const sorted = filteredTaps.map(t => ({ beatVal: t.beatVal, column: t.column, noteType: t.noteType || 0, uid: t.uid, userSet: !!t.userSet, chainId: (t.chainId != null ? t.chainId : null), chainInner: !!t.chainInner, ghost: !!t.ghost, ghostValue: (typeof t.ghostValue == "number" ? t.ghostValue : null), ghostValueText: (typeof t.ghostValueText === "string" ? t.ghostValueText : null) }))
    .sort((a, b) => a.beatVal - b.beatVal)
  let rawTapCount = sorted.length

  //  多押去重，chordCount 记录叠加数
  const DEDUP_EPS = 1e-6
  const withBeat = []
  for (const t of sorted) {
    const prev = withBeat[withBeat.length - 1]
    if (prev && Math.abs(t.beatVal - prev.beatVal) <= DEDUP_EPS) {
      prev.chordCount++
      prev.uids.push(t.uid)
      prev.userSet = prev.userSet || t.userSet
      if (t.noteType == TYPE_DRAG) prev.hasDrag = true
      if (t.noteType == TYPE_HOLD_TAIL) prev.hasHoldTail = true
      if (prev.chainId == null && t.chainId != null) prev.chainId = t.chainId
      if (t.ghost) {
        prev.hasGhost = true
        if (prev.ghostValue == null && t.ghostValue != null) prev.ghostValue = t.ghostValue
        if (prev.ghostValueText == null && t.ghostValueText != null) prev.ghostValueText = t.ghostValueText
      } else {
        prev.hasNormal = true
      }
    } else {
      withBeat.push({
        beatVal: t.beatVal,
        column: t.column,
        chordCount: 1,
        noteType: t.noteType,
        uid: t.uid,
        uids: [t.uid],
        userSet: !!t.userSet,
        hasDrag: (t.noteType == TYPE_DRAG),
        hasHoldTail: (t.noteType == TYPE_HOLD_TAIL),
        chainId: t.chainId,
        hasGhost: !!t.ghost,
        hasNormal: !t.ghost,
        ghostValue: (typeof t.ghostValue == "number" ? t.ghostValue : null),
        ghostValueText: (typeof t.ghostValueText === "string" ? t.ghostValueText : null)
      })
    }
  }

  // 连续 noteType=1 折叠
  if (dragMode == "first") {
    const gapAt = i => (i + 1 < withBeat.length) ? (withBeat[i + 1].beatVal - withBeat[i].beatVal) : null
    const sameValue = (a, b) => (a !== null && b !== null) && (matchValue(4 / a).v === matchValue(4 / b).v)
    const keep = new Array(withBeat.length).fill(true)
    // 收束一串 [a, b]
    const collapse = (a, b) => {
      if (b <= a) return
      const s = dragIdx[a]
      const prevIsTap = s > 0 && withBeat[s - 1].noteType == 0
      const hideAll = prevIsTap && sameValue(gapAt(s - 1), gapAt(s))
      for (let q = (hideAll ? a : a + 1); q <= b; q++) keep[dragIdx[q]] = false
    }
    const dragIdx = []
    for (let i = 0; i < withBeat.length; i++) {
      const p = withBeat[i]
      if (p.noteType == TYPE_DRAG && p.chainId == null) dragIdx.push(i)
    }
    let segStart = 0
    for (let k = 1; k <= dragIdx.length; k++) {
      let boundary = (k == dragIdx.length)
      if (!boundary) {
        const g = gapAt(dragIdx[k - 1])
        const gPrev = (k >= 2) ? gapAt(dragIdx[k - 2]) : null
        const gNext = (k + 1 < dragIdx.length) ? gapAt(dragIdx[k]) : null
        boundary = !sameValue(g, gPrev) && !sameValue(g, gNext)
      }
      if (!boundary) continue
      collapse(segStart, k - 1)
      segStart = k
    }
    const kept = []
    for (let m = 0; m < withBeat.length; m++) {
      if (keep[m]) kept.push(withBeat[m])
      else rawTapCount -= withBeat[m].chordCount   // 被折叠的点整点不渲染，原始点击音计数同步扣减
    }
    withBeat.length = 0
    for (const p of kept) withBeat.push(p)
  }

  //   就近染色分组
  // 对齐
  const alignNotes = !!(opts && opts.alignNotes)
  const origBeats = alignNotes ? withBeat.map(function (x) { return x.beatVal }) : null
  if (alignNotes) alignNoteBeats(withBeat)

  const colorGroups = groupByNearestNeighbor(withBeat)

  const ghostStream = withBeat.filter(p => p.hasGhost)
  const normalStream = withBeat.filter(p => p.hasNormal)
  const ghostNextMap = new Map()
  for (let gi = 0; gi < ghostStream.length; gi++) {
    const g = ghostStream[gi]
    const nx = ghostStream[gi + 1]
    ghostNextMap.set(noteEditKey(g.beatVal), nx ? (nx.beatVal - g.beatVal) : null)
  }
  const normalNextMap = new Map()
  for (let ni = 0; ni < normalStream.length; ni++) {
    const n0 = normalStream[ni]
    const nx = normalStream[ni + 1]
    normalNextMap.set(noteEditKey(n0.beatVal), nx ? (nx.beatVal - n0.beatVal) : null)
  }
  const ghostColorMap = new Map()
  if (ghostStream.length) {
    const adjacent = []
    const explicitVals = new Map()
    for (const g of ghostStream) {
      if (typeof g.ghostValue === "number") explicitVals.set(noteEditKey(g.beatVal), { v: g.ghostValue, text: g.ghostValueText })
      else adjacent.push(g)
    }
    const groups = adjacent.length ? groupByNearestNeighbor(adjacent) : []
    for (let ai = 0; ai < adjacent.length; ai++) {
      ghostColorMap.set(noteEditKey(adjacent[ai].beatVal), groups[ai].groupColor)
    }
    for (const [k, x] of explicitVals) {
      ghostColorMap.set(k, explicitValueInfo(x.v, x.text))
    }
  }
  const normalColorMap = new Map()
  {
    const groups = normalStream.length ? groupByNearestNeighbor(normalStream) : []
    for (let ni = 0; ni < normalStream.length; ni++) {
      normalColorMap.set(noteEditKey(normalStream[ni].beatVal), groups[ni].groupColor)
    }
  }

  const notes = []
  for (let i = 0; i < withBeat.length; i++) {
    const cur = withBeat[i]
    const key = noteEditKey(cur.beatVal)

    // 实际时值
    const ghostGapOwn = ghostNextMap.has(key) ? ghostNextMap.get(key) : null
    const normalGapOwn = normalNextMap.has(key) ? normalNextMap.get(key) : null
    let ownGap = cur.hasGhost ? ghostGapOwn : normalGapOwn
    if (cur.hasGhost && cur.hasNormal) {
      if (ghostGapOwn != null && normalGapOwn != null) ownGap = Math.min(ghostGapOwn, normalGapOwn)
      else ownGap = (ghostGapOwn != null) ? ghostGapOwn : normalGapOwn
    }

    const valueOfGap = function (gap, explicitV, explicitText) {
      if (typeof explicitV === "number" && explicitV > 0) return explicitValueInfo(explicitV, explicitText)
      if (gap == null || gap <= 0) return { ...LEGAL_VALUES.find(l => l.v == 4) }
      return matchValue(4 / gap)
    }

    let actualValueInfo = valueOfGap(ownGap, cur.ghostValue, cur.ghostValueText)
    const ownCompositeInfo = (ownGap != null && ownGap > 0 && cur.ghostValue == null &&
      !isCanonicalStandardGap(ownGap, actualValueInfo)) ? compositeUnitInfo(ownGap) : null

    // 组色
    const colorInfo = (cur.hasGhost && !cur.hasNormal)
      ? (ghostColorMap.get(key) || Object.assign({}, UNKNOWN_VALUE, { label: actualValueInfo.label }))
      : (normalColorMap.get(key) || colorGroups[i].groupColor)

    const second = beatToSecond(cur.beatVal, segs)

    // 标签，标准音保留常规时值；非标准节奏显示与下一个音之间的实际间隔分数
    let beatLabel
    if (cur.ghostValue != null) {
      beatLabel = actualValueInfo.label
    } else if (ownGap == null || ownGap <= 0) {
      beatLabel = actualValueInfo.label
    } else {
      beatLabel = (isCanonicalStandardGap(ownGap, actualValueInfo) ||
        (alignNotes && isApproxValue(ownGap, actualValueInfo) && !ownCompositeInfo))
        ? actualValueInfo.label
        : formatBeatGapFraction(ownGap)
      if (ownGap > 1 + 1e-9 && actualValueInfo.v !== null && actualValueInfo.v <= 1) beatLabel = "1"
    }

    // 时值被对齐改过时附上原本的时值标签
    let origLabel = null
    if (alignNotes && origBeats && i < withBeat.length - 1) {
      const od = origBeats[i + 1] - origBeats[i]
      if (od > 0) {
        const omv = matchValue(4 / od)
        const origText = (od > 1 + 1e-9 && omv.v !== null && omv.v <= 1)
          ? "1"
          : ((omv && !omv.unknown && isCanonicalStandardGap(od, omv)) ? omv.label : formatBeatGapFraction(od))
        if (origText !== beatLabel) origLabel = origText
      }
    }

    // 复合细分用细分单位的组色；其余在「认了但超出取整上界」时退 unk-value
    const labelClass = ownCompositeInfo
      ? ownCompositeInfo.valueClass
      : ((ownGap != null && ownGap > 0 && cur.ghostValue == null &&
          !actualValueInfo.unknown && !isApproxValue(ownGap, actualValueInfo))
        ? "unk-value" : actualValueInfo.valueClass)

    notes.push({
      beatVal: cur.beatVal,
      second,
      origLabel,       // 拖动过的附上原时值
      colorInfo,
      actualValueInfo,
      beatLabel,
      labelClass,      // 无法断言成标准时值时用 unk-value
      column: cur.column,
      chordCount: cur.chordCount,  // 多押数量
      uid: cur.uid,                // 该点身份
      uids: cur.uids,              // 该点上全部音的身份
      userSet: !!cur.userSet,
      noteType: cur.noteType,      // 0 普通 / 2 drag
      hasDrag: cur.hasDrag,         // 同拍内是否含 drag
      hasHoldTail: cur.hasHoldTail, // 同拍内是否含 hold 尾
      hasGhost: !!cur.hasGhost,     // 含半透明音
      ghostOnly: !!cur.hasGhost && !cur.hasNormal,
      ghostValue: (typeof cur.ghostValue === "number") ? cur.ghostValue : null,
      ghostValueText: (typeof cur.ghostValueText === "string" && cur.ghostValueText) ? cur.ghostValueText : null,
      ghostLayer: (function () {
        if (!(cur.hasGhost && cur.hasNormal)) return null
        const gv = valueOfGap(ghostGapOwn, cur.ghostValue, cur.ghostValueText)
        let gl = null
        if (cur.ghostValue != null) gl = gv.label
        else if (ghostGapOwn == null || ghostGapOwn <= 0) gl = gv.label
        else {
          const ghostComposite = !isCanonicalStandardGap(ghostGapOwn, gv) ? compositeUnitInfo(ghostGapOwn) : null
          gl = (isCanonicalStandardGap(ghostGapOwn, gv) || (alignNotes && isApproxValue(ghostGapOwn, gv) && !ghostComposite))
            ? gv.label : formatBeatGapFraction(ghostGapOwn)
          if (ghostGapOwn > 1 + 1e-9 && gv.v !== null && gv.v <= 1) gl = "1"
        }
        return {
          colorInfo: ghostColorMap.get(key) || Object.assign({}, UNKNOWN_VALUE, { label: gv.label }),
          actualValueInfo: gv,
          beatLabel: gl
        }
      })()
    })
  }

  const totalBeats = withBeat.length ? withBeat[withBeat.length - 1].beatVal : 0
  const beatsPerBar = (opts && opts.beatsPerBar > 0) ? opts.beatsPerBar : 4
  const beatUnit = (opts && opts.beatUnit > 0) ? opts.beatUnit : 4
  const barBeats = beatsPerBar * 4 / beatUnit
  const endBar = withBeat.length ? Math.ceil(totalBeats / barBeats) : 0
  const chartEndBeat = (endBar + 4) * barBeats
  // 总时长按谱面结尾小节算
  const totalSeconds = withBeat.length ? beatToSecond(chartEndBeat, segs) : 0
  // 再加1拍余量：结尾小节线滚过判定环圆心后停下
  const playEndBeat = chartEndBeat + 1
  const playEndSeconds = withBeat.length ? beatToSecond(playEndBeat, segs) : 0

  return {
    format: adapter.name,
    meta: raw.meta || {},
    meters: Array.isArray(meters) ? meters : [],
    bpmSegments: segs,
    notes,
    totalBeats,
    beatsPerBar,
    beatUnit,
    barBeats,
    chartEndBeat,
    playEndBeat,
    totalSeconds,
    playEndSeconds,
    bgmOffsetSec,
    musicDelayedEntry: !!musicDelayedEntry,
    bpmFirst: time && time[0] ? time[0].bpm : 0,
    rawTapCount,
    taps: sorted
  }
}
