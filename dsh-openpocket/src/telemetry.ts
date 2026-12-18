// DUML telemetry push decoders (04/05 attitude, 0D/02 battery, 02/80 camera status,
// 02/DC storage, 02/89 ActiveTrack) and parameter-query reply parsers.
import type { DumlFrame } from './duml.js'
import { captureModeCodeMap, isoCodeMap, isoMaxCodeMap, shutterSpeedValueMap } from './commands.js'
import type {
  CameraCaptureMode, CameraIso, CameraIsoMax, CameraShutterSpeed, GimbalLimitAxis, GimbalMode,
} from './commands.js'

const captureModeNames: Readonly<Record<number, CameraCaptureMode>> = Object.freeze(
  Object.fromEntries(Object.entries(captureModeCodeMap).map(([name, code]) => [code, name as CameraCaptureMode])),
)

export interface Attitude {
  pitchDeg: number
  rollDeg: number
  yawDeg: number
  yawRelativeDeg: number
  gimbalMode: GimbalMode
  blocked: boolean
  limit: boolean
  pitchLimit?: boolean
  rollLimit?: boolean
  yawLimit?: boolean
  motorReady: boolean
  resetting: boolean
  ctrlByte?: number
  flagsByte?: number
  payloadLen?: number
  i16At20Deg?: number
  raw24Hex?: string
}

export interface BatteryTelemetry {
  batteryPercent: number
  charging: boolean | null
  temperatureC: number | null
  overheat: boolean | null
  voltageMv: number | null
  currentMa: number | null
  payloadLen: number
  raw24Hex: string
}

export interface CameraStatusTelemetry {
  flags32: number
  recording: boolean
  playback: boolean
  captureMode: string | null
  captureModeCode: number | null
  payloadLen: number
  raw16Hex: string
}

export interface StorageTelemetry {
  sdPresent: boolean
  sdTotalMb: number | null
  sdFreeMb: number | null
  payloadLen: number
  raw24Hex: string
}

export function activeLimitAxes(
  attitude: Pick<Attitude, 'yawLimit' | 'pitchLimit' | 'rollLimit'>,
): GimbalLimitAxis[] {
  const axes: GimbalLimitAxis[] = []
  if (attitude.yawLimit) axes.push('yaw')
  if (attitude.pitchLimit) axes.push('pitch')
  if (attitude.rollLimit) axes.push('roll')
  return axes
}

interface TrackingTelemetry {
  active: boolean
  centerX: number
  centerY: number
  width: number
  height: number
  flagsByte: number
  payloadLen: number
  raw24Hex: string
}

function prefixHex(b: Uint8Array, maxLen: number): string {
  let out = ''
  const n = Math.min(maxLen, b.length)
  for (let i = 0; i < n; i++) out += b[i].toString(16).padStart(2, '0')
  return out
}

export function readAttitude(f: DumlFrame): Attitude | null {
  if (f.version !== 1 || f.sender !== 4 || f.receiver !== 2 || f.cmdSet !== 4 || f.cmdId !== 5 ||
      (f.flags & 0x80) !== 0 || f.payload.length < 12) return null
  const b = f.payload
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const modeBits = (b[6] >> 6) & 3
  const gimbalMode: GimbalMode = modeBits === 1 ? 'fpv' : modeBits === 2 ? 'follow' : 'lock'
  const pitchLimit = Boolean(b[10] & 1)
  const rollLimit = Boolean(b[10] & 2)
  const yawLimit = Boolean(b[10] & 4)
  return { pitchDeg: view.getInt16(0, true) / 10, rollDeg: view.getInt16(2, true) / 10,
    yawDeg: view.getInt16(4, true) / 10, yawRelativeDeg: view.getInt16(8, true) / 10,
    gimbalMode,
    motorReady: Boolean(b[6] & 2), resetting: Boolean(b[6] & 0x20),
    limit: pitchLimit || rollLimit || yawLimit, pitchLimit, rollLimit, yawLimit, blocked: Boolean(b[10] & 0x40),
    ctrlByte: b[6], flagsByte: b[10], payloadLen: b.length,
    ...(b.length >= 22 ? { i16At20Deg: view.getInt16(20, true) / 10 } : {}),
    raw24Hex: prefixHex(b, 24) }
}

