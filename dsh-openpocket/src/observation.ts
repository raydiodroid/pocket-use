// Frames and telemetry use the same monotonic epoch, including across remote adapters.
import type { VideoFrame } from './bridge.js'

export interface WatchOptions {
  threshold: number
  cooldownMs: number
  maxPerMinute: number
}
const defaults = { threshold: 0.12, cooldownMs: 4000, maxPerMinute: 6 }

export interface FrameDiffHotspot {
  x: number
  y: number
  width: number
  height: number
}

export interface FrameDiffMetrics {
  changed: boolean
  threshold: number
  globalLumaShift: number
  localMotionScore: number
  maxCellDelta: number
  changedCellRatio: number
  hotspot: FrameDiffHotspot | null
  gridCols: number
  gridRows: number
}

function inferGridDimensions(length: number): [number, number] {
  if (length === 144) return [16, 9]
  let bestCols = length, bestRows = 1, bestScore = Infinity
  for (let rows = 2; rows * rows <= length; rows++) {
    if (length % rows !== 0) continue
    const cols = length / rows
    const score = Math.abs(cols / rows - 16 / 9)
    if (score < bestScore) { bestScore = score; bestCols = cols; bestRows = rows }
  }
  return [bestCols, bestRows]
}

/** Zero-mean exposure-compensated frame difference on a compact luma grid (default 16×9 = 144 bytes).
 * Rejects uniform auto-exposure/lighting shifts while pinpointing localized subject motion as a normalized ROI. */
export function compareLumaGrids(
  baseline: Uint8Array,
  current: Uint8Array,
  threshold = 0.08,
): FrameDiffMetrics {
  if (!baseline.length || baseline.length !== current.length || baseline.length > 4096) {
    throw new Error('Incompatible luma grids for frame comparison.')
  }
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error('Expected frame comparison threshold in (0, 1].')
  }
  const n = baseline.length
  const [cols, rows] = inferGridDimensions(n)
  let sumSigned = 0
  for (let i = 0; i < n; i++) sumSigned += current[i] - baseline[i]
  const meanDiff = sumSigned / n

  const cellCutoff = Math.max(0.06, threshold * 1.25)
  let sumLocal = 0
  let maxCell = 0
  let changedCells = 0
  let minCol = cols, maxCol = -1, minRow = rows, maxRow = -1

  for (let i = 0; i < n; i++) {
    const localDelta = Math.abs((current[i] - baseline[i]) - meanDiff) / 255
    sumLocal += localDelta
    if (localDelta > maxCell) maxCell = localDelta
    if (localDelta >= cellCutoff) {
      changedCells++
      const r = Math.floor(i / cols)
      const c = i - r * cols
      if (c < minCol) minCol = c
      if (c > maxCol) maxCol = c
      if (r < minRow) minRow = r
      if (r > maxRow) maxRow = r
    }
  }

  const r4 = (v: number) => Math.round(v * 10000) / 10000
  const localMotionScore = r4(sumLocal / n)
  const maxCellDelta = r4(maxCell)
  const changedCellRatio = r4(changedCells / n)
  const globalLumaShift = r4(meanDiff / 255)

  let hotspot: FrameDiffHotspot | null = null
  if (changedCells > 0) {
    const x = r4(minCol / cols)
    const y = r4(minRow / rows)
    const width = r4(Math.min(1 - x, Math.max(0.05, (maxCol - minCol + 1) / cols)))
    const height = r4(Math.min(1 - y, Math.max(0.05, (maxRow - minRow + 1) / rows)))
    hotspot = { x, y, width, height }
  }

  const changed = localMotionScore >= threshold
    || (changedCellRatio >= 0.04 && maxCellDelta >= Math.max(0.14, threshold * 1.8))

  return {
    changed,
    threshold: r4(threshold),
    globalLumaShift,
    localMotionScore,
    maxCellDelta,
    changedCellRatio,
    hotspot,
    gridCols: cols,
    gridRows: rows,
  }
}

