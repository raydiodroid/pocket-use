import { encodeDuml } from './duml.js'
import type { DumlFrame } from './duml.js'

export const motionLimits = Object.freeze({
  yawStepDeg: 45, pitchStepDeg: 30, rollStepDeg: 30,
  steerYawStepDeg: 15, steerPitchStepDeg: 10,
  steerMinIntervalMs: 110, steerMaxIntervalMs: 320,
  steerVelocityIntervalMs: 75, steerVelocityChangeMinMs: 35,
  degreesPerSecond: 10,
  minDegreesPerSecond: 5, maxDegreesPerSecond: 120,
  defaultRotationSpeedDegPerSec: 60, manualDegreesPerSecond: 60,
  maxToolYawDeltaDeg: 240, maxToolPitchDeltaDeg: 120, maxToolRollDeltaDeg: 45,
  minTargetYawDeg: -235, maxTargetYawDeg: 58,
  minTargetPitchDeg: -70, maxTargetPitchDeg: 120,
  maxTargetRollDeg: 45,
  minVelocityDurationMs: 200, maxVelocityDurationMs: 5000,
  minDurationTicks: 2, minIntervalMs: 1000,
  telemetryAgeMs: 500, timeoutMs: 5000, dwellMs: 200, jitterDeg: 0.6,
})

export const gimbalControlLimits = Object.freeze({
  relativeDeltaDeg: Object.freeze({
    yaw: motionLimits.maxToolYawDeltaDeg,
    pitch: motionLimits.maxToolPitchDeltaDeg,
    roll: motionLimits.maxToolRollDeltaDeg,
  }),
  singleStepDeg: Object.freeze({
    yaw: motionLimits.yawStepDeg,
    pitch: motionLimits.pitchStepDeg,
    roll: motionLimits.rollStepDeg,
  }),
  targetRangeDeg: Object.freeze({
    yawRelative: Object.freeze([motionLimits.minTargetYawDeg, motionLimits.maxTargetYawDeg] as const),
    pitch: Object.freeze([motionLimits.minTargetPitchDeg, motionLimits.maxTargetPitchDeg] as const),
    roll: Object.freeze([-motionLimits.maxTargetRollDeg, motionLimits.maxTargetRollDeg] as const),
  }),
  hardwareControllableDeg: Object.freeze({
    pan: Object.freeze([-235, 58] as const),
    tilt: Object.freeze([-70, 120] as const),
    roll: Object.freeze([-45, 45] as const),
  }),
  velocityDps: Object.freeze({
    min: motionLimits.minDegreesPerSecond,
    max: motionLimits.maxDegreesPerSecond,
    minDurationMs: motionLimits.minVelocityDurationMs,
    maxDurationMs: motionLimits.maxVelocityDurationMs,
  }),
})

export type GimbalRotationPreset = 'slow' | 'normal' | 'fast' | 'turbo'
export type GimbalSteerCurve = 'linear' | 'progressive'
export const defaultSteerCurve: GimbalSteerCurve = 'progressive'
export const gimbalRotationPresets: Readonly<Record<GimbalRotationPreset, number>> = Object.freeze({
  slow: 30, normal: 60, fast: 90, turbo: 120,
})
/** Remote rotation speed envelope reported in Status.rotationSpeedBounds. */
export const rotationSpeedBounds = Object.freeze({
  minDegPerSec: motionLimits.minDegreesPerSecond,
  maxDegPerSec: motionLimits.maxDegreesPerSecond,
  presets: gimbalRotationPresets,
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
      throw new Error(`Invalid ${presetLabel}: expected slow (30), normal (60), fast (90), or turbo (120) deg/s.`)
    }
    return gimbalRotationPresets[preset as GimbalRotationPreset]
  }
  if (speedDps !== undefined) return validateRotationSpeed(speedDps, speedLabel)
  return undefined
}

