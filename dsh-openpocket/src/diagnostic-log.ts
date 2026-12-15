// Bounded, zero-secret runtime diagnostics for OpenPocket.
import { version, buildId } from './release.js'

export type DiagnosticLevel = 'info' | 'warn' | 'error'
export type DiagnosticCategory =
  | 'runtime' | 'wifi' | 'keychain' | 'ble' | 'duml' | 'rtmp' | 'media' | 'sta' | 'gimbal' | 'session'
  | 'telemetry' | 'lifecycle'

export type SafeFieldValue = string | number | boolean
export interface DiagnosticRuntime {
  readonly version: string
  readonly buildTag: string
  readonly pid: number | null
  readonly startedAt: string
  readonly helperReady?: boolean
  readonly helperMtime?: string | null
}
export interface DiagnosticEntry {
  readonly seq: number
  readonly at: string
  readonly level: DiagnosticLevel
  readonly category: DiagnosticCategory
  readonly event: string
  readonly fields?: Readonly<Record<string, SafeFieldValue>>
}
export interface DiagnosticMeta {
  readonly revision: number
  readonly count: number
  readonly runtime: DiagnosticRuntime
}
export interface DiagnosticSnapshot extends DiagnosticMeta {
  readonly entries: readonly DiagnosticEntry[]
  readonly text: string
}
export interface DiagnosticRecord {
  level: DiagnosticLevel
  category: DiagnosticCategory
  event: string
  fields?: Record<string, unknown>
}

const maxEntries = 250
const maxFields = 16
const maxStringLen = 120
const validKey = /^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/
const forbiddenKey = /^(?:ssid|password|pass|pwd|secret|token|cookie|authorization|auth|credential|credentials|useKeychainPassword|stdout|stderr|url|path|helperPath|addressPath|provider|model|ssidBytes|pwdBytes|valueBytes|localAddress|publisher|deviceId|sessionId|interface)$/i
const forbiddenValue = /\/(?:p|d)\/[a-f0-9]{16,}|Bearer\s+\S+|\/usr\/bin\/security|useKeychainPassword|security\s+find-generic-password|(?:^|\D)(?:\d{1,3}\.){3}\d{1,3}(?!\d)|\/(?:Users|home)\//i

function cleanString(value: string, limit = maxStringLen): string | undefined {
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim()
  if (!cleaned || forbiddenValue.test(cleaned)) return undefined
  return cleaned.length > limit ? cleaned.slice(0, limit - 1) + '…' : cleaned
}

function sanitizeFields(raw?: Record<string, unknown>, event?: string): Readonly<Record<string, SafeFieldValue>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, SafeFieldValue> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= maxFields) break
    if (!validKey.test(key) || forbiddenKey.test(key)) continue
    if (raw.cmd === '07/47' && ['bytes','frameBytes','payloadBytes'].includes(key)) continue
    if (event === 'ble.write' && (key === 'bytes' || key === 'chunks')) continue
    if (typeof value === 'boolean') {
      out[key] = value
      count++
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = Number.isInteger(value) ? value : Math.round(value * 100) / 100
      count++
    } else if (typeof value === 'string') {
      const safe = cleanString(value)
      if (safe !== undefined) {
        out[key] = safe
        count++
      }
    }
  }
  return count ? Object.freeze(out) : undefined
}

function sanitizeRuntime(base: DiagnosticRuntime, patch: Partial<DiagnosticRuntime>): DiagnosticRuntime {
  const version = typeof patch.version === 'string' ? cleanString(patch.version, 32) ?? base.version : base.version
  const buildTag = typeof patch.buildTag === 'string' ? cleanString(patch.buildTag, 48) ?? base.buildTag : base.buildTag
  const pid = patch.pid === null ? null
    : typeof patch.pid === 'number' && Number.isSafeInteger(patch.pid) && patch.pid > 0 ? patch.pid : base.pid
  const startedAt = typeof patch.startedAt === 'string' ? cleanString(patch.startedAt, 40) ?? base.startedAt : base.startedAt
  const helperReady = typeof patch.helperReady === 'boolean' ? patch.helperReady : base.helperReady
  const helperMtime = patch.helperMtime === null ? null
    : typeof patch.helperMtime === 'string' ? cleanString(patch.helperMtime, 40) ?? base.helperMtime : base.helperMtime
  return Object.freeze({
    version, buildTag, pid, startedAt,
    ...(helperReady === undefined ? {} : { helperReady }),
    ...(helperMtime === undefined ? {} : { helperMtime }),
  })
}