export class ObservationGate {
  private options: WatchOptions
  private epoch: string
  private enabled = false
  private moving = false
  private afterSettle = -Infinity
  private baseline?: Uint8Array
  private recent: VideoFrame[] = []
  private wakes: number[] = []
  private turns = 0
  private lastFrameMs = -Infinity
  private serial = 0
  private pending: number | null = null
  private quietCount = 0

  constructor(epoch: string, options: Partial<WatchOptions> = {}) {
    this.epoch = epoch
    this.options = { ...defaults }
    this.configure(options)
  }

  configure(options: Partial<WatchOptions> = {}) {
    const next: WatchOptions = {
      threshold: options.threshold ?? this.options.threshold,
      cooldownMs: options.cooldownMs ?? this.options.cooldownMs,
      maxPerMinute: options.maxPerMinute ?? this.options.maxPerMinute,
    }
    const { threshold, cooldownMs, maxPerMinute } = next
    if (!(threshold > 0 && threshold <= 1) || !Number.isFinite(cooldownMs) || cooldownMs < 0
      || !Number.isInteger(maxPerMinute) || maxPerMinute < 1) throw new Error('Invalid observation settings.')
    this.options = next
  }

  getOptions(): WatchOptions { return { ...this.options } }

  enable(on: boolean) {
    this.enabled = on
    this.baseline = undefined
    this.recent = []
    this.pending = null
    this.turns = 0
  }

  resetScene() {
    this.baseline = undefined
    this.recent = []
  }

  motion(active: boolean, atMs: number) {
    this.moving = active
    this.resetScene()
    if (!active) this.afterSettle = atMs
  }

  history(): readonly VideoFrame[] { return this.recent.slice() }

  // A quiet interval suppresses wakes while still advancing the visual baseline.
  sample(frame: VideoFrame, quiet = false): number | null {
    const grid = frame.lumaGrid
    const time = frame.received.atMs
    if (!this.enabled || this.moving || !grid?.length || grid.length > 4096
      || frame.received.epoch !== this.epoch || !Number.isFinite(time) || time <= this.lastFrameMs
      || (Number.isFinite(this.afterSettle) && (frame.captureEarliestMs === null
          || !Number.isFinite(frame.captureEarliestMs) || frame.captureEarliestMs <= this.afterSettle
          || frame.captureEarliestMs > time))) return null
    this.lastFrameMs = time
    if (!this.baseline || this.baseline.length !== grid.length) {
      this.baseline = grid.slice()
      this.recent = [frame]
      return null
    }
    let delta = 0
    for (let i = 0; i < grid.length; i++) delta += Math.abs(grid[i] - this.baseline[i])
    // Compare to last selected scene so slow changes accumulate.
    if (delta / (255 * grid.length) < this.options.threshold) return null
    this.baseline = grid.slice()
    this.recent.push(frame)
    if (this.recent.length > 8) this.recent.shift()
    this.wakes = this.wakes.filter(at => time - at < 60_000)
    const last = this.wakes.at(-1) ?? -Infinity
    if (quiet || this.pending !== null || time - last < this.options.cooldownMs
      || this.wakes.length >= this.options.maxPerMinute) return null
    this.wakes.push(time)
    this.turns = 0
    this.pending = ++this.serial
    return this.pending
  }

  reserveTurn(ticket: number) {
    if (!this.enabled || this.pending !== ticket || this.turns >= 3) return false
    this.turns++
    return true
  }

  finish(ticket: number, decision: 'SPOKE' | 'NO_OP' | 'FAILED') {
    if (this.pending !== ticket) return null
    this.pending = null
    if (decision === 'NO_OP') {
      this.quietCount++
      return { kind: 'tombstone' as const, count: this.quietCount }
    }
    this.quietCount = 0
    return null
  }
}