export type GimbalMode = 'lock' | 'fpv' | 'follow'
export type GimbalWorkModeRequest = 'follow' | 'tilt_locked' | 'fpv' | 'lock'
export type GimbalSpeed = 'slow' | 'default' | 'fast'
export type RecenterMode = 'center' | 'selfie' | 'pitch_and_yaw' | 'pitch_only' | 'roll_only' | 'yaw_only'
export type GimbalLimitAxis = 'yaw' | 'pitch' | 'roll'
export const recenterModeCodeMap: Readonly<Record<RecenterMode, number>> = Object.freeze({
  center: 1,
  selfie: 9,
  pitch_and_yaw: 3,
  pitch_only: 4,
  roll_only: 5,
  yaw_only: 6,
})
export type CameraColorProfile = 'normal' | 'hlg' | 'dlog_m'
export type CameraExposureMode = 'auto' | 'manual'
export type CameraIso = 'auto' | 50 | 100 | 200 | 400 | 800 | 1600 | 3200 | 6400
export type CameraIsoMax = 100 | 200 | 400 | 800 | 1600 | 3200 | 6400
export type CameraFocusMode = 'single' | 'continuous'
export type CameraAntiFlicker = 'auto' | '50hz' | '60hz'
export type CameraPhotoCountdown = 0 | 3 | 5 | 7
export type CameraPhotoRatio = '16:9' | '1:1'
export type CameraCaptureMode =
  | 'slow_motion' | 'video' | 'timelapse' | 'photo'
  | 'hyperlapse' | 'panorama' | 'motionlapse' | 'livestream' | 'low_light'
export type CameraShutterSpeed =
  | '1/8000' | '1/6400' | '1/5000' | '1/4000' | '1/3200' | '1/2500' | '1/2000' | '1/1600'
  | '1/1250' | '1/1000' | '1/800' | '1/640' | '1/500' | '1/400' | '1/320' | '1/240'
  | '1/200' | '1/160' | '1/120' | '1/100' | '1/80' | '1/60' | '1/50' | '1/30'
  | '1s' | '2s' | '4s' | '8s'

export const isoCodeMap: Readonly<Record<CameraIso, number>> = Object.freeze({
  auto: 0x00, 50: 0x02, 100: 0x03, 200: 0x04, 400: 0x05, 800: 0x06, 1600: 0x07, 3200: 0x08, 6400: 0x09,
})
export const isoMaxCodeMap: Readonly<Record<CameraIsoMax, number>> = Object.freeze({
  100: 0x01, 200: 0x02, 400: 0x03, 800: 0x04, 1600: 0x05, 3200: 0x06, 6400: 0x07,
})
export const focusModeCodeMap: Readonly<Record<CameraFocusMode, number>> = Object.freeze({
  single: 0x01, continuous: 0x02,
})
export const antiFlickerCodeMap: Readonly<Record<CameraAntiFlicker, number>> = Object.freeze({
  auto: 0x00, '60hz': 0x01, '50hz': 0x02,
})
export const photoCountdownValues: readonly CameraPhotoCountdown[] = Object.freeze([0, 3, 5, 7])
export const photoRatioCodeMap: Readonly<Record<CameraPhotoRatio, number>> = Object.freeze({
  '16:9': 0x01, '1:1': 0x03,
})
export const shutterSpeedValueMap: Readonly<Record<CameraShutterSpeed, number>> = Object.freeze({
  '1/8000': 0x8000 | 8000, '1/6400': 0x8000 | 6400, '1/5000': 0x8000 | 5000, '1/4000': 0x8000 | 4000,
  '1/3200': 0x8000 | 3200, '1/2500': 0x8000 | 2500, '1/2000': 0x8000 | 2000, '1/1600': 0x8000 | 1600,
  '1/1250': 0x8000 | 1250, '1/1000': 0x8000 | 1000, '1/800': 0x8000 | 800, '1/640': 0x8000 | 640,
  '1/500': 0x8000 | 500, '1/400': 0x8000 | 400, '1/320': 0x8000 | 320, '1/240': 0x8000 | 240,
  '1/200': 0x8000 | 200, '1/160': 0x8000 | 160, '1/120': 0x8000 | 120, '1/100': 0x8000 | 100,
  '1/80': 0x8000 | 80, '1/60': 0x8000 | 60, '1/50': 0x8000 | 50, '1/30': 0x8000 | 30,
  '1s': 1, '2s': 2, '4s': 4, '8s': 8,
})
export const captureModeCodeMap: Readonly<Record<CameraCaptureMode, number>> = Object.freeze({
  slow_motion: 0x00, video: 0x01, timelapse: 0x02, photo: 0x05,
  hyperlapse: 0x0a, panorama: 0x0c, motionlapse: 0x18, livestream: 0x1a, low_light: 0x28,
})
const colorCodeMap: Readonly<Record<CameraColorProfile, number>> = Object.freeze({
  normal: 0x00, hlg: 0x3c, dlog_m: 0x3d,
})
const gimbalSpeedCodeMap: Readonly<Record<GimbalSpeed, number>> = Object.freeze({
  fast: 0x00, default: 0x01, slow: 0x02,
})