/** Decode 0D/02 smart-battery push (sender=0x05): voltage mV@1, current mA@5, temp 0.1°C@17, percent@20. */
export function readBatteryTelemetry(f: DumlFrame): BatteryTelemetry | null {
  if (f.version !== 1 || f.sender !== 5 || f.receiver !== 2 || f.cmdSet !== 0x0d || f.cmdId !== 2 ||
      (f.flags & 0x80) !== 0 || f.payload.length < 21) return null
  const b = f.payload
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const pct = b[20]
  if (pct > 100) return null
  const voltageMv = view.getUint16(1, true)
  const currentMa = view.getInt32(5, true)
  const tempRaw = view.getInt16(17, true)
  // Osmo Pocket 3 reports 0.1°C (e.g. 345 => 34.5°C); legacy DJI smart batteries use 0.1K (e.g. 3076 => 34.5°C).
  const tempC = tempRaw > 2000 ? Math.round((tempRaw - 2731.5)) / 10 : Math.round(tempRaw) / 10
  const validTemp = Number.isFinite(tempC) && tempC >= -20 && tempC <= 110 ? tempC : null
  const validVoltage = voltageMv > 0 && voltageMv < 30000 ? voltageMv : null
  const validCurrent = Math.abs(currentMa) < 50000 ? currentMa : null
  // Live-verified on Pocket 3 (01.07.05.01): 0D/02 reports positive currentMa while charging
  // (e.g. +2252 mA on USB-C) and negative currentMa while discharging on battery.
  // At 99-100% on external USB power, trickle current can settle to 0 mA with high pack voltage (>= 4100 mV).
  const charging = validCurrent === null
    ? null
    : validCurrent > 0 || (validCurrent === 0 && pct >= 99 && validVoltage !== null && validVoltage >= 4100)
  return {
    batteryPercent: pct,
    charging,
    temperatureC: validTemp,
    overheat: validTemp === null ? null : validTemp >= 62,
    voltageMv: validVoltage,
    currentMa: validCurrent,
    payloadLen: b.length,
    raw24Hex: prefixHex(b, 24),
  }
}

/** Decode 02/80 unsolicited camera status push (sender=0x01): recording, playback bit30, captureMode@57. */
export function readCameraStatus(f: DumlFrame): CameraStatusTelemetry | null {
  if (f.version !== 1 || f.sender !== 1 || f.receiver !== 2 || f.cmdSet !== 2 || f.cmdId !== 0x80 ||
      (f.flags & 0x80) !== 0 || f.payload.length < 4) return null
  const b = f.payload
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const flags32 = view.getUint32(0, true)
  const recState = (b[0] >> 6) & 0x03
  const captureModeCode = b.length > 57 ? b[57] : null
  return {
    flags32,
    recording: recState === 2,
    playback: Boolean(flags32 & 0x4000_0000),
    captureMode: captureModeCode !== null && Object.hasOwn(captureModeNames, captureModeCode)
      ? captureModeNames[captureModeCode] : null,
    captureModeCode,
    payloadLen: b.length,
    raw16Hex: prefixHex(b, 16),
  }
}

/** Decode 02/DC microSD storage push (sender=0x01): total MB@6, free MB@10 (verified on Pocket 3 01.07.05.01). */
export function readStorageTelemetry(f: DumlFrame): StorageTelemetry | null {
  if (f.version !== 1 || f.sender !== 1 || f.receiver !== 2 || f.cmdSet !== 2 || f.cmdId !== 0xdc ||
      (f.flags & 0x80) !== 0 || f.payload.length < 4) return null
  const b = f.payload
  let sdTotalMb: number | null = null
  let sdFreeMb: number | null = null
  if (b.length >= 14) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
    const total = view.getUint32(6, true)
    const free = view.getUint32(10, true)
    if (total > 0 && total <= 4_194_304 && free <= total) {
      sdTotalMb = total
      sdFreeMb = free
    }
  }
  return {
    sdPresent: sdTotalMb !== null || b.some(byte => byte !== 0),
    sdTotalMb,
    sdFreeMb,
    payloadLen: b.length,
    raw24Hex: prefixHex(b, 24),
  }
}

