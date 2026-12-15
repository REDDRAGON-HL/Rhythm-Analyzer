/* =========================================================
   In Falsus 谱面格式支持（infalsus.js）
   支持：手动导出的 ICP1 JSON、标准 SPC JSON、明文 SPC V0 文本（.spc）
   网格轴 = type 1（BPM）+ type 2（track speed / BPM 过渡）；拍值由 timeMs 反算
   拍号 = type 1 载荷 2（标准 JSON 为 speed），输出 meters
   noteType：tap / flick / skynote → 0；hold → 头 0 + 尾 2；field → 头 1 + 尾 2
   ========================================================= */

const IF_DENOM = 96
const IF_QUANTA = [96, 48, 24, 12, 6]
function ifQuantumForBpm(bpm) {
  for (const q of IF_QUANTA) if (0.5 / q >= bpm / 60000) return q
  return IF_QUANTA[IF_QUANTA.length - 1]
}
function ifSnapBeat(v, q) { return Math.round(v * q) / q }

function ifBuildTimeline(headBpm, speedEvs, hasTrackSpeed) {
  const evs = (Array.isArray(speedEvs) ? speedEvs.slice() : [])
    .filter(e => e && typeof e.ms === "number" && e.bpm > 0)
    .sort((a, b) => a.ms - b.ms)
  const segs = [{ ms: 0, bpm: headBpm, beat: 0 }]
  for (const e of evs) {
    const last = segs[segs.length - 1]
    if (e.ms <= last.ms) { last.bpm = e.bpm; continue }
    segs.push({ ms: e.ms, bpm: e.bpm, beat: 0 })
  }
  const hasBpmChange = segs.some((s, i) => i > 0 && Math.abs(s.bpm - segs[i - 1].bpm) > 1e-9)
  for (let i = 1; i < segs.length; i++) {
    const rawStep = (segs[i].ms - segs[i - 1].ms) * segs[i - 1].bpm / 60000
    const step = hasTrackSpeed ? Math.max(0.25, Math.round(rawStep / 0.25) * 0.25) : rawStep
    const nb = segs[i - 1].beat + step
    segs[i].beat = (hasBpmChange && !hasTrackSpeed) ? ifSnapBeat(nb, ifQuantumForBpm(segs[i].bpm)) : nb
  }
  const time = segs.map(s => {
    const total = Math.round(s.beat * IF_DENOM)
    return { beat: [Math.floor(total / IF_DENOM), total % IF_DENOM, IF_DENOM], bpm: s.bpm }
  })
  const segAtMs = ms => {
    let lo = 0, hi = segs.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (segs[mid].ms <= ms) lo = mid
      else hi = mid - 1
    }
    return segs[lo]
  }
  const beatAtMs = ms => {
    const s = segAtMs(ms)
    return s.beat + (ms - s.ms) * s.bpm / 60000
  }
  const quantumAtMs = ms => ifQuantumForBpm(segAtMs(ms).bpm)
  return { time, beatAtMs, quantumAtMs, hasBpmChange }
}

function ifBuildMeters(meterEvs, beatAtMs, quantumAtMs) {
  const meters = []
  for (const m of meterEvs) {
    if (!m || typeof m.ms !== "number" || !(m.num > 0)) continue
    const beat = ifSnapBeat(beatAtMs(m.ms), quantumAtMs(m.ms))
    const last = meters[meters.length - 1]
    if (last && Math.abs(last.beat - beat) < 1e-9) { last.num = m.num; continue }  // 同一拍：取最后一个
    meters.push({ beat: beat, num: m.num, den: 4 })
  }
  return meters
}

function ifMarkFieldChainInner(taps, fieldSegs) {
  for (let i = 0; i < fieldSegs.length; i++) {
    const cur = fieldSegs[i], prev = fieldSegs[i - 1], next = fieldSegs[i + 1]
    const sameAsPrev = !!(prev && prev.line === cur.line)
    const sameAsNext = !!(next && next.line === cur.line)
    if (!sameAsPrev && !sameAsNext) continue          // 单段线：不动
    if (sameAsPrev) taps[cur.headIdx].chainInner = true
    if (cur.tailIdx != null) taps[cur.tailIdx].chainInner = true
  }
}

function ifColumnFromFractions(n) {
  if (n.type !== 1 && n.type !== 2) return undefined
  const f = Array.isArray(n.fractions) ? n.fractions[0] : null
  if (!Array.isArray(f) || !(f[1] > 0)) return undefined
  const lane = Math.round(f[0] / f[1] * 4)
  return (lane >= 0 && lane <= 5) ? lane : undefined
}