export type ReadCommand = { kind: 'readGimbalVersion' | 'readCameraVersion' | 'readWifiCountry' | 'readRtmpConfig' }
export type CameraControlCommand =
  | { kind: 'gimbalMode'; mode: 'lock' | 'fpv' | 'follow' }
  | { kind: 'gimbalTiltLock'; locked: boolean }
  | { kind: 'gimbalSpeed'; speed: GimbalSpeed }
  | { kind: 'takePhoto' }
  | { kind: 'recordVideo'; start: boolean }
  | { kind: 'exposureMode'; mode: CameraExposureMode }
  | { kind: 'shutterSpeed'; shutter: CameraShutterSpeed }
  | { kind: 'readShutterSpeed' }
  | { kind: 'iso'; iso: CameraIso }
  | { kind: 'readIso' }
  | { kind: 'isoMax'; isoMax: CameraIsoMax }
  | { kind: 'focusMode'; mode: CameraFocusMode }
  | { kind: 'productShowcase'; enabled: boolean }
  | { kind: 'aeLock'; locked: boolean }
  | { kind: 'readAeLock' }
  | { kind: 'antiFlicker'; mode: CameraAntiFlicker }
  | { kind: 'photoCountdown'; seconds: CameraPhotoCountdown }
  | { kind: 'photoRatio'; ratio: CameraPhotoRatio }
  | { kind: 'readCameraParam'; pid: 0x000f | 0x003b }
  | { kind: 'readAudioParam' }
  | { kind: 'captureMode'; mode: CameraCaptureMode }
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
  | { kind: 'angle'; yawDeg: number; pitchDeg: number; rollDeg?: number; maxRateDps?: number }
  | { kind: 'gimbalVelocity'; yawDps: number; pitchDps: number; rollDps?: number; enable: boolean }
  | { kind: 'recenter'; mode: RecenterMode }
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
  gimbalVelocity: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x0c, access: 'motion' }),
  recenter: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x4c, access: 'motion' }),
  gimbalMode: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x4c, access: 'control' }),
  gimbalTiltLock: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x50, access: 'control' }),
  gimbalSpeed: Object.freeze({ receiver: 4, cmdSet: 4, cmdId: 0x50, access: 'control' }),
  takePhoto: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x01, access: 'control' }),
  recordVideo: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x02, access: 'control' }),
  photoRatio: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x12, access: 'control' }),
  exposureMode: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x1e, access: 'control' }),
  focusMode: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x24, access: 'control' }),
  shutterSpeed: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x28, access: 'control' }),
  readShutterSpeed: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x29, access: 'read' }),
  iso: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2a, access: 'control' }),
  readIso: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2b, access: 'read' }),
  whiteBalance: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2c, access: 'control' }),
  ev: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x2e, access: 'control' }),
  colorProfile: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x42, access: 'control' }),
  antiFlicker: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x46, access: 'control' }),
  photoCountdown: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x4a, access: 'control' }),
  aeLock: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x68, access: 'control' }),
  readAeLock: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x69, access: 'read' }),
  isoMax: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x8e, access: 'control' }),
  productShowcase: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x8e, access: 'control' }),
  readCameraParam: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0x8e, access: 'read' }),
  readAudioParam: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa0, access: 'read' }),
  digitalZoom: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xb8, access: 'control' }),
  captureMode: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xe1, access: 'control' }),
  medTele: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xff, access: 'control' }),
  trackBox: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa6, access: 'control' }),
  stopTracking: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa6, access: 'control' }),
  readTrackingStatus: Object.freeze({ receiver: 1, cmdSet: 2, cmdId: 0xa5, access: 'read' }),
} satisfies Record<ApprovedCommand['kind'], RegistryEntry>)

