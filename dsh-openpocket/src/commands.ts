import { encodeDuml } from './duml.js'
import type { DumlFrame } from './duml.js'

export const motionLimits = Object.freeze({
  yawStepDeg: 15, pitchStepDeg: 10, degreesPerSecond: 10,
  minDegreesPerSecond: 5, maxDegreesPerSecond: 90,
  defaultRotationSpeedDegPerSec: 30, manualDegreesPerSecond: 30,
  minDurationTicks: 2, minIntervalMs: 1000,
  telemetryAgeMs: 500, timeoutMs: 5000, dwellMs: 200, jitterDeg: 0.6,
})

export type GimbalRotationPreset = 'slow' | 'normal' | 'fast' | 'turbo'
export const gimbalRotationPresets: Readonly<Record<GimbalRotationPreset, number>> = Object.freeze({
  slow: 10, normal: 30, fast: 60, turbo: 90,
})

export function validateRotationSpeed(value: unknown, label = 'rotationSpeedDegPerSec'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected finite ${label} in [${motionLimits.minDegreesPerSecond}, ${motionLimits.maxDegreesPerSecond}] deg/s.`)
  }
  if (value < motionLimits.minDegreesPerSecond || value > motionLimits.maxDegreesPerSecond) {
    throw new Error(`${label} must be between ${motionLimits.minDegreesPerSecond} and ${motionLimits.maxDegreesPerSecond} deg/s (got ${value}).`)
  }
  return Math.round(value * 10) / 10
}

export function resolveRotationSpeedInput(
  speedDps: unknown, preset: unknown,
  speedLabel = 'speed_deg_per_sec', presetLabel = 'speed_preset',
): number | undefined {
  if (speedDps !== undefined && preset !== undefined) {
    throw new Error(`Specify either ${speedLabel} or ${presetLabel}, not both.`)
  }
  if (preset !== undefined) {
    if (typeof preset !== 'string' || !Object.hasOwn(gimbalRotationPresets, preset)) {
      throw new Error(`Invalid ${presetLabel}: expected slow (10), normal (30), fast (60), or turbo (90) deg/s.`)
    }
    return gimbalRotationPresets[preset as GimbalRotationPreset]
  }
  if (speedDps !== undefined) return validateRotationSpeed(speedDps, speedLabel)
  return undefined
}

export type GimbalMode = 'lock' | 'fpv' | 'follow'
export type GimbalWorkModeRequest = 'follow' | 'tilt_locked' | 'fpv' | 'lock'
export type GimbalSpeed = 'slow' | 'default' | 'fast'
export type CameraColorProfile = 'normal' | 'hlg' | 'dlog_m'
export type CameraExposureMode = 'auto' | 'manual'
export type CameraIso = 'auto' | 50 | 100 | 200 | 400 | 800 | 1600 | 3200 | 6400

export const isoCodeMap: Readonly<Record<CameraIso, number>> = Object.freeze({
  auto: 0x00, 50: 0x02, 100: 0x03, 200: 0x04, 400: 0x05, 800: 0x06, 1600: 0x07, 3200: 0x08, 6400: 0x09,
})
export const colorCodeMap: Readonly<Record<CameraColorProfile, number>> = Object.freeze({
  normal: 0x00, hlg: 0x3c, dlog_m: 0x3d,
})
export const gimbalSpeedCodeMap: Readonly<Record<GimbalSpeed, number>> = Object.freeze({
  fast: 0x00, default: 0x01, slow: 0x02,
})
const captureModeNames: Readonly<Record<number, string>> = Object.freeze({
  0x00: 'slow_motion', 0x01: 'video', 0x02: 'timelapse', 0x05: 'photo',
  0x0a: 'hyperlapse', 0x0c: 'panorama', 0x18: 'motionlapse', 0x1a: 'livestream', 0x28: 'low_light',
})

export type ReadCommand = { kind: 'readGimbalVersion' | 'readCameraVersion' | 'readWifiCountry' | 'readRtmpConfig' }
export type CameraControlCommand =
  | { kind: 'gimbalMode'; mode: 'lock' | 'fpv' | 'follow' }
  | { kind: 'gimbalTiltLock'; locked: boolean }
  | { kind: 'gimbalSpeed'; speed: GimbalSpeed }
  | { kind: 'takePhoto' }
  | { kind: 'recordVideo'; start: boolean }
  | { kind: 'exposureMode'; mode: CameraExposureMode }
  | { kind: 'iso'; iso: CameraIso }
  | { kind: 'whiteBalance'; mode: 'auto' }
  | { kind: 'whiteBalance'; mode: 'custom'; kelvin: number }
  | { kind: 'ev'; ev: number }
  | { kind: 'colorProfile'; profile: CameraColorProfile }
  | { kind: 'digitalZoom'; zoom: number }
  | { kind: 'medTele'; enabled: boolean }
  | { kind: 'trackBox'; requestId: number; centerX: number; centerY: number; width: number; height: number }
  | { kind: 'stopTracking' }
  | { kind: 'readTrackingStatus' }

export type ApprovedCommand =
  | ReadCommand
  | { kind: 'angle'; yawDeg: number; pitchDeg: number; maxRateDps?: number }
  | { kind: 'recenter'; mode: 'center' | 'selfie' }
  | CameraControlCommand

type RegistryEntry = { readonly receiver: number; readonly cmdSet: number; readonly cmdId: number;
  readonly access: 'read' | 'motion' | 'control' }

/** Extension requires a reviewed command tuple, typed encoder, access class and tests. */
export const commandRegistry = Object.freeze({
  readGimbalVersion: Object.freeze({ receiver: 4, cmdSet: 0, cmdId: 1, access: 'read' }),
  readCameraVersion: Object.freeze({ receiver: 1, cmdSet: 0, cmdId: 1, access: 'read' }),
  readWifiCountry: Object.freeze({ receiver: 7, cmdSet: 7, cmdId: 0x19, access: 'read' }),
  readRtmpConfig: Object.freeze({ receiver: 8, cmdSet: 8, cmdId: 0x79, access: 'read' }),
  angle: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x14, access: 'motion' }),
  recenter: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x4c, access: 'motion' }),
  gimbalMode: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x4c, access: 'control' }),
  gimbalTiltLock: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x50, access: 'control' }),
  gimbalSpeed: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x50, access: 'control' }),
  takePhoto: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x01, access: 'control' }),
  recordVideo: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x02, access: 'control' }),
  exposureMode: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x1e, access: 'control' }),
  iso: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2a, access: 'control' }),
  whiteBalance: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2c, access: 'control' }),
  ev: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2e, access: 'control' }),
  colorProfile: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x42, access: 'control' }),
  digitalZoom: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xb8, access: 'control' }),
  medTele: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xff, access: 'control' }),
  trackBox: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa6, access: 'control' }),
  stopTracking: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa6, access: 'control' }),
  readTrackingStatus: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa5, access: 'read' }),
} satisfies Record<ApprovedCommand['kind'], RegistryEntry>)

export function boundedAngle(yawDeg: number, pitchDeg: number, maxRateDps = motionLimits.degreesPerSecond) {
  if (!Number.isFinite(yawDeg) || !Number.isFinite(pitchDeg) || !Number.isFinite(maxRateDps)) {
    throw new Error('Expected finite angles')
  }
  const rate = Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond, maxRateDps))
  const tenths = (value: number, limit: number) => Math.round(Math.min(limit, Math.max(-limit, value)) * 10)
  const yaw = tenths(yawDeg, motionLimits.yawStepDeg)
  const pitch = tenths(pitchDeg, motionLimits.pitchStepDeg)
  if (yaw === 0 && pitch === 0) throw new Error('No movement after rounding')
  // Centiseconds are not used by 04/14; round upwards to whole tenths of seconds.
  // Keep 0.5 s floor for conservative <=10 deg/s steps and a hard 0.2 s shock floor at faster speeds.
  const minTicks = rate <= motionLimits.degreesPerSecond ? 5 : motionLimits.minDurationTicks
  const durationTicks = Math.max(minTicks, Math.ceil(Math.hypot(yaw, pitch) / rate))
  return { yawDeg: yaw / 10, pitchDeg: pitch / 10, durationTicks, rateDps: rate }
}

export function steerMotionPlan(yawSign: number, pitchSign: number, speedDegPerSec: number) {
  const ys = Math.sign(yawSign), ps = Math.sign(pitchSign)
  if (ys === 0 && ps === 0) throw new Error('No steering direction')
  const rate = Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond,
    Number.isFinite(speedDegPerSec) ? speedDegPerSec : motionLimits.defaultRotationSpeedDegPerSec))
  const targetSec = rate >= 45 ? 0.25 : rate >= 20 ? 0.4 : 0.6
  const stepYaw = ys ? ys * Math.min(motionLimits.yawStepDeg, Math.max(2.5, Math.round(rate * targetSec * 10) / 10)) : 0
  const stepPitch = ps ? ps * Math.min(motionLimits.pitchStepDeg, Math.max(2.0, Math.round(rate * targetSec * 10) / 10)) : 0
  const target = boundedAngle(stepYaw, stepPitch, rate)
  const intervalMs = Math.max(140, Math.min(450, Math.round(target.durationTicks * 100 * 0.65)))
  return { ...target, yawSign: ys, pitchSign: ps, intervalMs }
}

export function buildCommand(command: ApprovedCommand, seq: number): Uint8Array {
  if (!Object.hasOwn(commandRegistry, command.kind)) throw new Error('Unregistered DUML command')
  let payload: Uint8Array
  switch (command.kind) {
    case 'readGimbalVersion':
    case 'readCameraVersion':
    case 'readWifiCountry':
      payload = new Uint8Array(0)
      break
    case 'readRtmpConfig':
      payload = Uint8Array.of(0x00)
      break
    case 'angle': {
      const target = boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps)
      payload = new Uint8Array(8)
      const view = new DataView(payload.buffer)
      view.setInt16(0, Math.round(target.yawDeg * 10), true)
      view.setInt16(4, Math.round(target.pitchDeg * 10), true)
      payload[6] = 4 // relative orientation; roll ignored
      payload[7] = target.durationTicks
      break
    }
    case 'recenter':
      if (command.mode !== 'center' && command.mode !== 'selfie') throw new Error('Unknown recenter mode')
      // FE 01: Pocket 3 verified return-center; FE 09: Pocket 3 bidirectional 180° flip toggle (forward <-> selfie).
      payload = Uint8Array.of(0xfe, command.mode === 'center' ? 1 : 9)
      break
    case 'gimbalMode': {
      const byte = command.mode === 'lock' ? 0 : command.mode === 'fpv' ? 1 : command.mode === 'follow' ? 2 : -1
      if (byte < 0) throw new Error('Unknown gimbal mode')
      payload = Uint8Array.of(byte, 0x08)
      break
    }
    case 'gimbalTiltLock':
      payload = Uint8Array.of(0x00, 0x04, 0x01, command.locked ? 0x01 : 0x00)
      break
    case 'gimbalSpeed': {
      if (!Object.hasOwn(gimbalSpeedCodeMap, command.speed)) throw new Error('Unknown gimbal speed')
      payload = Uint8Array.of(0x00, 0x05, 0x01, gimbalSpeedCodeMap[command.speed])
      break
    }
    case 'takePhoto':
      payload = Uint8Array.of(0x01)
      break
    case 'recordVideo':
      payload = Uint8Array.of(command.start ? 0x01 : 0x00)
      break
    case 'exposureMode':
      if (command.mode !== 'auto' && command.mode !== 'manual') throw new Error('Unknown exposure mode')
      payload = Uint8Array.of(command.mode === 'manual' ? 0x04 : 0x01, 0x00)
      break
    case 'iso': {
      if (!Object.hasOwn(isoCodeMap, command.iso)) throw new Error('Unsupported ISO value')
      payload = Uint8Array.of(isoCodeMap[command.iso])
      break
    }
    case 'whiteBalance': {
      if (command.mode === 'auto') {
        payload = Uint8Array.of(0x00, 0x00, 0x00, 0x00, 0x00)
      } else if (command.mode === 'custom' && Number.isFinite(command.kelvin) && command.kelvin >= 2000 && command.kelvin <= 10000) {
        const k = Math.round(command.kelvin / 100)
        payload = Uint8Array.of(0x06, k & 0xff, (k >> 8) & 0xff, 0x00, 0x00)
      } else {
        throw new Error('Expected white balance auto or 2000–10000 K')
      }
      break
    }
    case 'ev': {
      if (!Number.isFinite(command.ev) || command.ev < -3 || command.ev > 3) throw new Error('Expected EV in [-3.0, +3.0]')
      // 0x07 = -3.0 EV, 0x10 (16) = 0.0 EV, 0x19 (25) = +3.0 EV (1/3 EV per step).
      const code = Math.max(0x07, Math.min(0x19, 16 + Math.round(command.ev * 3)))
      payload = Uint8Array.of(code)
      break
    }
    case 'colorProfile': {
      if (!Object.hasOwn(colorCodeMap, command.profile)) throw new Error('Unknown color profile')
      payload = Uint8Array.of(colorCodeMap[command.profile])
      break
    }
    case 'digitalZoom': {
      if (!Number.isFinite(command.zoom) || command.zoom < 1 || command.zoom > 4) throw new Error('Expected zoom in [1.0, 4.0]')
      const pos = Math.round(command.zoom * 100)
      payload = Uint8Array.of(0x0a, 0x4e, pos & 0xff, (pos >> 8) & 0xff)
      break
    }
    case 'medTele':
      payload = Uint8Array.of(0x00, 0x15, 0x00, command.enabled ? 0x0d : 0x01, 0x00, 0x00, 0x00)
      break
    case 'trackBox': {
      const { requestId, centerX, centerY, width, height } = command
      if (!Number.isInteger(requestId) || requestId < 1 || requestId > 0xffff) {
        throw new Error('Expected tracking requestId integer in [1, 65535]')
      }
      if (![centerX, centerY, width, height].every(Number.isFinite) ||
          centerX < 0 || centerX > 1 || centerY < 0 || centerY > 1 ||
          width < 0.02 || width > 1 || height < 0.02 || height > 1) {
        throw new Error('Expected normalized tracking box center in [0,1] and size in [0.02,1]')
      }
      // Pocket 3 02/A6 (StartTrackingMission, 21 B): 01 00 00 + u16 reqId + 4*f32 LE (cx, cy, w, h).
      payload = new Uint8Array(21)
      payload[0] = 0x01
      const view = new DataView(payload.buffer)
      view.setUint16(3, requestId, true)
      view.setFloat32(5, centerX, true)
      view.setFloat32(9, centerY, true)
      view.setFloat32(13, width, true)
      view.setFloat32(17, height, true)
      break
    }
    case 'stopTracking':
      // Pocket 3 02/A6 clear tracking box: 21 all-zero bytes (byte 0 = 0x00 disable; 0x01 with 0x0 box returns 0xe3).
      payload = new Uint8Array(21)
      break
    case 'readTrackingStatus':
      // Pocket 3 02/A5 GET tracking status: returns 00 01 00 00 (locked) or 00 00 00 00 (idle).
      payload = Uint8Array.of(0x00)
      break
    default:
      throw new Error('Unregistered DUML command')
  }
  const { receiver, cmdSet, cmdId } = commandRegistry[command.kind]
  return encodeDuml({ sender: 2, receiver, seq, flags: 0x40, cmdSet, cmdId, payload })
}

/** Correlate only a named, registered query. Fixed-length parsing avoids exposing
 * any trailing vendor-specific response data (including device identifiers). */
export function readQueryReply(kind: ReadCommand['kind'], seq: number, f: DumlFrame):
  { kind: 'version'; model: string } | { kind: 'country'; code: string } | null {
  if (!Object.hasOwn(commandRegistry, kind)) return null
  const entry = commandRegistry[kind]
  if (entry.access !== 'read' || f.version !== 1 || f.sender !== entry.receiver || f.receiver !== 2 ||
      f.seq !== seq || f.cmdSet !== entry.cmdSet || f.cmdId !== entry.cmdId || !(f.flags & 0x80) ||
      f.payload[0] !== 0) return null
  if (kind === 'readWifiCountry') {
    if (f.payload.length < 4) return null
    const code = String.fromCharCode(f.payload[2], f.payload[3])
    return /^[A-Z]{2}$/.test(code) ? { kind: 'country', code } : null
  }
  if (f.payload.length < 18) return null
  const field = f.payload.subarray(2, 18)
  const end = field.indexOf(0)
  const model = String.fromCharCode(...field.subarray(0, end < 0 ? field.length : end))
  return /^[ -~]{1,16}$/.test(model) ? { kind: 'version', model } : null
}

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

export interface TrackingTelemetry {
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
  return {
    batteryPercent: pct,
    temperatureC: validTemp,
    overheat: validTemp === null ? null : validTemp >= 62,
    voltageMv: voltageMv > 0 && voltageMv < 30000 ? voltageMv : null,
    currentMa: Math.abs(currentMa) < 50000 ? currentMa : null,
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

/** Decode 02/89 live subject tracking box push (~15 Hz, sender=0x01, 23 B: 4*f32 LE at offset 7). */
export function readTrackingTelemetry(f: DumlFrame): TrackingTelemetry | null {
  if (f.version !== 1 || f.sender !== 1 || f.receiver !== 2 || f.cmdSet !== 2 || f.cmdId !== 0x89 ||
      (f.flags & 0x80) !== 0 || f.payload.length < 23) return null
  const b = f.payload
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
