import { motionLimits } from './commands.js'
import type { GimbalSettingsInput, PresetPose, PresetSlot } from './types.js'

export const presetSlots = Object.freeze(['A', 'B', 'C', 'D', 'E', 'F'] as const)
export type PresetPoses = Partial<Record<PresetSlot, PresetPose>>
export interface PresetStore {
  load(): Promise<PresetPoses>
  save(poses: PresetPoses, signal?: AbortSignal): Promise<void>
}
type Request = NonNullable<GimbalSettingsInput['preset']>

export function isPresetSlot(value: unknown): value is PresetSlot {
  return typeof value === 'string' && presetSlots.some(slot => slot === value)
}

// Count Unicode scalar values, not UTF-16 code units. Never truncate a lookup into a different name.
function cleanLabel(value: unknown, saving = false): string | undefined {
  if (typeof value !== 'string') return
  const label = (saving ? value.replace(/\p{Cc}/gu, '') : value).trim()
  if (!label || label.length > 64 || [...label].length > 32 || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(label)) return
  if (/\b(?:[a-f0-9]{2}[:-]){5}[a-f0-9]{2}\b|\b[a-f0-9]{12}\b|(?:password|ssid|token|secret)\s*[:=]/i.test(label)) return
  return label
}

export function parsePreset(value: unknown): Request | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => k !== 'action' && k !== 'slot' && k !== 'label')) return
  const { action, slot, label: raw } = value as Record<string, unknown>
  const label = cleanLabel(raw, action === 'save')
  if (raw !== undefined && !label) return
  if (slot !== undefined && !isPresetSlot(slot)) return
  if (action === 'save') {
    if (!slot || (isPresetSlot(label) && slot !== label)) return
    return { action, slot, ...(label ? { label } : {}) }
  }
  if (action !== 'goto' && action !== 'clear') return
  if (slot) return { action, slot, ...(label ? { label } : {}) }
  if (label) return { action, label }
}

export function parsePresetPath(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) return
  const refs: string[] = []
  for (const value of raw) {
    const ref = cleanLabel(value)
    if (!ref) return
    refs.push(ref)
  }
  return refs
}

export function resolvePreset(poses: ReadonlyMap<PresetSlot, PresetPose>, ref: Request): PresetSlot {
  const named = ref.label && presetSlots.find(slot => poses.get(slot)?.label === ref.label)
  if (ref.action === 'save') {
    if (named && named !== ref.slot) throw Error('机位名称已在使用，请换一个名称。')
    return ref.slot
  }
  if (ref.label && (!named || (ref.slot && named !== ref.slot))) throw Error('未找到该机位名称，或名称与槽位不一致。')
  const slot = ref.slot ?? named
  if (!slot) throw Error('请指定机位槽位或名称。')
  return slot
}

// Whitelist individual fields on both sides of the storage boundary.
export function cleanPresetPoses(raw: unknown): PresetPoses {
  const out: PresetPoses = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const names = new Set<string>()
  for (const slot of presetSlots) {
    if (!Object.hasOwn(raw, slot)) continue
    const row = (raw as PresetPoses)[slot]
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const { yawRelativeDeg, pitchDeg, rollDeg, savedAt } = row
    if (![yawRelativeDeg, pitchDeg, rollDeg].every(Number.isFinite) ||
        yawRelativeDeg < motionLimits.minTargetYawDeg || yawRelativeDeg > motionLimits.maxTargetYawDeg ||
        pitchDeg < motionLimits.minTargetPitchDeg || pitchDeg > motionLimits.maxTargetPitchDeg ||
        Math.abs(rollDeg) > motionLimits.maxTargetRollDeg) continue
    const pose: PresetPose = { yawRelativeDeg, pitchDeg, rollDeg }
    const label = cleanLabel(row.label, true)
    if (label && (!isPresetSlot(label) || label === slot) && !names.has(label)) {
      pose.label = label
      names.add(label)
    }
    if (typeof savedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(savedAt) &&
        Number.isFinite(Date.parse(savedAt))) pose.savedAt = new Date(savedAt).toISOString()
    out[slot] = pose
  }
  return out
}