export function boundedAngle(
  yawDeg: number,
  pitchDeg: number,
  maxRateDps: number = motionLimits.degreesPerSecond,
  rollDeg = 0,
) {
  if (!Number.isFinite(yawDeg) || !Number.isFinite(pitchDeg) || !Number.isFinite(rollDeg) || !Number.isFinite(maxRateDps)) {
    throw new Error('Expected finite angles')
  }
  const rate = Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond, maxRateDps))
  const tenths = (value: number, limit: number) => Math.round(Math.min(limit, Math.max(-limit, value)) * 10)
  const yaw = tenths(yawDeg, motionLimits.yawStepDeg)
  const pitch = tenths(pitchDeg, motionLimits.pitchStepDeg)
  const roll = tenths(rollDeg, motionLimits.rollStepDeg)
  if (yaw === 0 && pitch === 0 && roll === 0) throw new Error('No movement after rounding')
  // Centiseconds are not used by 04/14; round upwards to whole tenths of seconds.
  // Keep 0.5 s floor for conservative <=10 deg/s steps and a hard 0.2 s shock floor at faster speeds.
  const minTicks = rate <= motionLimits.degreesPerSecond ? 5 : motionLimits.minDurationTicks
  const durationTicks = Math.max(minTicks, Math.min(255, Math.ceil(Math.hypot(yaw, pitch, roll) / rate)))
  return { yawDeg: yaw / 10, pitchDeg: pitch / 10, rollDeg: roll / 10, durationTicks, rateDps: rate }
}

export function validateVelocityCommand(
  yawDps: number,
  pitchDps: number,
  rollDps = 0,
  enable = true,
) {
  if (!enable) return { yawDps: 0, pitchDps: 0, rollDps: 0, enable: false as const }
  if (!Number.isFinite(yawDps) || !Number.isFinite(pitchDps) || !Number.isFinite(rollDps)) {
    throw new Error('Expected finite angular velocities (deg/s)')
  }
  const yawT = Math.round(yawDps * 10)
  const pitchT = Math.round(pitchDps * 10)
  const rollT = Math.round(rollDps * 10)
  if (yawT === 0 && pitchT === 0 && rollT === 0) {
    throw new Error('Expected non-zero velocity on at least one axis')
  }
  const maxT = motionLimits.maxDegreesPerSecond * 10
  if (Math.abs(yawT) > maxT || Math.abs(pitchT) > maxT || Math.abs(rollT) > maxT ||
      yawT * yawT + pitchT * pitchT + rollT * rollT > maxT * maxT) {
    throw new Error(`Combined angular velocity must not exceed ${motionLimits.maxDegreesPerSecond} deg/s`)
  }
  return { yawDps: yawT / 10, pitchDps: pitchT / 10, rollDps: rollT / 10, enable: true as const }
}

export interface SteerPlanOptions {
  curve?: GimbalSteerCurve
  holdMs?: number
  magnitude?: number
}

