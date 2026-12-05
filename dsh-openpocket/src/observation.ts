// Frames and telemetry use the same monotonic epoch, including across remote adapters.
import type { VideoFrame } from './bridge.js'

export interface WatchOptions {
  threshold: number
  cooldownMs: number
  maxPerMinute: number
}
const defaults = { threshold: 0.12, cooldownMs: 4000, maxPerMinute: 6 }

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

  motion(active: boolean, atMs: number) {
    this.moving = active
    this.baseline = undefined
    this.recent = []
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