export function formatTimeShort(iso: string): string {
  const match = /T(\d{2}:\d{2}:\d{2}(?:\.\d{3})?)/.exec(iso)
  return match ? match[1] : iso
}

export function formatEntryLine(entry: DiagnosticEntry): string {
  const time = formatTimeShort(entry.at)
  const level = entry.level.toUpperCase().padEnd(5, ' ')
  const head = `[${time}] [${level.trim()}] [${entry.category}] ${entry.event}`
  if (!entry.fields) return head
  const parts = Object.entries(entry.fields).map(([k, v]) => `${k}=${v}`)
  return parts.length ? head + ' ' + parts.join(' ') : head
}

export function formatDiagnosticsText(runtime: DiagnosticRuntime, entries: readonly DiagnosticEntry[]): string {
  const helper = runtime.helperReady === undefined ? 'unknown'
    : runtime.helperReady ? 'ready' + (runtime.helperMtime ? '@' + runtime.helperMtime : '') : 'missing'
  const header = `# OpenPocket Diagnostics | v${runtime.version} | build=${runtime.buildTag} | pid=${runtime.pid ?? 'n/a'} | started=${runtime.startedAt} | helper=${helper}`
  if (!entries.length) return header + '\n(暂无诊断事件)'
  return header + '\n' + entries.map(formatEntryLine).join('\n')
}

type RecordListener = ((entry?: DiagnosticEntry) => void) & { clear?(): Promise<void> }

export function createDiagnosticLog(initial?: Partial<DiagnosticRuntime>) {
  const proc = (globalThis as { process?: { pid?: number } }).process
  let runtime: DiagnosticRuntime = sanitizeRuntime({
    version,
    buildTag: buildId,
    pid: typeof proc?.pid === 'number' && Number.isSafeInteger(proc.pid) ? proc.pid : null,
    startedAt: new Date().toISOString(),
  }, initial ?? {})
  const entries: DiagnosticEntry[] = []
  const listeners = new Set<RecordListener>()
  let seq = 0
  let revision = 0

  function notify(entry?: DiagnosticEntry) {
    revision++
    for (const fn of [...listeners]) {
      try { fn(entry) } catch { /* Diagnostic observers never interrupt control flows. */ }
    }
  }

  return {
    record(level: DiagnosticLevel, category: DiagnosticCategory, event: string, fields?: Record<string, unknown>): DiagnosticEntry {
      const safeEvent = cleanString(event, 48) ?? 'event'
      const safeFields = sanitizeFields(fields, safeEvent)
      const entry: DiagnosticEntry = Object.freeze({
        seq: ++seq,
        at: new Date().toISOString(),
        level,
        category,
        event: safeEvent,
        ...(safeFields ? { fields: safeFields } : {}),
      })
      if (entries.length >= maxEntries) entries.shift()
      entries.push(entry)
      notify(entry)
      return entry
    },
    trace(item: DiagnosticRecord): DiagnosticEntry {
      return this.record(item.level, item.category, item.event, item.fields)
    },
    setRuntime(patch: Partial<DiagnosticRuntime>) {
      runtime = sanitizeRuntime(runtime, patch)
      notify()
    },
    async clear() {
      entries.length = 0
      const pending = [...listeners].map(async listener => listener.clear?.())
      notify()
      await Promise.all(pending)
    },
    meta(): DiagnosticMeta {
      return { revision, count: entries.length, runtime }
    },
    snapshot(): DiagnosticSnapshot {
      const copy = entries.slice()
      return {
        revision,
        count: copy.length,
        runtime,
        entries: copy,
        text: formatDiagnosticsText(runtime, copy),
      }
    },
    onRecord(fn: RecordListener) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}

export type DiagnosticLog = ReturnType<typeof createDiagnosticLog>