export function steerMotionPlan(
  yawAxis: number,
  pitchAxis: number,
  speedDegPerSec: number,
  options: SteerPlanOptions = {},
) {
  if (!Number.isFinite(yawAxis) || !Number.isFinite(pitchAxis)) throw new Error('No steering direction')
  const rawMag = Math.hypot(yawAxis, pitchAxis)
  if (!(rawMag > 0.001)) throw new Error('No steering direction')
  const ux = yawAxis / rawMag
  const uy = pitchAxis / rawMag
  const ys = Math.abs(ux) >= 0.08 ? Math.sign(ux) : 0
  const ps = Math.abs(uy) >= 0.08 ? Math.sign(uy) : 0
  if (ys === 0 && ps === 0) throw new Error('No steering direction')

  const curve: GimbalSteerCurve = options.curve === 'progressive' ? 'progressive' : 'linear'
  const maxRate = Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond,
    Number.isFinite(speedDegPerSec) ? speedDegPerSec : motionLimits.defaultRotationSpeedDegPerSec))
  const explicitMag = options.magnitude !== undefined && Number.isFinite(options.magnitude)
    ? options.magnitude
    : (Math.abs(yawAxis) <= 1 && Math.abs(pitchAxis) <= 1 && rawMag < 1 ? rawMag : 1)
  const effectiveMag = Math.min(1, Math.max(0.1, explicitMag))

  let scale = effectiveMag
  if (curve === 'progressive') {
    // Smooth fine-control response near stick center plus quadratic ramp over hold duration (0 -> 900 ms).
    const radialGain = 0.25 * effectiveMag + 0.75 * effectiveMag * effectiveMag
    let timeGain = 1
    if (options.holdMs !== undefined && Number.isFinite(options.holdMs)) {
      const t = Math.min(1, Math.max(0, options.holdMs / 900))
      timeGain = 0.3 + 0.7 * (1 - (1 - t) * (1 - t))
    }
    scale = radialGain * timeGain
  }
  const rate = Math.min(
    motionLimits.maxDegreesPerSecond,
    Math.max(motionLimits.minDegreesPerSecond, Math.round(maxRate * scale * 10) / 10),
  )
  // Trim low-speed travel before shortening the cadence. Keep the half-second
  // protection at <= 10 deg/s and let boundedAngle round duration up after encoding.
  const targetSec = rate >= 45 ? 0.25 : rate > motionLimits.degreesPerSecond ? 0.4 : 0.5
  const totalStep = Math.max(2.0, rate * targetSec)
  const rawYaw = ys ? ux * totalStep : 0
  const rawPitch = ps ? uy * totalStep : 0
  const clampAxis = (v: number, minMag: number, maxMag: number) => {
    if (v === 0) return 0
    const s = Math.sign(v)
    return s * Math.min(maxMag, Math.max(minMag, Math.round(Math.abs(v) * 10) / 10))
  }
  const stepYaw = clampAxis(rawYaw, ys && !ps ? 2.5 : 0.5, motionLimits.steerYawStepDeg)
  const stepPitch = clampAxis(rawPitch, ps && !ys ? 2.0 : 0.5, motionLimits.steerPitchStepDeg)
  const target = boundedAngle(stepYaw, stepPitch, rate)
  const intervalMs = Math.max(motionLimits.steerMinIntervalMs,
    Math.min(motionLimits.steerMaxIntervalMs, Math.round(target.durationTicks * 100 * 0.55)))
  return { ...target, yawSign: ys, pitchSign: ps, curve, intervalMs }
}