registerChartAdapter(
  "infalsus",
  raw => !!raw && typeof raw === "object" && raw.format === "ICP1" && Array.isArray(raw.notes),
  function (raw) {
    const TYPE_TAP = 0
    const TYPE_DRAG = 1
    const TYPE_HOLD_TAIL = 2

    const standard = !raw.notes.some(n => n && typeof n.lane === "number")

    const headBpm = (typeof raw.bpm == "number" && raw.bpm > 0) ? raw.bpm : 120

    const speedEvs = []
    let hasTrackSpeed = false
    for (const e of (Array.isArray(raw.events) ? raw.events : [])) {
      if (!e || typeof e.timeMs != "number") continue
      if (e.type === 1 && typeof e.bpm == "number" && e.bpm > 0) speedEvs.push({ ms: e.timeMs, bpm: e.bpm })
      else if (e.type === 2) {
        if (typeof e.gridSpeed == "number" && e.gridSpeed > 0) {
          speedEvs.push({ ms: e.timeMs, bpm: e.gridSpeed }); hasTrackSpeed = true
        }
        else if (typeof e.bpm == "number" && e.bpm > 0) speedEvs.push({ ms: e.timeMs, bpm: e.bpm })
      }
    }
    const timeline = ifBuildTimeline(headBpm, speedEvs, hasTrackSpeed)
    const time = timeline.time
    const beatAtMs = timeline.beatAtMs
    const quantumAtMs = timeline.quantumAtMs
    const hasBpmChange = timeline.hasBpmChange

    const pickBeat = (ms, jsonBeat) => {
      if (typeof ms != "number") return jsonBeat
      const grid = beatAtMs(ms)
      if (hasBpmChange && !hasTrackSpeed) return grid
      return (typeof jsonBeat == "number" && Math.abs(grid - jsonBeat) < 0.01) ? jsonBeat : grid
    }

    const meterEvs = []
    if (standard && typeof raw.meter == "number" && raw.meter > 0) meterEvs.push({ ms: 0, num: raw.meter })
    for (const e of (Array.isArray(raw.events) ? raw.events : [])) {
      if (!e || e.type !== 1 || typeof e.timeMs != "number") continue
      const num = (typeof e.meter == "number" && e.meter > 0) ? e.meter
        : (typeof e.speed == "number" && e.speed > 0) ? e.speed : null
      if (num != null) meterEvs.push({ ms: e.timeMs, num: num })
    }
    meterEvs.sort((a, b) => a.ms - b.ms)
    const meters = ifBuildMeters(meterEvs, beatAtMs, quantumAtMs)

    const taps = []
    const fieldSegs = []
    for (const n of raw.notes) {
      if (!n) continue
      if (standard) {
        if (n.type === 3) continue
        const flags = (typeof n.flags == "number") ? n.flags : 0
        if (n.type === 1 && (flags & 0x8000)) continue
        if (n.type === 5 && (flags & (0x8000 | 0x1000))) continue
      }
      const col = (typeof n.lane == "number") ? n.lane : ifColumnFromFractions(n)
      const b0raw = pickBeat(n.timeMs, n.beat)
      if (typeof b0raw != "number") continue
      const q = (typeof n.timeMs == "number") ? quantumAtMs(n.timeMs) : IF_DENOM
      const b0 = ifSnapBeat(b0raw, q)
      const b1raw = pickBeat(n.endMs, n.endBeat)
      const b1 = (typeof b1raw == "number") ? ifSnapBeat(b1raw, q) : null
      const hasTail = b1 !== null && b1 > b0
      if (n.type === 5) {
        const headIdx = taps.length
        taps.push({ beatVal: b0, column: col, noteType: TYPE_DRAG, chainId: n.line })
        const tailIdx = hasTail ? taps.length : null
        if (hasTail) taps.push({ beatVal: b1, column: col, noteType: TYPE_HOLD_TAIL, chainId: n.line })
        fieldSegs.push({ line: n.line, headIdx: headIdx, tailIdx: tailIdx })
      } else if (n.type === 2) {
        taps.push({ beatVal: b0, column: col, noteType: TYPE_TAP })
        if (hasTail) taps.push({ beatVal: b1, column: col, noteType: TYPE_HOLD_TAIL })
      } else {
        taps.push({ beatVal: b0, column: col, noteType: TYPE_TAP })
      }
    }
    ifMarkFieldChainInner(taps, fieldSegs)

    return { time, taps, meters, bgmOffsetSec: 0 }
  }
)