/** Decode 02/89 live subject tracking box push (~30 Hz while locked, sender=0x01, 23 B: 4*f32 LE at offset 7). */
export function readTrackingTelemetry(f: DumlFrame): TrackingTelemetry | null {
  if (f.version !== 1 || f.sender !== 1 || f.receiver !== 2 || f.cmdSet !== 2 || f.cmdId !== 0x89 ||
      (f.flags & 0x80) !== 0) return null
  const b = f.payload
  if (b.length < 23) {
    return {
      active: false,
      centerX: 0,
      centerY: 0,
      width: 0,
      height: 0,
      flagsByte: b.length > 0 ? b[0] : 0,
      payloadLen: b.length,
      raw24Hex: prefixHex(b, 24),
    }
  }
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const cx = view.getFloat32(7, true)
  const cy = view.getFloat32(11, true)
  const w = view.getFloat32(15, true)
  const h = view.getFloat32(19, true)
  if (![cx, cy, w, h].every(Number.isFinite)) return null
  const clamp01 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000
  const active = w > 0.005 && h > 0.005 && w <= 1.05 && h <= 1.05 && cx >= -0.05 && cx <= 1.05 && cy >= -0.05 && cy <= 1.05
  return {
    active,
    centerX: active ? clamp01(cx) : 0,
    centerY: active ? clamp01(cy) : 0,
    width: active ? clamp01(w) : 0,
    height: active ? clamp01(h) : 0,
    flagsByte: b[0],
    payloadLen: b.length,
    raw24Hex: prefixHex(b, 24),
  }
}

/** Parse 02/A5 tracking poll reply (00 01 00 00 => locked, 00 00 00 00 => idle). */
export function parseTrackingPollReply(payload: Uint8Array): boolean | null {
  if (payload.length < 2 || payload[0] !== 0) return null
  return payload[1] !== 0
}

/** Parse 02/29 shutter speed GET reply: [status=00, ..., u16le(0x8000|denom or sec)]. */
export function parseShutterReply(payload: Uint8Array): CameraShutterSpeed | null {
  if (payload.length < 3 || payload[0] !== 0) return null
  // Common layouts: [00, lo, hi, ...] or [00, 01, lo, hi, ...]
  const candidates = payload.length >= 4
    ? [payload[1] | (payload[2] << 8), payload[2] | (payload[3] << 8)]
    : [payload[1] | (payload[2] << 8)]
  for (const val of candidates) {
    for (const [label, code] of Object.entries(shutterSpeedValueMap) as [CameraShutterSpeed, number][]) {
      if (code === val) return label
    }
  }
  return null
}

/** Parse 02/2B ISO GET reply: [status=00, isoCode]. */
export function parseIsoReply(payload: Uint8Array): CameraIso | null {
  if (payload.length < 2 || payload[0] !== 0) return null
  const code = payload[1]
  for (const [label, val] of Object.entries(isoCodeMap)) {
    if (val === code) return label === 'auto' ? 'auto' : (Number(label) as CameraIso)
  }
  return null
}

/** Parse 02/69 AE lock GET reply: [status=00, locked]. */
export function parseAeLockReply(payload: Uint8Array): boolean | null {
  if (payload.length < 2 || payload[0] !== 0) return null
  return payload[1] !== 0
}

/** Parse 02/8E keyed parameter GET reply: [status=00, op, count, pidLo, pidHi, len, value...]. */
function parseCameraParamReply(payload: Uint8Array, expectedPid: 0x000f | 0x003b): Uint8Array | null {
  if (payload.length < 6 || payload[0] !== 0) return null
  for (let i = 1; i <= payload.length - 4; i++) {
    const pid = payload[i] | (payload[i + 1] << 8)
    if (pid !== expectedPid) continue
    const len = payload[i + 2]
    if (len >= 1 && i + 3 + len <= payload.length) {
      return payload.subarray(i + 3, i + 3 + len)
    }
  }
  return null
}

export function parseIsoMaxReply(payload: Uint8Array): CameraIsoMax | null {
  const val = parseCameraParamReply(payload, 0x000f)
  if (!val || val.length < 1) return null
  for (const [label, code] of Object.entries(isoMaxCodeMap)) {
    if (code === val[0]) return Number(label) as CameraIsoMax
  }
  return null
}

export function parseProductShowcaseReply(payload: Uint8Array): boolean | null {
  const val = parseCameraParamReply(payload, 0x003b)
  if (!val || val.length < 1) return null
  return val[val.length - 1] !== 0
}