/** Map a continuous 2D joystick/D-pad vector directly to a bounded 04/0C angular velocity command. */
export function steerVelocityPlan(
  yawAxis: number,
  pitchAxis: number,
  speedDegPerSec: number,
  options: SteerPlanOptions = {},
) {
  if (!Number.isFinite(yawAxis) || !Number.isFinite(pitchAxis)) throw new Error('No steering direction')
  const rawMag = Math.hypot(yawAxis, pitchAxis)
  if (!(rawMag > 0.001)) throw new Error('No steering direction')
  const ux = yawAxis / rawMag
  const uy = pitchAxis / rawMag
  const ys = Math.abs(ux) >= 0.08 ? Math.sign(ux) : 0
  const ps = Math.abs(uy) >= 0.08 ? Math.sign(uy) : 0
  if (ys === 0 && ps === 0) throw new Error('No steering direction')

  const curve: GimbalSteerCurve = options.curve === 'progressive' ? 'progressive' : 'linear'
  const maxRate = Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond,
    Number.isFinite(speedDegPerSec) ? speedDegPerSec : motionLimits.defaultRotationSpeedDegPerSec))
  const explicitMag = options.magnitude !== undefined && Number.isFinite(options.magnitude)
    ? options.magnitude
    : (Math.abs(yawAxis) <= 1 && Math.abs(pitchAxis) <= 1 && rawMag < 1 ? rawMag : 1)
  const effectiveMag = Math.min(1, Math.max(0.1, explicitMag))

  let scale = effectiveMag
  if (curve === 'progressive') {
    const radialGain = 0.25 * effectiveMag + 0.75 * effectiveMag * effectiveMag
    let timeGain = 1
    if (options.holdMs !== undefined && Number.isFinite(options.holdMs)) {
      const t = Math.min(1, Math.max(0, options.holdMs / 300))
      timeGain = 0.65 + 0.35 * (1 - (1 - t) * (1 - t))
    }
    scale = radialGain * timeGain
  }
  // 04/0C wire encoding in buildCommand() is calibrated 1:1 to physical deg/s (21.6 wire units / deg/s).
  const rate = Math.min(
    motionLimits.maxDegreesPerSecond,
    Math.max(motionLimits.minDegreesPerSecond, Math.round(maxRate * scale * 10) / 10),
  )
  const vx = ys ? ux : 0
  const vy = ps ? uy : 0
  const vNorm = Math.hypot(vx, vy) || 1
  const round1 = (n: number) => {
    const r = Math.round(n * 10) / 10
    return r === 0 ? 0 : r
  }
  let yawDps = ys ? round1((vx / vNorm) * rate) : 0
  let pitchDps = ps ? round1((vy / vNorm) * rate) : 0
  if (ys && yawDps === 0) yawDps = ys * 0.5
  if (ps && pitchDps === 0) pitchDps = ps * 0.5
  const mag = Math.hypot(yawDps, pitchDps)
  if (mag > motionLimits.maxDegreesPerSecond) {
    const shrink = (motionLimits.maxDegreesPerSecond - 0.1) / mag
    yawDps = round1(yawDps * shrink)
    pitchDps = round1(pitchDps * shrink)
  }
  const validated = validateVelocityCommand(yawDps, pitchDps, 0, true)
  return {
    yawDps: validated.yawDps,
    pitchDps: validated.pitchDps,
    rateDps: rate,
    yawSign: ys,
    pitchSign: ps,
    curve,
    intervalMs: motionLimits.steerVelocityIntervalMs,
  }
}

/** Return the integer camera setting so the ACK cache can reflect the encoded value. */
export function exposureSteps(ev: number): number {
  if (!Number.isFinite(ev) || ev < -3 || ev > 3) throw new Error('Expected EV in [-3.0, +3.0]')
  return Math.round(ev * 3) || 0
}