registerChartAdapter(
  "infalsus-text",
  raw => {
    if (typeof raw !== "string") return false
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith("#") || t.startsWith("//")) continue
      return /^chart\s*\(/i.test(t)
    }
    return false
  },
  function (text) {
    const TYPE_TAP = 0
    const TYPE_DRAG = 1
    const TYPE_HOLD_TAIL = 2

    const head = { bpm: 120, meter: 4 }
    const speedEvs = []
    const meterEvs = []
    const rawNotes = []
    const noinputGroups = new Set()
    let currentGroup = 0
    let nextAutoGroup = 0
    let lastV1End = null, lastV1Group = null

    const num = (args, i) => {
      const v = Number(args[i])
      return Number.isFinite(v) ? v : 0
    }

    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim()
      if (!line || line.startsWith("#") || line.startsWith("//")) continue
      const commentAt = line.indexOf("//")
      if (commentAt >= 0) line = line.slice(0, commentAt).trim()
      if (!line) continue
      if (line === "}") { currentGroup = 0; continue }
      const m = line.match(/^([A-Za-z_]\w*)\s*\(([^)]*)\)/)
      if (!m) continue
      const name = m[1].toLowerCase()
      const args = m[2].split(",").map(s => s.trim()).filter(s => s !== "")

      switch (name) {
        case "chart":
          if (num(args, 0) > 0) head.bpm = num(args, 0)
          if (num(args, 1) > 0) head.meter = num(args, 1)
          break

        case "tap":
          rawNotes.push({ kind: "tap", t: Math.round(num(args, 0)), lane: Math.round(num(args, 2)) })
          break

        case "bomb":
          break

        case "hold":
          rawNotes.push({
            kind: "hold", t: Math.round(num(args, 0)),
            end: Math.round(num(args, 0) + num(args, 3)), lane: Math.round(num(args, 1))
          })
          break

        case "flick":
          rawNotes.push({ kind: "tap", t: Math.round(num(args, 0)), lane: null })
          break

        case "skyarea": {
          const t = Math.round(num(args, 0))
          const end = t + Math.round(num(args, 9))
          let group
          if (args.length >= 11) {
            group = Math.round(num(args, 10))
            nextAutoGroup = Math.max(nextAutoGroup, group + 1)
          } else if (args.length === 10) {
            if (lastV1End != null && Math.abs(t - lastV1End) <= 2) group = lastV1Group
            else { group = nextAutoGroup; nextAutoGroup += 1 }
            lastV1End = end
            lastV1Group = group
          } else break
          rawNotes.push({ kind: "field", t: t, end: end, group: group })
          break
        }

        case "skynote": {
          const den = num(args, 2) || 1
          let lane = Math.round(num(args, 1) / den * 4)
          lane = Math.max(1, Math.min(4, lane))
          rawNotes.push({ kind: "tap", t: Math.round(num(args, 0)), lane: lane })
          break
        }

        case "bpm": {
          if (currentGroup !== 0) break
          const t = Math.round(num(args, 0))
          const b = num(args, 1)
          if (!(b > 0)) break
          speedEvs.push({ ms: t, bpm: b })
          const beats = args.length > 2 ? num(args, 2) : 4
          const mode = args.length > 3 ? num(args, 3) : 0
          if (mode === 0 && beats > 0) meterEvs.push({ ms: t, num: beats })
          break
        }

        case "track":
          break

        case "noinput":
          noinputGroups.add(Math.round(num(args, 0)))
          break

        case "timinggroup": {
          const first = args[0] || ""
          if (!first) currentGroup = 0
          else {
            const g = Math.round(Number(first))
            currentGroup = Number.isFinite(g) ? g : 0
            const opt = (args[1] || "").replace(/\s/g, "").toLowerCase()
            if (opt === "noinput=true") noinputGroups.add(currentGroup)
          }
          break
        }

        default:
          break
      }
    }

    meterEvs.unshift({ ms: 0, num: head.meter })
    meterEvs.sort((a, b) => a.ms - b.ms)

    const timeline = ifBuildTimeline(head.bpm, speedEvs, false)
    const time = timeline.time
    const beatAtMs = timeline.beatAtMs
    const quantumAtMs = timeline.quantumAtMs
    const meters = ifBuildMeters(meterEvs, beatAtMs, quantumAtMs)

    const keptNotes = rawNotes.filter(rn => !(rn.kind === "field" && noinputGroups.has(rn.group)))
    keptNotes.sort((a, b) => a.t - b.t)

    const taps = []
    const fieldSegs = []
    for (const rn of keptNotes) {
      const q = quantumAtMs(rn.t)
      const b0 = ifSnapBeat(beatAtMs(rn.t), q)
      if (rn.kind === "tap") {
        taps.push({ beatVal: b0, column: (rn.lane == null ? undefined : rn.lane), noteType: TYPE_TAP })
        continue
      }
      const b1 = (typeof rn.end == "number") ? ifSnapBeat(beatAtMs(rn.end), q) : null
      const hasTail = b1 !== null && b1 > b0
      if (rn.kind === "hold") {
        taps.push({ beatVal: b0, column: rn.lane, noteType: TYPE_TAP })
        if (hasTail) taps.push({ beatVal: b1, column: rn.lane, noteType: TYPE_HOLD_TAIL })
      } else if (rn.kind === "field") {
        const headIdx = taps.length
        taps.push({ beatVal: b0, column: undefined, noteType: TYPE_DRAG, chainId: rn.group })
        const tailIdx = hasTail ? taps.length : null
        if (hasTail) taps.push({ beatVal: b1, column: undefined, noteType: TYPE_HOLD_TAIL, chainId: rn.group })
        fieldSegs.push({ line: rn.group, headIdx: headIdx, tailIdx: tailIdx })
      }
    }
    ifMarkFieldChainInner(taps, fieldSegs)

    return { time, taps, meters, bgmOffsetSec: 0 }
  }
)