export function zoomPosition(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom < 1 || zoom > 4) throw new Error('Expected zoom in [1.0, 4.0]')
  return Math.round(zoom * 200)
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
      const target = boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps, command.rollDeg ?? 0)
      payload = new Uint8Array(8)
      const view = new DataView(payload.buffer)
      view.setInt16(0, Math.round(target.yawDeg * 10), true)
      view.setInt16(2, Math.round(target.rollDeg * 10), true)
      view.setInt16(4, Math.round(target.pitchDeg * 10), true)
      payload[6] = target.rollDeg === 0 ? 4 : 0 // relative orientation; bit2=1 ignores roll when zero
      payload[7] = target.durationTicks
      break
    }
    case 'gimbalVelocity': {
      const vel = validateVelocityCommand(command.yawDps, command.pitchDps, command.rollDps ?? 0, command.enable)
      payload = new Uint8Array(8)
      const view = new DataView(payload.buffer)
      // Live-verified on Pocket 3 (01.07.05.01): 04/0C uses <yaw, roll, pitch> int16le with direct pitch sign
      // (+up / -down) and linear 21.6 wire units per 1.0 deg/s physical rate. Exact integer truncation guarantees
      // |axis| <= 2592 and yaw^2+roll^2+pitch^2 <= 2592^2 for every validated <=120 deg/s vector.
      const toWire = (dps: number) => Math.trunc((Math.round(dps * 10) * 216) / 100)
      view.setInt16(0, toWire(vel.yawDps), true)
      view.setInt16(2, toWire(vel.rollDps), true)
      view.setInt16(4, toWire(vel.pitchDps), true)
      payload[6] = vel.enable ? 0xc1 : 0x00
      payload[7] = 0x00
      break
    }
    case 'recenter':
      if (!Object.hasOwn(recenterModeCodeMap, command.mode)) throw new Error('Unknown recenter mode')
      // FE 01: center; FE 09: 180° flip toggle (forward <-> selfie); FE 03/04/05/06: pitch+yaw/pitch/roll/yaw axis reset.
      payload = Uint8Array.of(0xfe, recenterModeCodeMap[command.mode])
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
    case 'focusMode': {
      if (!Object.hasOwn(focusModeCodeMap, command.mode)) throw new Error('Unknown focus mode')
      payload = Uint8Array.of(focusModeCodeMap[command.mode])
      break
    }
    case 'shutterSpeed': {
      if (!Object.hasOwn(shutterSpeedValueMap, command.shutter)) throw new Error('Unsupported shutter speed')
      const code = shutterSpeedValueMap[command.shutter]
      // Pocket 3 02/28 capture-confirmed 7-byte payload: 01 [u16le(0x8000|denom or sec)] 00 00 00 40.
      payload = Uint8Array.of(0x01, code & 0xff, (code >> 8) & 0xff, 0x00, 0x00, 0x00, 0x40)
      break
    }
    case 'readShutterSpeed':
    case 'readIso':
    case 'readAeLock':
    case 'readAudioParam':
      payload = new Uint8Array(0)
      break
    case 'iso': {
      if (!Object.hasOwn(isoCodeMap, command.iso)) throw new Error('Unsupported ISO value')
      payload = Uint8Array.of(isoCodeMap[command.iso])
      break
    }
    case 'isoMax': {
      if (!Object.hasOwn(isoMaxCodeMap, command.isoMax)) throw new Error('Unsupported ISO MAX value')
      // Pocket 3 02/8E keyed parameter store SET: 01 01 [pid u16le = 0x000f] [len=01] [code]
      payload = Uint8Array.of(0x01, 0x01, 0x0f, 0x00, 0x01, isoMaxCodeMap[command.isoMax])
      break
    }
    case 'productShowcase':
      // Pocket 3 02/8E keyed parameter store SET: 01 01 [pid u16le = 0x003b] [len=02] 01 [0|1]
      payload = Uint8Array.of(0x01, 0x01, 0x3b, 0x00, 0x02, 0x01, command.enabled ? 0x01 : 0x00)
      break
    case 'readCameraParam':
      if (command.pid !== 0x000f && command.pid !== 0x003b) throw new Error('Unsupported camera parameter PID')
      payload = Uint8Array.of(0x00, 0x01, command.pid & 0xff, (command.pid >> 8) & 0xff)
      break
    case 'antiFlicker': {
      if (!Object.hasOwn(antiFlickerCodeMap, command.mode)) throw new Error('Unknown anti-flicker mode')
      payload = Uint8Array.of(antiFlickerCodeMap[command.mode])
      break
    }
    case 'photoCountdown': {
      if (!photoCountdownValues.includes(command.seconds)) throw new Error('Expected photo countdown 0, 3, 5, or 7 seconds')
      payload = Uint8Array.of(0x00, 0x01, command.seconds, 0x00, 0x00, 0x00)
      break
    }
    case 'photoRatio': {
      if (!Object.hasOwn(photoRatioCodeMap, command.ratio)) throw new Error('Expected photo ratio 16:9 or 1:1')
      payload = Uint8Array.of(0x00, photoRatioCodeMap[command.ratio])
      break
    }
    case 'aeLock':
      payload = Uint8Array.of(command.locked ? 0x01 : 0x00)
      break
    case 'captureMode': {
      if (!Object.hasOwn(captureModeCodeMap, command.mode)) throw new Error('Unknown capture mode')
      payload = Uint8Array.of(captureModeCodeMap[command.mode])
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
      // 0x07 = -3.0 EV, 0x10 (16) = 0.0 EV, 0x19 (25) = +3.0 EV (1/3 EV per step).
      const code = 16 + exposureSteps(command.ev)
      payload = Uint8Array.of(code)
      break
    }
    case 'colorProfile': {
      if (!Object.hasOwn(colorCodeMap, command.profile)) throw new Error('Unknown color profile')
      payload = Uint8Array.of(colorCodeMap[command.profile])
      break
    }
    case 'digitalZoom': {
      // Pocket 3 02/B8 (0A 4E + u16le) encodes 35mm-eq focal length in 0.1 mm units (20.0 mm = 200 = 1.0x .. 80.0 mm = 800 = 4.0x).
      const pos = zoomPosition(command.zoom)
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
