import {
  boundedAngle, buildCommand, commandRegistry, defaultSteerCurve, gimbalControlLimits,
  motionLimits, rotationSpeedBounds, steerVelocityPlan, validateRotationSpeed,
  validateVelocityCommand, exposureSteps, zoomPosition,
} from './commands.js'
import type {
  CameraControlCommand, GimbalLimitAxis, GimbalMode, GimbalSteerCurve, RecenterMode,
} from './commands.js'
import {
  activeLimitAxes, parseAeLockReply, parseIsoMaxReply, parseIsoReply,
  parseProductShowcaseReply, parseShutterReply, parseTrackingPollReply,
  readAttitude, readBatteryTelemetry, readCameraStatus, readStorageTelemetry, readTrackingTelemetry,
} from './telemetry.js'
import type { BatteryTelemetry, CameraStatusTelemetry, StorageTelemetry } from './telemetry.js'
import { untilAbort } from './transaction.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import { DumlStream } from './duml.js'
import { angleDifference, driftFault, GimbalFault, levelPitchDeg, makeLimitFault, motionPoseFault, MotionWitness, normalizeYawTravel, posesNear, yawDeltaWithinTravel } from './gimbal.js'
import type { MotionContext } from './gimbal.js'
import type { Motion, Pose } from './gimbal.js'
import type {
  AbsoluteGimbalTarget, CameraControlInput, CameraParamsSnapshot, ControlCommandResult, FrameCompareInput,
  FrameCompareResult, GimbalPathInput, GimbalPathResult, GimbalSettingsInput, MoveGimbalOptions, Observation,
  ObservationAttitude, PocketSession, PresetPose, PresetSlot, PrivacyPauseResult, Status, StopGimbalInput,
  StopGimbalResult, TrackingState, TrackSubjectInput, VelocityGimbalInput,
} from './types.js'
import { cleanPresetPoses, isPresetSlot, parsePreset, parsePresetPath, presetSlots, resolvePreset } from './presets.js'
import type { PresetPoses, PresetStore } from './presets.js'
import { compareLumaGrids } from './observation.js'
import type { CropRegion, Stamp, Unsubscribe } from './bridge.js'

export interface DeviceTelemetrySnapshot {
  batteryPercent: number | null
  batteryCharging: boolean | null
  temperatureC: number | null
  overheat: boolean | null
  voltageMv: number | null
  currentMa: number | null
  gimbalMode: GimbalMode | null
  yawRelativeDeg: number | null
  limitAxes?: readonly GimbalLimitAxis[]
  softLimitAxes?: readonly GimbalLimitAxis[]
  recording: boolean | null
  playback: boolean | null
  captureMode: string | null
  cameraParams?: CameraParamsSnapshot | null
  sdPresent: boolean | null
  sdFreeMb: number | null
  sdTotalMb: number | null
  presets: readonly PresetSlot[]
  presetPoses?: Partial<Record<PresetSlot, PresetPose>>
  tracking: TrackingState | null
  rotationSpeedDegPerSec: number
  steerCurve: GimbalSteerCurve
  privacyPaused: boolean
}

/** Bound by the host to exactly one device and one monotonic epoch. */
interface SessionPort {
  initialPresets?: PresetPoses
  presetStore?: PresetStore
  readonly epoch: string
  now(): Stamp
  status(): Status
  /** Cancel the local transport queue and request the platform's verified stop if available. */
  interruptMotion(): void
  attitudeChanged?(attitude: NonNullable<Status['attitude']>): void
  deviceTelemetryChanged?(telemetry: DeviceTelemetrySnapshot): void
  trace?(entry: DiagnosticRecord): void
  motionMask(active: boolean): void
  /** Must resolve with a real attachment, or reject if impossible; null means no move barrier. */
  image(view: 'stable' | 'recent', strictlyAfterMs: number | null, signal: AbortSignal): Promise<Observation>
  /** Optional ROI crop of a fresh stable frame for inspecting fine visual details. */
  zoomImage?(region: CropRegion, strictlyAfterMs: number | null, signal: AbortSignal): Promise<Observation>
  /** Optional latest downsampled luma grid (e.g. 16×9) for zero-JPEG change detection. */
  latestLumaGrid?(): { grid: Uint8Array; atMs: number } | null
  /** Optional soft privacy pause hooks managed by the host. */
  isPrivacyPaused?(): boolean
  setPrivacyPaused?(paused: boolean): void
  /** Calibrated receiver frame delay upper bound (ms) used to size post-settle frame wait timeout. */
  frameDelayMs?: number
}

type WriteControl = (frame: Uint8Array, signal: AbortSignal) => Promise<void>
export type ToolPort = SessionPort & ({
  route?: 'ble'
  onBle(handler: (bytes: Uint8Array, channel?: 'FFF4' | 'FFF5', received?: Stamp) => void): Unsubscribe
  writeBle: WriteControl
} | {
  route: 'sta'
  onSta(handler: (frame: Uint8Array, received?: Stamp) => void): Unsubscribe
  writeSta: WriteControl
})

export interface ArmMotion { execute: boolean; riskConfirmed: boolean }
type BrakeResult = 'acked' | 'sent' | 'rejected' | 'unconfirmed'

const cancellable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  untilAbort(promise, signal, () => signal.reason)

export interface SteerSummary {
  steps: number
  acked: number
  busy: number
  ms: number
  dYawRel: number
  dI16At20?: number
  fault?: GimbalFault
  softLimitAxes?: readonly GimbalLimitAxis[]
}

function displayAttitude(attitude: Pose) {
  const { yawDeg, rollDeg, blocked, limit } = attitude
  const pitchDeg = levelPitchDeg(attitude)
  const yawRelativeDeg = Math.round(normalizeYawTravel(attitude.yawRelativeDeg) * 10) / 10
  return { yawDeg, yawRelativeDeg, pitchDeg, rollDeg, blocked, limit }
}

export interface SoftLimitInfo {
  axes: readonly GimbalLimitAxis[]
  yawRelativeDeg: number
  pitchDeg: number
}

/** The host cancels operations synchronously via brakeBeforeClose and keeps the control
 * transport alive for a bounded brake acknowledgement before disposing the session. */
export function createPocketSession(port: ToolPort, arm?: ArmMotion): PocketSession & {
  runGimbalPath(input: GimbalPathInput, signal: AbortSignal, reserveTurn?: () => void): Promise<GimbalPathResult>
  manualMotion(command: Motion, signal: AbortSignal): Promise<Stamp>
  manualSteer(
    yawDeg: number,
    pitchDeg: number,
    onEnd?: (summary: SteerSummary) => void,
    onSoftLimit?: (info: SoftLimitInfo) => void,
  ): void
  stopSteer(mode?: 'release' | 'center'): SteerSummary | null
  getRotationSpeed(): number
  getSteerCurve(): GimbalSteerCurve
  clearBaseline(): void
  notifyPrivacyChanged(): void
  invalidateControl(): void
  retryControlBrake(): Promise<BrakeResult> | undefined
  brakeBeforeClose(): Promise<BrakeResult> | undefined
  stop(): void; dispose(): void
} {
  const epoch = port.epoch
  const streams = { FFF4: new DumlStream(), FFF5: new DumlStream() }
  const lifetime = new AbortController()
  const closing = new AbortController()
  let control = new AbortController()
  const armed = arm?.execute === true && arm.riskConfirmed === true
  let pose: Pose | undefined
  let poseLogged = false
  let battery: BatteryTelemetry | undefined
  let batteryLogged = false
  let cameraStatus: CameraStatusTelemetry | undefined
  let cameraStatusLogged = false
  let storage: StorageTelemetry | undefined
  let storageLogged = false
  let tracking: TrackingState | null = null
  let trackingAtMs: number | undefined
  let trackingStaleBudgetMs = 600
  let trackingTimer: ReturnType<typeof setTimeout> | undefined
  let trackingStopGuardUntilWall = -Infinity
  let trackingStopAtMs = -Infinity
  let trackingGeneration = 0
  let trackingLogged = false
  let trackingReqId = 0
  const trackingPushStaleMs = 600
  const trackingStartGraceMs = 1500
  const trackingStopGuardMs = 200
  function clearTrackingTimer() {
    if (trackingTimer !== undefined) {
      clearTimeout(trackingTimer)
      trackingTimer = undefined
    }
  }
  function resetTrackingInactive(traceReason?: { staleMs: number }) {
    clearTrackingTimer()
    trackingAtMs = undefined
    const wasActive = tracking?.active === true
    tracking = { active: false, centerX: 0, centerY: 0, width: 0, height: 0 }
    if (wasActive && traceReason) {
      port.trace?.({
        level: 'info', category: 'telemetry', event: 'tracking.stale_cleared',
        fields: { route: port.route ?? 'ble', staleMs: traceReason.staleMs },
      })
    }
  }
  function armTrackingWatchdog(delayMs = trackingPushStaleMs) {
    clearTrackingTimer()
    if (lifetime.signal.aborted || !tracking?.active) return
    trackingStaleBudgetMs = delayMs
    const timer = setTimeout(() => {
      trackingTimer = undefined
      if (lifetime.signal.aborted || !tracking?.active) return
      resetTrackingInactive({ staleMs: delayMs })
      emitDeviceTelemetry(true)
    }, delayMs)
    const maybeUnref: unknown = timer
    if (maybeUnref && typeof maybeUnref === 'object' && 'unref' in maybeUnref && typeof maybeUnref.unref === 'function') {
      maybeUnref.unref()
    }
    trackingTimer = timer
  }
  const presets = new Map<PresetSlot, PresetPose>()
  const initial = cleanPresetPoses(port.initialPresets)
  for (const slot of presetSlots) if (initial[slot]) presets.set(slot, initial[slot]!)
  let presetWrites = Promise.resolve()
  const cameraParams: CameraParamsSnapshot = {}
  const readableCameraKeys = ['shutterSpeed', 'iso', 'aeLock', 'isoMax', 'productShowcase', 'audioParamHex'] as const
  const hardwareSyncedCameraKeys = new Set<typeof readableCameraKeys[number]>()
  let cameraControlActive = false
  let rotationSpeedDegPerSec: number = motionLimits.defaultRotationSpeedDegPerSec
  let steerCurve: GimbalSteerCurve = defaultSteerCurve
  let compareBaseline: { grid: Uint8Array; atMs: number } | null = null
  let lastPoseSeq: number | undefined
  let moveSeq = 0x7100
  let lastWriteMs = -Infinity
  let motionGen = 0
  let lastSettledMs: number | null = null
  let active: AbortController | undefined
  let issuedMotion: AbortController | undefined
  let changingMotionControl = false
  let blockedLatch: GimbalFault | undefined
  let braking: Promise<BrakeResult> | undefined
  let retryBrake = false
  const brakes = new WeakMap<AbortController, Promise<BrakeResult>>()
  let activeInitialLimits = { yaw: false, pitch: false, roll: false, any: false }
  let activeLimitCtx: MotionContext | undefined
  let softLimitAxes: GimbalLimitAxis[] = []
  let softLimitLatch: Partial<Record<'yaw' | 'pitch', { atDeg: number; dir: 1 | -1 }>> = {}
  const pendingControls = new Map<string, (reply: { status: number | undefined; payload: Uint8Array }) => void>()
  let lastEmittedDeviceKey = ''
  let lastDevicePose: Pose | undefined

  function resetInitialLimits(origin?: Pose) {
    activeInitialLimits = origin
      ? {
          yaw: Boolean(origin.yawLimit),
          pitch: Boolean(origin.pitchLimit),
          roll: Boolean(origin.rollLimit),
          any: Boolean(origin.limit),
        }
      : { yaw: false, pitch: false, roll: false, any: false }
  }
  function updateAndCheckNewAxisLimit(p: Pose): boolean {
    if (!p.yawLimit) activeInitialLimits.yaw = false
    if (!p.pitchLimit) activeInitialLimits.pitch = false
    if (!p.rollLimit) activeInitialLimits.roll = false
    if (!p.limit) activeInitialLimits.any = false
    return Boolean(
      (p.yawLimit && !activeInitialLimits.yaw) ||
      (p.pitchLimit && !activeInitialLimits.pitch) ||
      (p.rollLimit && !activeInitialLimits.roll) ||
      (p.limit && !p.yawLimit && !p.pitchLimit && !p.rollLimit && !activeInitialLimits.any),
    )
  }
  function setSoftLimits(next: GimbalLimitAxis[], notify?: (info: SoftLimitInfo) => void, p?: Pose) {
    const prevKey = softLimitAxes.join(',')
    const nextKey = next.join(',')
    if (prevKey === nextKey) return
    const gained = next.some(a => !softLimitAxes.includes(a))
    softLimitAxes = next
    emitDeviceTelemetry()
    if (gained && notify && p && next.length > 0) {
      notify({
        axes: [...next],
        yawRelativeDeg: Math.round(normalizeYawTravel(p.yawRelativeDeg) * 10) / 10,
        pitchDeg: levelPitchDeg(p),
      })
    }
  }
  function clearSoftLimits() {
    softLimitLatch = {}
    setSoftLimits([])
  }
  function reconcileSoftLimitLatch(p: Pose) {
    if (!softLimitLatch.yaw && !softLimitLatch.pitch) return
    if (p.limit) { clearSoftLimits(); return }
    const yawRel = normalizeYawTravel(p.yawRelativeDeg)
    const pitchVal = levelPitchDeg(p)
    if (softLimitLatch.yaw && (yawRel - softLimitLatch.yaw.atDeg) * -softLimitLatch.yaw.dir >= 2.0) {
      delete softLimitLatch.yaw
    }
    if (softLimitLatch.pitch && (pitchVal - softLimitLatch.pitch.atDeg) * -softLimitLatch.pitch.dir >= 2.0) {
      delete softLimitLatch.pitch
    }
    const next: GimbalLimitAxis[] = []
    if (softLimitLatch.yaw) next.push('yaw')
    if (softLimitLatch.pitch) next.push('pitch')
    setSoftLimits(next)
  }
  function updateAxisSoftLimit(
    s: NonNullable<typeof steer>,
    p: Pose,
    cfg: {
      axis: 'yaw' | 'pitch'
      dps: number
      deg: number
      minEnd: number
      maxEnd: number
      minOuter: number
      maxOuter: number
      stallKey: 'stallYaw' | 'stallPitch'
    },
  ) {
    const latched = softLimitLatch[cfg.axis]
    if (latched && (cfg.dps * latched.dir < 0 || (cfg.deg - latched.atDeg) * -latched.dir >= 2.0)) {
      delete softLimitLatch[cfg.axis]
    }
    // Direct endpoint band (1.5°) or active stall against firmware soft-stop in outer travel zone.
    let dir: 1 | -1 | 0 = 0
    if (cfg.dps > 0 && cfg.deg >= cfg.maxEnd - 1.5) dir = 1
    else if (cfg.dps < 0 && cfg.deg <= cfg.minEnd + 1.5) dir = -1
    else if (s.steps > 0 && Math.abs(cfg.dps) >= 8 &&
        ((cfg.dps > 0 && cfg.deg >= cfg.maxOuter) || (cfg.dps < 0 && cfg.deg <= cfg.minOuter))) {
      const pushDir: 1 | -1 = cfg.dps > 0 ? 1 : -1
      const prev = s[cfg.stallKey]
      if (!prev || prev.dir !== pushDir || (cfg.deg - prev.deg) * pushDir >= 0.4) {
        s[cfg.stallKey] = { sinceMs: p.atMs, deg: cfg.deg, dir: pushDir }
      } else if (p.atMs - prev.sinceMs >= 350) {
        dir = pushDir
      }
    } else {
      s[cfg.stallKey] = undefined
    }
    if (dir !== 0) softLimitLatch[cfg.axis] = { atDeg: cfg.deg, dir }
  }

  function presetPosesSnapshot(): Partial<Record<PresetSlot, PresetPose>> | undefined {
    if (!presets.size) return undefined
    const out: Partial<Record<PresetSlot, PresetPose>> = {}
    for (const slot of presetSlots) {
      const saved = presets.get(slot)
      if (saved) {
        out[slot] = {
          ...saved,
          yawRelativeDeg: Math.round(saved.yawRelativeDeg * 10) / 10,
          pitchDeg: Math.round(saved.pitchDeg * 10) / 10,
          rollDeg: Math.round(saved.rollDeg * 10) / 10,
        }
      }
    }
    return out
  }
  function cameraParamsSnapshot(): CameraParamsSnapshot | undefined {
    const hasFields = Object.keys(cameraParams).length > 0
    if (!hasFields && hardwareSyncedCameraKeys.size === 0) return undefined
    return {
      ...cameraParams,
      ...(hardwareSyncedCameraKeys.size ? { hardwareSyncedKeys: [...hardwareSyncedCameraKeys] } : {}),
    }
  }
  function freshPose(p: Pose | undefined, now: Stamp, base: Status): p is Pose {
    return !lifetime.signal.aborted && now.epoch === epoch && base.control === (port.route ?? 'ble') &&
      (port.route === 'sta' || base.ble === 'connected') && !!p &&
      now.atMs >= p.atMs && now.atMs - p.atMs <= motionLimits.telemetryAgeMs
  }
  function currentObservationAttitude(receivedAtMs?: number): ObservationAttitude | undefined {
    if (!freshPose(pose, port.now(), port.status()) ||
        (receivedAtMs !== undefined && Math.abs(receivedAtMs - pose.atMs) > motionLimits.telemetryAgeMs)) return undefined
    return {
      yawRelativeDeg: Math.round(normalizeYawTravel(pose.yawRelativeDeg) * 10) / 10,
      pitchDeg: levelPitchDeg(pose),
      rollDeg: pose.rollDeg,
      limitAxes: activeLimitAxes(pose),
    }
  }
  function withAttitude(frame: Observation): Observation {
    const att = currentObservationAttitude(frame.receivedAtMs)
    if (att) return { ...frame, attitude: att }
    const { attitude: _stale, ...imageOnly } = frame
    return imageOnly
  }

  function deviceSnapshot(): DeviceTelemetrySnapshot {
    const camParams = cameraParamsSnapshot()
    const savedPoses = presetPosesSnapshot()
    return {
      batteryPercent: battery?.batteryPercent ?? null,
      batteryCharging: battery?.charging ?? null,
      temperatureC: battery?.temperatureC ?? null,
      overheat: battery?.overheat ?? null,
      voltageMv: battery?.voltageMv ?? null,
      currentMa: battery?.currentMa ?? null,
      gimbalMode: pose?.gimbalMode ?? null,
      yawRelativeDeg: pose ? Math.round(normalizeYawTravel(pose.yawRelativeDeg) * 10) / 10 : null,
      limitAxes: pose ? activeLimitAxes(pose) : [],
      softLimitAxes: [...softLimitAxes],
      recording: cameraStatus?.recording ?? null,
      playback: cameraStatus?.playback ?? null,
      captureMode: cameraStatus?.captureMode ?? null,
      ...(camParams ? { cameraParams: camParams } : {}),
      sdPresent: storage?.sdPresent ?? null,
      sdFreeMb: storage?.sdFreeMb ?? null,
      sdTotalMb: storage?.sdTotalMb ?? null,
      presets: presetSlots.filter(s => presets.has(s)),
      ...(savedPoses ? { presetPoses: savedPoses } : {}),
      tracking: tracking ? { ...tracking } : null,
      rotationSpeedDegPerSec,
      steerCurve,
      privacyPaused: port.isPrivacyPaused?.() === true,
    }
  }
  function emitDeviceTelemetry(force = false) {
    if (!port.deviceTelemetryChanged) return
    const snap = deviceSnapshot()
    const key = JSON.stringify({ ...snap, yawRelativeDeg: snap.yawRelativeDeg !== null ? Math.round(snap.yawRelativeDeg) : null })
    lastDevicePose = pose
    if (!force && key === lastEmittedDeviceKey) return
    lastEmittedDeviceKey = key
    port.deviceTelemetryChanged(snap)
  }
  let lastNonLockGimbalMode: 'follow' | 'fpv' | null = null
  // Keep the cadence floor even when a stick crosses the release dead zone.
  let lastSteerWriteAt = -Infinity
  const steerWatchdogMs = 550
  const steerCenterGraceMs = 50
  let steer: {
    yawAxis: number
    pitchAxis: number
    yawSign: number
    pitchSign: number
    yawDps: number
    pitchDps: number
    rateDps: number
    curve: GimbalSteerCurve
    startedWall: number
    expiresAt: number
    lastStep?: { yawDps: number; pitchDps: number; seq: number; accepted: boolean }
    regularAt: number
    nextStepAt: number
    origin: Pose
    steps: number
    acked: number
    busy: number
    inFlight: boolean
    centering: boolean
    pendingImmediate: boolean
    staWrites?: AbortController
    pendingSeqs: Map<number, AbortSignal>
    timer: ReturnType<typeof setTimeout> | undefined
    scheduleNext: () => void
    watchdog: ReturnType<typeof setTimeout>
    controller: AbortController
    stallYaw?: { sinceMs: number; deg: number; dir: number }
    stallPitch?: { sinceMs: number; deg: number; dir: number }
    onEnd?: (summary: SteerSummary) => void
    onSoftLimit?: (info: SoftLimitInfo) => void
  } | undefined
  let onPose: ((p: Pose) => void) | undefined
  let onAck: ((cmdId: number, seq: number, result: number | undefined) => void) | undefined

  const clock = () => {
    const stamp = port.now()
    if (stamp.epoch !== epoch || !Number.isFinite(stamp.atMs)) throw new Error('Stale device epoch')
    return stamp.atMs
  }
  const connected = (motion = true, allowClosing = false) => {
    lifetime.signal.throwIfAborted()
    if (!allowClosing) closing.signal.throwIfAborted()
    const current = port.status()
    if (current.networkMode==='usb_webcam') {
      if (motion || !current.webcam) throw new GimbalFault('link')
      return
    }
    const wiredControl = motion && current.networkMode === 'usb_rndis' && port.route === 'sta' && current.control === 'sta'
    if (!wiredControl && current.rtmp !== 'streaming') throw new GimbalFault('link')
    if (motion && (current.control !== (port.route ?? 'ble') || (port.route !== 'sta' && current.ble !== 'connected'))) {
      throw new GimbalFault('link')
    }
  }
  function checkMotion() {
    connected()
    if (blockedLatch) throw blockedLatch
    if (braking || changingMotionControl) throw new GimbalFault('busy')
    if (retryBrake) throw new GimbalFault('brake')
  }
  function interruptMotion() {
    // A failed optional platform hook must not suppress the independent protocol brake.
    try { port.interruptMotion() }
    catch { port.trace?.({ level: 'warn', category: 'gimbal', event: 'gimbal.interrupt_failed' }) }
  }
  function invalidateView(graceMs = 0) {
    try { lastSettledMs = Math.max(lastSettledMs ?? -Infinity, clock() + graceMs) }
    catch { /* closed epoch */ }
  }
  function monitorMotion(controller: AbortController) {
    return setInterval(() => {
      if (controller.signal.aborted) return
      try {
        connected()
        const now = clock()
        if (!pose || now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) {
          controller.abort(new GimbalFault('stale'))
        }
      } catch (err) { stop(err) }
    }, 100)
  }
  // Internal deadlines and lost telemetry require the same independent stop
  // as caller cancellation. Preflight failures must never cause a write.
  function failMotion(controller: AbortController, err: unknown) {
    if (err instanceof GimbalFault && err.code === 'blocked') return blockMotion(err)
    if (err instanceof GimbalFault && err.code === 'link') {
      if (!controller.signal.aborted) stop(err)
      return
    }
    if (lifetime.signal.aborted) return
    controller.abort()
    if (!brakes.has(controller)) {
      interruptMotion()
      if (issuedMotion === controller) void brake(controller)
    }
    if (err instanceof GimbalFault && err.code === 'drift') invalidateView()
  }
  // An obstruction latches motion until reconnect. Keep the host privacy switch, media
  // controls, stop commands, telemetry and outstanding brake acknowledgement alive.
  function blockMotion(fault: GimbalFault) {
    if (blockedLatch) return
    blockedLatch = fault
    const controller = active ?? steer?.controller
    active?.abort(fault)
    if (steer) endSteer(fault)
    else if (active) interruptMotion()
    if (controller) void brake(controller)
  }
  function endSteer(fault?: GimbalFault, silent = false): SteerSummary | null {
    const s = steer
    if (!s) return null
    steer = undefined
    if (fault) clearSoftLimits()
    const latchedSoft = !fault && softLimitAxes.length ? [...softLimitAxes] : undefined
    if (s.timer !== undefined) clearTimeout(s.timer)
    clearTimeout(s.watchdog)
    s.controller.abort(fault)
    if (fault && !lifetime.signal.aborted) {
      interruptMotion()
      if (s.steps && fault.code !== 'link') void brake(s.controller)
    }
    const endPose = pose ?? s.origin
    const ms = Math.round(performance.now() - s.startedWall)
    const dYawRel = Math.round(angleDifference(endPose.yawRelativeDeg, s.origin.yawRelativeDeg) * 10) / 10
    const dI16At20 = endPose.i16At20Deg !== undefined && s.origin.i16At20Deg !== undefined
      ? Math.round((endPose.i16At20Deg - s.origin.i16At20Deg) * 10) / 10
      : undefined
    invalidateView(500)
    port.trace?.({
      level: fault ? 'warn' : 'info', category: 'gimbal', event: 'gimbal.steer_stop',
      fields: {
        route: port.route ?? 'ble', steps: s.steps, acked: s.acked, busy: s.busy, ms, dYawRel,
        ...(dI16At20 !== undefined ? { dI16At20 } : {}),
        ...(fault ? { fault: fault.code, ...(fault.status !== undefined ? { status: '0x' + fault.status.toString(16).padStart(2, '0') } : {}) } : {}),
      },
    })
    if (!lifetime.signal.aborted) port.motionMask(false)
    const summary: SteerSummary = {
      steps: s.steps, acked: s.acked, busy: s.busy, ms, dYawRel,
      ...(dI16At20 !== undefined ? { dI16At20 } : {}),
      ...(fault ? { fault } : {}),
      ...(latchedSoft ? { softLimitAxes: latchedSoft } : {}),
    }
    if (!silent) s.onEnd?.(summary)
    return summary
  }
  function releaseSteer(owner: AbortController, notify = false): SteerSummary | null {
    const current = steer
    if (current?.controller !== owner) return null
    const summary = endSteer(undefined, true)
    interruptMotion()
    void brake(owner)
    if (notify && summary) current.onEnd?.(summary)
    return summary
  }
  function steerWatchdog(owner: AbortController, wait = steerWatchdogMs) {
    return setTimeout(() => releaseSteer(owner, true), wait)
  }
  function stopSteer(mode: 'release' | 'center' = 'release'): SteerSummary | null {
    const current = steer
    if (!current) return null
    if (mode === 'release') return releaseSteer(current.controller)
    if (current.centering) return null
    // Crossing through zero is common during a reversal. Cancel old writes
    // now but retain exclusive ownership until a new vector or a short brake
    // deadline. Release, explicit stop, obstruction and close bypass the wait.
    current.centering = true
    if (current.timer !== undefined) clearTimeout(current.timer)
    clearTimeout(current.watchdog)
    const now = performance.now()
    current.expiresAt = Math.min(current.expiresAt, now + steerCenterGraceMs)
    current.watchdog = steerWatchdog(current.controller, Math.max(0, Math.ceil(current.expiresAt - now)))
    current.controller.abort()
    return null
  }
  function stop(reason: unknown = new Error('Pocket session stopped')) {
    if (lifetime.signal.aborted) return
    const wasMoving = Boolean(active || steer)
    clearTrackingTimer()
    clearSoftLimits()
    lifetime.abort(reason)
    active?.abort(reason)
    if (steer) endSteer(reason instanceof GimbalFault ? reason : undefined, true)
    if (wasMoving && armed && (!active || !brakes.has(active))) interruptMotion()
  }
  const onFrame = (bytes: Uint8Array, channel: 'FFF4' | 'FFF5' = 'FFF4', received?: Stamp) => {
    if (lifetime.signal.aborted) return
    try {
      const now=clock()
      if(received && (received.epoch!==epoch || !Number.isFinite(received.atMs) || received.atMs>now || now-received.atMs>motionLimits.telemetryAgeMs))return
      for (const frame of streams[channel].push(bytes)) {
        if (closing.signal.aborted && !(frame.sender === 4 && frame.cmdSet === 4 && frame.cmdId === 0x0c && (frame.flags & 0x80))) continue
        const attitude = readAttitude(frame)
        if (attitude) {
          // Ignore duplicated or reordered pushes; support 16-bit sequence rollover.
          if (lastPoseSeq !== undefined) {
            const advance = (frame.seq - lastPoseSeq) & 0xffff
            if (advance === 0 || advance >= 0x8000) continue
          }
          lastPoseSeq = frame.seq
          pose = { ...attitude, atMs: received?.atMs ?? now }
          if (attitude.gimbalMode === 'follow' || attitude.gimbalMode === 'fpv') {
            lastNonLockGimbalMode = attitude.gimbalMode
          }
          if (!poseLogged) {
            poseLogged = true
            port.trace?.({level:'info', category:'gimbal', event:'pose.first', fields:{
              route:port.route ?? 'ble', yaw:attitude.yawDeg, pitch:attitude.pitchDeg, roll:attitude.rollDeg,
              yawRel:attitude.yawRelativeDeg, gimbalMode:attitude.gimbalMode, motorBit:attitude.motorReady,
              blocked:attitude.blocked, limit:attitude.limit, resetting:attitude.resetting,
              ...(attitude.ctrlByte !== undefined ? {ctrl:'0x'+attitude.ctrlByte.toString(16).padStart(2,'0')} : {}),
              ...(attitude.flagsByte !== undefined ? {flags:'0x'+attitude.flagsByte.toString(16).padStart(2,'0')} : {}),
              ...(attitude.payloadLen !== undefined ? {payloadLen:attitude.payloadLen} : {}),
              ...(attitude.i16At20Deg !== undefined ? {i16At20:attitude.i16At20Deg} : {}),
              ...(attitude.raw24Hex ? {raw24:attitude.raw24Hex} : {}),
            }})
          }
          port.attitudeChanged?.(displayAttitude(pose))
          // Only these 04/05 fields participate in the device snapshot's comparison.
          // Keep every raw pose for the motor watchdog, limits and settle witness.
          if (!lastDevicePose || pose.gimbalMode !== lastDevicePose.gimbalMode ||
              Math.round(pose.yawRelativeDeg) !== Math.round(lastDevicePose.yawRelativeDeg) ||
              pose.yawLimit !== lastDevicePose.yawLimit || pose.pitchLimit !== lastDevicePose.pitchLimit ||
              pose.rollLimit !== lastDevicePose.rollLimit) emitDeviceTelemetry()
          if (active || steer) {
            // A single BLE notification may also carry a control ACK after this pose.
            if (pose.blocked) { blockMotion(new GimbalFault('blocked')); continue }
            if (active && updateAndCheckNewAxisLimit(pose)) {
              active.abort(makeLimitFault(pose, activeLimitCtx?.requested, activeLimitCtx?.origin))
              continue
            }
            if (pose.limit && steer && !steer.centering) {
              const steerFault = motionPoseFault(pose, {
                kind: 'gimbalVelocity', yawDps: steer.yawDps, pitchDps: steer.pitchDps, rollDps: 0, enable: true,
              })
              if (steerFault) {
                endSteer(steerFault)
                continue
              }
            }
            if (steer && !steer.centering) {
              updateAxisSoftLimit(steer, pose, {
                axis: 'yaw', dps: steer.yawDps, deg: normalizeYawTravel(pose.yawRelativeDeg),
                minEnd: motionLimits.minTargetYawDeg, maxEnd: motionLimits.maxTargetYawDeg,
                minOuter: -215, maxOuter: 40, stallKey: 'stallYaw',
              })
              updateAxisSoftLimit(steer, pose, {
                axis: 'pitch', dps: steer.pitchDps, deg: levelPitchDeg(pose),
                minEnd: motionLimits.minTargetPitchDeg, maxEnd: motionLimits.maxTargetPitchDeg,
                minOuter: -45, maxOuter: 55, stallKey: 'stallPitch',
              })
              const nextSoft: GimbalLimitAxis[] = []
              if (softLimitLatch.yaw) nextSoft.push('yaw')
              if (softLimitLatch.pitch) nextSoft.push('pitch')
              setSoftLimits(nextSoft, steer.onSoftLimit, pose)
            }
          } else {
            reconcileSoftLimitLatch(pose)
          }
          onPose?.(pose)
          continue
        }
        const bat = readBatteryTelemetry(frame)
        if (bat) {
          battery = bat
          if (!batteryLogged) {
            batteryLogged = true
            port.trace?.({level:'info', category:'telemetry', event:'battery.first', fields:{
              route:port.route ?? 'ble', percent:bat.batteryPercent, charging:bat.charging ?? 'n/a',
              tempC:bat.temperatureC ?? 'n/a',
              overheat:bat.overheat ?? false, voltageMv:bat.voltageMv ?? 'n/a', currentMa:bat.currentMa ?? 'n/a',
              payloadLen:bat.payloadLen, raw24:bat.raw24Hex,
            }})
          }
          emitDeviceTelemetry()
          continue
        }
        const cam = readCameraStatus(frame)
        if (cam) {
          cameraStatus = cam
          if (!cameraStatusLogged) {
            cameraStatusLogged = true
            port.trace?.({level:'info', category:'telemetry', event:'camera.status_first', fields:{
              route:port.route ?? 'ble', flags:'0x'+cam.flags32.toString(16).padStart(8,'0'),
              recording:cam.recording, playback:cam.playback,
              captureMode:cam.captureMode ?? (cam.captureModeCode !== null ? '0x'+cam.captureModeCode.toString(16) : 'n/a'),
              payloadLen:cam.payloadLen, raw16:cam.raw16Hex,
            }})
          }
          emitDeviceTelemetry()
          continue
        }
        const sd = readStorageTelemetry(frame)
        if (sd) {
          storage = sd
          if (!storageLogged) {
            storageLogged = true
            port.trace?.({level:'info', category:'telemetry', event:'storage.first', fields:{
              route:port.route ?? 'ble', sdPresent:sd.sdPresent,
              ...(sd.sdTotalMb !== null ? { totalMb: sd.sdTotalMb, freeMb: sd.sdFreeMb } : {}),
              payloadLen:sd.payloadLen, raw24:sd.raw24Hex,
            }})
          }
          emitDeviceTelemetry()
          continue
        }
        const trk = readTrackingTelemetry(frame)
        if (trk) {
          // Ignore trailing in-flight 02/89 packets briefly after an explicit stop command.
          if (trk.active && (performance.now() < trackingStopGuardUntilWall ||
              (received && received.atMs <= trackingStopAtMs))) continue
          tracking = {
            active: trk.active,
            centerX: trk.centerX,
            centerY: trk.centerY,
            width: trk.width,
            height: trk.height,
          }
          if (trk.active) {
            trackingAtMs = received?.atMs ?? now
            armTrackingWatchdog(trackingPushStaleMs)
          } else {
            clearTrackingTimer()
            trackingAtMs = undefined
          }
          if (!trackingLogged) {
            trackingLogged = true
            port.trace?.({level:'info', category:'telemetry', event:'tracking.first', fields:{
              route:port.route ?? 'ble', active:trk.active,
              cx:trk.centerX, cy:trk.centerY, w:trk.width, h:trk.height,
              flags:'0x'+trk.flagsByte.toString(16).padStart(2,'0'),
              payloadLen:trk.payloadLen, raw24:trk.raw24Hex,
            }})
          }
          emitDeviceTelemetry()
          continue
        }
        if (frame.version === 1 && frame.receiver === 2 && (frame.flags & 0x80) !== 0) {
          const ctrlKey = `${frame.sender}:${frame.cmdSet}:${frame.cmdId}:${frame.seq}`
          const waiter = pendingControls.get(ctrlKey)
          if (waiter) {
            pendingControls.delete(ctrlKey)
            waiter({ status: frame.payload.length >= 1 ? frame.payload[0] : undefined, payload: frame.payload })
            continue
          }
          if (frame.sender === 4 && frame.cmdSet === 4) {
            // Live-verified on Pocket 3 (01.07.05.01): 04/0C returns 2-byte ACK [status, 0x00];
            // 04/14 and 04/4C return 1-byte ACK [status].
            const statusByte = frame.payload.length === 1 || (frame.cmdId === 0x0c && frame.payload.length === 2 && frame.payload[1] === 0)
              ? frame.payload[0]
              : undefined
            if (steer && !steer.centering && frame.cmdId === 0x0c && steer.pendingSeqs.has(frame.seq)) {
              steer.pendingSeqs.delete(frame.seq)
              if (statusByte === 0) {
                steer.acked++
                if (steer.lastStep?.seq === frame.seq) steer.lastStep.accepted = true
                steer.scheduleNext()
              } else if (statusByte === 0xd7) steer.busy++
              else endSteer(statusByte === undefined ? new GimbalFault('malformed') : new GimbalFault('rejected', statusByte))
            } else {
              onAck?.(frame.cmdId, frame.seq, statusByte)
            }
          }
        }
      }
    } catch (error) { stop(error) }
  }
  const unsubscribe = port.route === 'sta' ? port.onSta((frame, stamp)=>onFrame(frame,'FFF4',stamp)) : port.onBle(onFrame)

  function status(): Status {
    const base = port.status()
    const now = port.now()
    const camParams = cameraParamsSnapshot()
    const savedPoses = presetPosesSnapshot()
    const trackingStale = Boolean(
      tracking?.active && trackingAtMs !== undefined && now.epoch === epoch &&
      Number.isFinite(now.atMs) && now.atMs >= trackingAtMs && now.atMs - trackingAtMs > trackingStaleBudgetMs,
    )
    const effectiveTracking = trackingStale
      ? { active: false, centerX: 0, centerY: 0, width: 0, height: 0 }
      : (tracking ? { ...tracking } : null)
    const extras = {
      batteryPercent: battery?.batteryPercent ?? base.batteryPercent,
      batteryCharging: battery?.charging ?? base.batteryCharging ?? null,
      temperatureC: battery?.temperatureC ?? base.temperatureC,
      overheat: battery?.overheat ?? base.overheat,
      ...(cameraStatus ? { camera: { recording: cameraStatus.recording, playback: cameraStatus.playback, captureMode: cameraStatus.captureMode } } : {}),
      ...(camParams ? { cameraParams: camParams } : {}),
      ...(storage ? { sdPresent: storage.sdPresent, ...(storage.sdFreeMb !== null ? { sdFreeMb: storage.sdFreeMb, sdTotalMb: storage.sdTotalMb } : {}) } : {}),
      ...(presets.size ? { presets: presetSlots.filter(s => presets.has(s)) } : {}),
      ...(savedPoses ? { presetPoses: savedPoses } : {}),
      ...(effectiveTracking ? { tracking: effectiveTracking } : {}),
      rotationSpeedDegPerSec,
      steerCurve,
      privacyPaused: port.isPrivacyPaused?.() === true,
      rotationSpeedBounds,
      gimbalLimits: gimbalControlLimits,
      limitAxes: pose ? activeLimitAxes(pose) : [],
      ...(softLimitAxes.length ? { softLimitAxes: [...softLimitAxes] } : {}),
    }
    if (!freshPose(pose, now, base)) {
      return { ...base, ...extras, attitude: null }
    }
    return {
      ...base,
      ...extras,
      attitude: displayAttitude(pose),
      gimbalMode: pose.gimbalMode,
      yawRelativeDeg: Math.round(normalizeYawTravel(pose.yawRelativeDeg) * 10) / 10,
    }
  }

  async function image(view: 'stable' | 'recent', after: number | null, signal: AbortSignal) {
    connected(false)
    signal.throwIfAborted()
    clock()
    const result = await cancellable(port.image(view, after, signal), signal)
    signal.throwIfAborted()
    const now = clock()
    connected(false)
    const earliest = result.captureEarliestMs
    if (result.epoch !== epoch || !Number.isFinite(result.receivedAtMs) || result.receivedAtMs > now ||
        (earliest !== null && (!Number.isFinite(earliest) || earliest > result.receivedAtMs)) ||
        (after !== null && (earliest === null || earliest <= after))) {
      throw new Error('No proven fresh frame from this stream')
    }
    const attachment = result.attachment
    if (!attachment || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId.trim() ||
        attachment.mediaType !== 'image/jpeg' ||
        ![attachment.width, attachment.height, attachment.bytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('Capture lacks a usable image attachment')
    }
    return result
  }

  // Live-verified on Pocket 3 (01.07.05.01):
  // - Follow / Tilt-Locked (04/4C 02 08): 04/14 yaw sign is inverted (+wireYaw => -dYawRel / pan right).
  // - FPV (04/4C 01 08): 04/14 yaw sign is direct (-wireYaw => -dYawRel / pan right).
  // - Lock (04/4C 00 08): firmware preserves the yaw sign of whichever non-lock mode (follow vs fpv)
  //   preceded Lock! Tracking lastNonLockGimbalMode from 04/05 keeps all 4 modes 100% consistent.
  // - Pitch wire sign is inverted relative to levelPitchDeg (-i16@20, +up/-down) in all 4 modes:
  //   live-verified 04/14 wire +pitch tilts DOWN (-dLevelPitch, +dI16At20) and -pitch tilts UP (+dLevelPitch).
  const shouldInvertWireYaw = (p: Pose) =>
    p.gimbalMode === 'follow' || (p.gimbalMode === 'lock' && lastNonLockGimbalMode === 'follow')
  const wireAngleYaw = (yawDeg: number, p: Pose) =>
    yawDeg === 0 ? 0 : (shouldInvertWireYaw(p) ? -yawDeg : yawDeg)
  const wireAnglePitch = (pitchDeg: number) =>
    pitchDeg === 0 ? 0 : -pitchDeg

  async function runMotion<T>(command: Motion, signal: AbortSignal,
    complete: (settled: Stamp, signal: AbortSignal) => Promise<T>, manual = false) {
    signal.throwIfAborted()
    checkMotion()
    if (!armed) throw new Error('Motion requires explicit execute and risk confirmation')
    if (active || steer) throw new GimbalFault('busy')
    const now = clock()
    const minInterval = manual ? 200 : motionLimits.minIntervalMs
    if (now - lastWriteMs < minInterval) throw new GimbalFault('throttle')
    if (!pose) throw new GimbalFault('missing')
    if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    const fault = motionPoseFault(pose, command)
    if (fault) throw fault
    if (pose.resetting) throw new GimbalFault('reset')
    const origin = pose
    const seq = moveSeq = (moveSeq + 1) & 0xffff
    const wireCommand: Motion = command.kind === 'angle'
      ? { ...command, yawDeg: wireAngleYaw(command.yawDeg, origin), pitchDeg: wireAnglePitch(command.pitchDeg) }
      : command
    const frame = buildCommand(wireCommand, seq)
    const cmdHex = command.kind === 'recenter' ? '04/4C' : '04/14'
    const seqHex = '0x' + seq.toString(16).padStart(4, '0')
    const route = port.route ?? 'ble'
    const source = manual ? 'manual' : 'tool'
    const wallStart = performance.now()
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal, lifetime.signal])
    active = controller
    clearSoftLimits()
    resetInitialLimits(origin)
    activeLimitCtx = {
      origin,
      ...(command.kind === 'angle'
        ? { requested: { yawDeg: command.yawDeg, pitchDeg: command.pitchDeg, rollDeg: command.rollDeg ?? 0 } }
        : {}),
    }
    lastWriteMs = now
    motionGen++
    let resolveSettled!: (stamp: Stamp) => void
    const settledPromise = new Promise<Stamp>(resolve => { resolveSettled = resolve })
    const witness = new MotionWitness(origin, command, now)
    const plannedAngle = command.kind === 'angle'
      ? boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps, command.rollDeg ?? 0)
      : null
    const motionTimeoutMs = plannedAngle
      ? Math.min(20000, Math.max(motionLimits.timeoutMs, plannedAngle.durationTicks * 100 + 3000))
      : motionLimits.timeoutMs
    let written = false, accepted = false
    let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      controller.abort(new GimbalFault(accepted ? 'settle' : written ? 'ack' : 'write'))
    }, motionTimeoutMs)
    let frameDeadline: ReturnType<typeof setTimeout> | undefined
    const guard = monitorMotion(controller)
    let candidate: Pose | undefined, positionAtSettle: Pose | undefined
    function finishIfConfirmed() {
      if (candidate && accepted && !positionAtSettle) {
        positionAtSettle = candidate
        resolveSettled({ epoch, atMs: candidate.atMs })
      }
    }
    onPose = p => {
      if (p.atMs <= now) return
      if (positionAtSettle) {
        if (p.resetting || !posesNear(positionAtSettle, p)) controller.abort(driftFault(activeLimitCtx, positionAtSettle, p))
      } else {
        try {
          candidate = witness.observe(p) ? p : undefined
          finishIfConfirmed()
        } catch (error) { controller.abort(error) }
      }
    }
    onAck = (id, replySeq, result) => {
      if (seq !== replySeq || id !== commandRegistry[command.kind].cmdId) return
      const ok = result === 0
      port.trace?.({
        level: ok ? 'info' : 'warn', category: 'gimbal', event: 'gimbal.ack',
        fields: {
          source, route, cmd: cmdHex, seq: seqHex, ok, rttMs: Math.round(performance.now() - wallStart),
          status: result === undefined ? 'malformed' : '0x' + result.toString(16).padStart(2, '0'),
        },
      })
      if (!ok) {
        if (result !== undefined && !accepted) issuedMotion = undefined
        controller.abort(result === undefined ? new GimbalFault('malformed') : new GimbalFault('rejected',result))
        return
      }
      accepted = true
      if (activeLimitCtx) activeLimitCtx.acknowledged = true
      finishIfConfirmed()
    }
    port.trace?.({
      level: 'info', category: 'gimbal', event: 'gimbal.tx',
      fields: {
        source, route, cmd: cmdHex, seq: seqHex, bytes: frame.length, gimbalMode: origin.gimbalMode,
        ...(command.kind === 'recenter'
          ? { mode: command.mode }
          : command.kind === 'angle'
            ? { yaw: command.yawDeg, wireYaw: wireCommand.kind === 'angle' ? wireCommand.yawDeg : command.yawDeg,
                pitch: command.pitchDeg, wirePitch: wireCommand.kind === 'angle' ? wireCommand.pitchDeg : command.pitchDeg,
                ...(command.rollDeg ? { roll: command.rollDeg } : {}),
                rateDps: plannedAngle!.rateDps, durationTicks: plannedAngle!.durationTicks }
            : {}),
        originYawRel: origin.yawRelativeDeg, originPitch: levelPitchDeg(origin),
        ...(origin.i16At20Deg !== undefined ? { originI16At20: origin.i16At20Deg } : {}),
      },
    })
    try {
      port.motionMask(true)
      combined.throwIfAborted()
      try {
        issuedMotion = controller
        await cancellable(port.route === 'sta' ? port.writeSta(frame, combined) : port.writeBle(frame, combined), combined)
        written = true
      } catch {
        combined.throwIfAborted()
        throw new GimbalFault('write')
      }
      const settled = await cancellable(settledPromise, combined)
      issuedMotion = undefined
      clearTimeout(deadline); deadline = undefined
      lastSettledMs = settled.atMs
      const endPose = positionAtSettle ?? pose ?? origin
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.settled',
        fields: {
          source, route, cmd: cmdHex, seq: seqHex, ms: Math.round(performance.now() - wallStart),
          endYawRel: Math.round(normalizeYawTravel(endPose.yawRelativeDeg) * 10) / 10, endPitch: endPose.pitchDeg,
          dYawRel: Math.round(yawDeltaWithinTravel(endPose.yawRelativeDeg, origin.yawRelativeDeg) * 10) / 10,
          dPitch: Math.round((endPose.pitchDeg - origin.pitchDeg) * 10) / 10,
          ...(endPose.i16At20Deg !== undefined && origin.i16At20Deg !== undefined
            ? { endI16At20: endPose.i16At20Deg, dI16At20: Math.round((endPose.i16At20Deg - origin.i16At20Deg) * 10) / 10 }
            : {}),
        },
      })
      // Separate post-settle frame confirmation budget so calibrated receiver delay (e.g. 2500ms) cannot starve motion.
      const frameWaitMs = Math.max(motionLimits.timeoutMs, (port.frameDelayMs ?? 0) + 3000)
      frameDeadline = setTimeout(() => {
        controller.abort(new Error('No confirmed post-settle frame within timeout'))
      }, frameWaitMs)
      const result = await complete(settled, combined)
      combined.throwIfAborted()
      return result
    } catch (err) {
      const latestPose = pose ?? origin
      // Obstruction latches motion until reconnect. A travel limit only halts the current action.
      const terminalFault = err instanceof GimbalFault && (err.code === 'blocked' || err.code === 'link')
      port.trace?.({
        level: 'warn', category: 'gimbal', event: 'gimbal.fail',
        fields: {
          source, route, cmd: cmdHex, seq: seqHex, ms: Math.round(performance.now() - wallStart),
          fault: err instanceof GimbalFault ? err.code : 'error',
          ...(err instanceof GimbalFault && err.status !== undefined
            ? { status: '0x' + err.status.toString(16).padStart(2, '0') } : {}),
          written, accepted, terminal: terminalFault,
          endYawRel: latestPose.yawRelativeDeg, endPitch: latestPose.pitchDeg,
          ...(latestPose.i16At20Deg !== undefined ? { endI16At20: latestPose.i16At20Deg } : {}),
        },
      })
      failMotion(controller, err)
      throw err
    } finally {
      clearTimeout(deadline)
      clearTimeout(frameDeadline)
      clearInterval(guard)
      active = undefined
      issuedMotion = undefined
      resetInitialLimits()
      activeLimitCtx = undefined
      onPose = undefined
      onAck = undefined
      if (!lifetime.signal.aborted) port.motionMask(false)
    }
  }

  async function observedFrame(settled: Stamp, signal: AbortSignal) {
    const frame = await image('stable', settled.atMs, signal)
    // Motion guards keep verifying pose through attachment/caption processing.
    // A slow caption can therefore still describe this same settled position.
    const attitude = currentObservationAttitude()
    if (!attitude) throw new GimbalFault('stale')
    return { settled, frame: { ...frame, attitude } }
  }

  // Compare against the last issued logical direction, not an intermediate
  // keepalive or the mode-dependent signs on the wire. Ignore center jitter.
  function turnedAround(s: NonNullable<typeof steer>) {
    if (!s.lastStep) return false
    const { yawDps, pitchDps } = s.lastStep
    const dot = yawDps * s.yawAxis + pitchDps * s.pitchAxis
    const cross = yawDps * s.pitchAxis - pitchDps * s.yawAxis
    // The opposite 45-degree cone (at least a 135-degree change).
    return Math.hypot(s.yawAxis, s.pitchAxis) >= 0.2 && dot < 0 && Math.abs(cross) <= -dot
  }

  function manualSteer(
    yawAxis: number,
    pitchAxis: number,
    onEnd?: (summary: SteerSummary) => void,
    onSoftLimit?: (info: SoftLimitInfo) => void,
  ) {
    checkMotion()
    if (!armed) throw new Error('Motion requires explicit execute and risk confirmation')
    if (active) throw new GimbalFault('busy')
    const now = clock()
    if (!pose) throw new GimbalFault('missing')
    if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    const nowWall = performance.now()
    if (steer && nowWall >= steer.expiresAt) {
      releaseSteer(steer.controller, true)
      throw new GimbalFault('busy')
    }
    const initialPlan = steerVelocityPlan(yawAxis, pitchAxis, rotationSpeedDegPerSec, {
      curve: steerCurve,
      holdMs: steer && !steer.centering ? nowWall - steer.startedWall : 0,
    })
    const fault = motionPoseFault(pose, {
      kind: 'gimbalVelocity', yawDps: initialPlan.yawDps, pitchDps: initialPlan.pitchDps, rollDps: 0, enable: true,
    })
    if (fault) throw fault
    if (pose.resetting) throw new GimbalFault('reset')
    if (steer && !steer.centering && steer.curve === steerCurve) {
      const reversed = (steer.yawSign !== 0 && initialPlan.yawSign === -steer.yawSign)
        || (steer.pitchSign !== 0 && initialPlan.pitchSign === -steer.pitchSign)
      if (reversed) steer.startedWall = nowWall
      const changedVelocity = !steer.lastStep
        || Math.abs(initialPlan.yawDps - steer.lastStep.yawDps) >= 1.5
        || Math.abs(initialPlan.pitchDps - steer.lastStep.pitchDps) >= 1.5
      steer.yawAxis = yawAxis
      steer.pitchAxis = pitchAxis
      steer.yawSign = initialPlan.yawSign
      steer.pitchSign = initialPlan.pitchSign
      steer.yawDps = initialPlan.yawDps
      steer.pitchDps = initialPlan.pitchDps
      steer.rateDps = initialPlan.rateDps
      if (reversed || turnedAround(steer)) {
        // Revoke this direction's unconfirmed STA retries and update velocity immediately.
        if (steer.staWrites && [...steer.pendingSeqs.values()].includes(steer.staWrites.signal)) {
          const previous = steer.staWrites
          steer.staWrites = undefined
          previous.abort()
        }
        steer.pendingImmediate = true
        steer.regularAt = nowWall
      } else if (changedVelocity) {
        const fastAt = lastSteerWriteAt + motionLimits.steerVelocityChangeMinMs
        if (fastAt < steer.regularAt) steer.regularAt = fastAt
      }
      steer.expiresAt = nowWall + steerWatchdogMs
      steer.scheduleNext()
      clearTimeout(steer.watchdog)
      steer.watchdog = steerWatchdog(steer.controller)
      if (onEnd) steer.onEnd = onEnd
      if (onSoftLimit) steer.onSoftLimit = onSoftLimit
      return
    }
    if (steer) endSteer(undefined, true)
    const origin = pose
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, lifetime.signal])
    const route = port.route ?? 'ble'
    motionGen++
    port.motionMask(true)
    port.trace?.({
      level: 'info', category: 'gimbal', event: 'gimbal.steer_start',
      fields: {
        route, mode: '04/0C', gimbalMode: origin.gimbalMode, curve: steerCurve,
        yawDps: initialPlan.yawDps, wireYawDps: wireAngleYaw(initialPlan.yawDps, origin),
        pitchDps: initialPlan.pitchDps, rateDps: initialPlan.rateDps,
        intervalMs: initialPlan.intervalMs,
        originYawRel: origin.yawRelativeDeg, originPitch: origin.pitchDeg,
        ...(origin.i16At20Deg !== undefined ? { originI16At20: origin.i16At20Deg } : {}),
      },
    })
    const scheduleNext = () => {
      const current = steer
      if (!current || current.controller !== controller || combined.aborted || current.inFlight) return
      const wallNow = performance.now()
      const deadline = current.pendingImmediate ? wallNow : current.regularAt
      if (deadline <= wallNow) {
        if (current.timer !== undefined) { clearTimeout(current.timer); current.timer = undefined }
        current.nextStepAt = deadline
        sendStep()
        return
      }
      if (current.timer !== undefined && current.nextStepAt === deadline) return
      if (current.timer !== undefined) clearTimeout(current.timer)
      current.nextStepAt = deadline
      current.timer = setTimeout(sendStep, Math.max(1, Math.ceil(deadline - wallNow)))
    }
    const sendStep = () => {
      const current = steer
      if (!current || current.controller !== controller || combined.aborted) return
      current.timer = undefined
      const wallNow = performance.now()
      if (wallNow >= current.expiresAt) { releaseSteer(controller, true); return }
      if (!current.pendingImmediate && wallNow < current.regularAt) { scheduleNext(); return }
      try { connected() } catch (err) { endSteer(err instanceof GimbalFault ? err : new GimbalFault('link')); return }
      let stepNow: number
      try { stepNow = clock() } catch { endSteer(new GimbalFault('link')); return }
      if (!pose || stepNow < pose.atMs || stepNow - pose.atMs > motionLimits.telemetryAgeMs) {
        endSteer(new GimbalFault('stale')); return
      }
      if (pose.blocked) { blockMotion(new GimbalFault('blocked')); return }
      if (pose.resetting) { endSteer(new GimbalFault('reset')); return }
      if (!current.lastStep || turnedAround(current)) current.startedWall = wallNow
      const stepPlan = steerVelocityPlan(current.yawAxis, current.pitchAxis, rotationSpeedDegPerSec, {
        curve: current.curve,
        holdMs: wallNow - current.startedWall,
      })
      current.yawDps = stepPlan.yawDps
      current.pitchDps = stepPlan.pitchDps
      current.rateDps = stepPlan.rateDps
      const pf = motionPoseFault(pose, {
        kind: 'gimbalVelocity', yawDps: stepPlan.yawDps, pitchDps: stepPlan.pitchDps, rollDps: 0, enable: true,
      })
      if (pf) { endSteer(pf); return }
      const seq = moveSeq = (moveSeq + 1) & 0xffff
      // Live-verified on Pocket 3 (01.07.05.01): 04/0C shares 04/14's mode-dependent yaw sign
      // (follow/tilt_locked/lock-after-follow inverted, fpv/lock-after-fpv direct) and uses
      // direct pitch sign (+pitch tilts UP) across all modes, with built-in ~500 ms firmware auto-stop.
      const frame = buildCommand({
        kind: 'gimbalVelocity',
        yawDps: wireAngleYaw(stepPlan.yawDps, pose),
        pitchDps: stepPlan.pitchDps,
        rollDps: 0,
        enable: true,
      }, seq)
      if (current.pendingSeqs.size >= 8) {
        const oldest = current.pendingSeqs.keys().next().value
        if (oldest !== undefined) current.pendingSeqs.delete(oldest)
      }
      const group = route === 'sta' ? (current.staWrites ??= new AbortController()) : undefined
      current.pendingSeqs.set(seq, group?.signal ?? combined)
      current.steps++
      current.inFlight = true
      current.pendingImmediate = false
      current.lastStep = { yawDps: stepPlan.yawDps, pitchDps: stepPlan.pitchDps, seq, accepted: false }
      lastSteerWriteAt = performance.now()
      current.regularAt = lastSteerWriteAt + stepPlan.intervalMs
      current.nextStepAt = current.regularAt
      motionGen++
      const sendSignal = group ? AbortSignal.any([combined, group.signal]) : combined
      let write: Promise<void>
      try {
        write = port.route === 'sta' ? port.writeSta(frame, sendSignal) : port.writeBle(frame, sendSignal)
      } catch {
        endSteer(new GimbalFault('write'))
        return
      }
      void cancellable(write, combined).catch(error => {
        if (group?.signal.aborted) return
        if (steer?.controller === controller && !combined.aborted) endSteer(new GimbalFault('write'))
      }).finally(() => {
        if (steer?.controller === controller) {
          steer.inFlight = false
          scheduleNext()
        }
      })
    }
    const watchdog = steerWatchdog(controller)
    const startedWall = performance.now()
    steer = {
      yawAxis, pitchAxis,
      yawSign: initialPlan.yawSign, pitchSign: initialPlan.pitchSign,
      yawDps: initialPlan.yawDps, pitchDps: initialPlan.pitchDps,
      rateDps: initialPlan.rateDps, curve: steerCurve, startedWall,
      expiresAt: startedWall + steerWatchdogMs, regularAt: startedWall, nextStepAt: startedWall, origin,
      steps: 0, acked: 0, busy: 0, inFlight: false, centering: false, pendingImmediate: true, pendingSeqs: new Map(),
      timer: undefined, scheduleNext, watchdog, controller, onEnd, onSoftLimit,
    }
    sendStep()
  }

  async function sendControl(command: CameraControlCommand, signal: AbortSignal, label: string): Promise<Uint8Array> {
    signal.throwIfAborted()
    connected()
    const changesMotion = command.kind === 'trackBox' || command.kind === 'gimbalMode' ||
      command.kind === 'gimbalTiltLock' || command.kind === 'gimbalSpeed'
    if (changesMotion) {
      checkMotion()
      if (active || steer) throw new GimbalFault('busy')
    }
    if (!armed) throw new Error('Control requires explicit execute and risk confirmation')
    const entry = commandRegistry[command.kind]
    const seq = moveSeq = (moveSeq + 1) & 0xffff
    const frame = buildCommand(command, seq)
    const cmdHex = entry.cmdSet.toString(16).padStart(2, '0').toUpperCase() + '/' +
      entry.cmdId.toString(16).padStart(2, '0').toUpperCase()
    const seqHex = '0x' + seq.toString(16).padStart(4, '0')
    const route = port.route ?? 'ble'
    const ctrlKey = `${entry.receiver}:${entry.cmdSet}:${entry.cmdId}:${seq}`
    const started = performance.now()
    const bounded = AbortSignal.any([signal, control.signal, closing.signal, lifetime.signal, AbortSignal.timeout(2500)])
    let resolveAck!: (reply: { status: number | undefined; payload: Uint8Array }) => void
    const ackPromise = new Promise<{ status: number | undefined; payload: Uint8Array }>(r => { resolveAck = r })
    pendingControls.set(ctrlKey, resolveAck)
    port.trace?.({
      level: 'info', category: 'duml', event: 'duml.ctrl_tx',
      fields: { route, cmd: cmdHex, receiver: '0x' + entry.receiver.toString(16).padStart(2, '0'), seq: seqHex, label },
    })
    try {
      if (changesMotion) changingMotionControl = true
      const write = port.route === 'sta' ? port.writeSta(frame, bounded) : port.writeBle(frame, bounded)
      await cancellable(write, bounded)
      const reply = await cancellable(ackPromise, bounded)
      const rttMs = Math.round(performance.now() - started)
      const ok = reply.status === 0
      const statusHex = reply.status === undefined ? 'empty' : '0x' + reply.status.toString(16).padStart(2, '0')
      port.trace?.({
        level: ok ? 'info' : 'warn', category: 'duml', event: 'duml.ctrl_ack',
        fields: { route, cmd: cmdHex, seq: seqHex, label, ok, statusHex, len: reply.payload.length, rttMs },
      })
      if (!ok) {
        throw new Error(`相机拒绝 ${cmdHex}（${label}，状态 ${statusHex}）`)
      }
      return reply.payload
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('相机拒绝 '))) {
        port.trace?.({
          level: 'warn', category: 'duml', event: 'duml.ctrl_fail',
          fields: { route, cmd: cmdHex, seq: seqHex, label, ms: Math.round(performance.now() - started) },
        })
      }
      throw error
    } finally {
      if (changesMotion) changingMotionControl = false
      pendingControls.delete(ctrlKey)
    }
  }

  async function sendControlFrame(
    receiver: number,
    cmdSet: number,
    cmdId: number,
    seq: number,
    frame: Uint8Array,
    combined: AbortSignal,
    allowBusy = false,
    ackTimeoutMs = 2000,
    onSent?: () => void,
  ): Promise<boolean> {
    const ctrlKey = `${receiver}:${cmdSet}:${cmdId}:${seq}`
    const request = new AbortController()
    const owner = AbortSignal.any([combined, request.signal])
    let resolveAck!: (reply: { status: number | undefined; payload: Uint8Array }) => void
    const ackPromise = new Promise<{ status: number | undefined; payload: Uint8Array }>(r => { resolveAck = r })
    pendingControls.set(ctrlKey, resolveAck)
    try {
      const write = port.route === 'sta' ? port.writeSta(frame, owner) : port.writeBle(frame, owner)
      await cancellable(write, owner)
      onSent?.()
      const reply = await cancellable(ackPromise, AbortSignal.any([owner, AbortSignal.timeout(ackTimeoutMs)]))
      const validReplyLen = reply.payload.length === 1 ||
        (cmdSet === 4 && cmdId === 0x0c && reply.payload.length === 2 && reply.payload[1] === 0)
      if (!validReplyLen) throw new GimbalFault('malformed')
      if (reply.status !== 0 && !(allowBusy && reply.status === 0xd7)) {
        throw new GimbalFault(reply.status === undefined ? 'malformed' : 'rejected', reply.status)
      }
      return reply.status === 0
    } finally {
      pendingControls.delete(ctrlKey)
      // In particular, retire an unacknowledged velocity command before queuing its brake.
      request.abort()
    }
  }

  function brake(controller: AbortController): Promise<BrakeResult> {
    const existing = brakes.get(controller)
    if (existing) return existing
    // Cancellation, a fault and the velocity loop's finally may all arrive together.
    // One independent, bounded zero-velocity write per operation. An ACK confirms
    // receipt of that instruction, not measured mechanical standstill.
    const pending = sendBrake().then(result => {
      if (braking === pending) {
        braking = undefined
        retryBrake = result !== 'acked'
        invalidateView()
      }
      return result
    })
    brakes.set(controller, pending)
    braking = pending
    return pending
  }

  async function sendBrake(): Promise<BrakeResult> {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), 600)
    let sent = false
    try {
      connected(true, true)
      const signal = AbortSignal.any([lifetime.signal, deadline.signal])
      const seq = moveSeq = (moveSeq + 1) & 0xffff
      const frame = buildCommand({ kind: 'gimbalVelocity', yawDps: 0, pitchDps: 0, rollDps: 0, enable: false }, seq)
      await sendControlFrame(4, 4, 0x0c, seq, frame, signal, false, 600, () => { sent = true })
      return 'acked'
    } catch (err) {
      if (err instanceof GimbalFault && err.code === 'rejected') return 'rejected'
      return sent ? 'sent' : 'unconfirmed'
    } finally {
      clearTimeout(timer)
      deadline.abort()
    }
  }

  async function sendAngleStep(
    stepYaw: number,
    stepPitch: number,
    stepRoll: number,
    rateDps: number,
    currentPose: Pose,
    combined: AbortSignal,
    pacing: 'settle' | 'blend' | 'exact' = 'settle',
  ): Promise<boolean> {
    const stepCmd = {
      kind: 'angle' as const,
      yawDeg: stepYaw,
      pitchDeg: stepPitch,
      ...(stepRoll !== 0 ? { rollDeg: stepRoll } : {}),
      maxRateDps: rateDps,
    }
    const target = boundedAngle(stepYaw, stepPitch, rateDps, stepRoll)
    const seq = moveSeq = (moveSeq + 1) & 0xffff
    const frame = buildCommand({
      ...stepCmd,
      yawDeg: wireAngleYaw(target.yawDeg, currentPose),
      pitchDeg: wireAnglePitch(target.pitchDeg),
      ...(target.rollDeg !== 0 ? { rollDeg: target.rollDeg } : {}),
      maxRateDps: target.rateDps,
    }, seq)
    issuedMotion = active
    const accepted = await sendControlFrame(4, 4, 0x14, seq, frame, combined, true)
    if (!accepted) {
      await cancellable(new Promise<void>(r => setTimeout(r, 100)), combined)
      return false
    }
    if (activeLimitCtx) activeLimitCtx.acknowledged = true
    const stepMs = target.durationTicks * 100
    // Blend intermediate chunks smoothly (slight overlap like manualSteer), use exact stepMs for
    // zero-dwell pass-through waypoints, and keep +110 ms settle margin only for final/dwelled stops.
    const waitMs = pacing === 'blend'
      ? Math.max(80, stepMs - 30)
      : pacing === 'exact'
        ? stepMs
        : stepMs + 110
    await cancellable(new Promise<void>(r => setTimeout(r, waitMs)), combined)
    return true
  }

  // Normalize the measured pan only. A relative goal beyond mechanical travel
  // must never wrap around and be mistaken for a reachable opposite target.
  function nearTarget(yaw: number, pitch: number, roll?: number) {
    return (p: Pose) => Math.abs(normalizeYawTravel(p.yawRelativeDeg) - yaw) <= 1.5 &&
      Math.abs(levelPitchDeg(p) - pitch) <= 1.5 &&
      (roll === undefined || Math.abs(angleDifference(p.rollDeg, roll)) <= 1.5)
  }

  async function waitForPoseSettle(combined: AbortSignal, minWaitMs = 0, atTarget?: (p: Pose) => boolean): Promise<Stamp> {
    const started = clock()
    const settleStart = started + minWaitMs
    let stableSince: Pose | null = null
    let samples = 0
    let lastAtMs = -Infinity
    return new Promise<Stamp>((resolve, reject) => {
      if (combined.aborted) { reject(combined.reason); return }
      let settled = false
      const prevOnPose = onPose
      const cleanup = () => {
        clearTimeout(timeout)
        combined.removeEventListener('abort', onAbort)
        if (onPose === checkPose) onPose = prevOnPose
      }
      const onAbort = () => { cleanup(); reject(combined.reason) }
      const finish = (finalPose: Pose) => {
        if (settled) return
        settled = true
        cleanup()
        issuedMotion = undefined
        // The image can arrive much later. Keep observing through the handoff.
        onPose = p => {
          const outside = !!atTarget && !atTarget(p)
          if (p.resetting || !posesNear(finalPose, p) || outside) {
            active?.abort(driftFault(activeLimitCtx, finalPose, p, outside))
          }
        }
        resolve({ epoch, atMs: finalPose.atMs })
      }
      const checkPose = (p: Pose) => {
        prevOnPose?.(p)
        if (p.blocked) { cleanup(); reject(new GimbalFault('blocked')); return }
        if (updateAndCheckNewAxisLimit(p)) {
          cleanup()
          reject(makeLimitFault(p, activeLimitCtx?.requested, activeLimitCtx?.origin))
          return
        }
        if (p.atMs <= lastAtMs) return
        if (p.atMs - lastAtMs > motionLimits.telemetryAgeMs) stableSince = null
        lastAtMs = p.atMs
        if (p.atMs < settleStart || p.resetting || (atTarget && !atTarget(p))) {
          stableSince = null
          samples = 0
          return
        }
        if (stableSince === null || !posesNear(stableSince, p)) {
          stableSince = p
          samples = 1
          return
        }
        samples++
        if (samples >= 3 && p.atMs - stableSince.atMs >= motionLimits.dwellMs) {
          finish(p)
        }
      }
      const timeout = setTimeout(() => {
        // Fresh telemetry can still describe a moving gimbal. Only checkPose can prove dwell.
        cleanup()
        reject(new GimbalFault('settle'))
      }, minWaitMs + 2500)
      combined.addEventListener('abort', onAbort, { once: true })
      onPose = checkPose
    })
  }

  async function runExclusiveMotion<T>(
    opts: {
      timeoutMs: number
      enforceThrottle: boolean
      requested?: { yawDeg: number; pitchDeg: number; rollDeg: number }
      preflightCommand?: Motion
    },
    signal: AbortSignal,
    fn: (controller: AbortController, combined: AbortSignal, origin: Pose) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    checkMotion()
    if (!armed) throw new Error('Motion requires explicit execute and risk confirmation')
    if (active || steer) throw new GimbalFault('busy')
    const now = clock()
    if (opts.enforceThrottle && now - lastWriteMs < motionLimits.minIntervalMs) throw new GimbalFault('throttle')
    if (!pose) throw new GimbalFault('missing')
    if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    if (pose.blocked) throw new GimbalFault('blocked')
    if (pose.resetting) throw new GimbalFault('reset')
    if (opts.preflightCommand) {
      const fault = motionPoseFault(pose, opts.preflightCommand)
      if (fault) throw fault
    }
    const origin = pose
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal, lifetime.signal, AbortSignal.timeout(opts.timeoutMs)])
    active = controller
    clearSoftLimits()
    resetInitialLimits(origin)
    activeLimitCtx = { origin, ...(opts.requested ? { requested: opts.requested } : {}) }
    lastWriteMs = now
    motionGen++
    port.motionMask(true)
    const guard = monitorMotion(controller)
    try {
      const result = await fn(controller, combined, origin)
      combined.throwIfAborted()
      return result
    } catch (err) {
      failMotion(controller, err)
      throw err
    } finally {
      clearInterval(guard)
      active = undefined
      issuedMotion = undefined
      resetInitialLimits()
      activeLimitCtx = undefined
      onPose = undefined
      if (!lifetime.signal.aborted) port.motionMask(false)
    }
  }

  async function driveToAngleTarget(
    targetYawRel: number,
    targetPitch: number,
    rateDps: number,
    combined: AbortSignal,
    targetRoll?: number,
    originForLimit?: Pose,
    blendOut = false,
  ): Promise<void> {
    const requestedSummary = {
      yawDeg: Math.round(yawDeltaWithinTravel(targetYawRel, (originForLimit ?? pose)!.yawRelativeDeg) * 10) / 10,
      pitchDeg: Math.round((targetPitch - levelPitchDeg((originForLimit ?? pose)!)) * 10) / 10,
      rollDeg: targetRoll !== undefined
        ? Math.round(angleDifference(targetRoll, (originForLimit ?? pose)!.rollDeg) * 10) / 10
        : 0,
    }
    for (let stepIdx = 0; ; stepIdx++) {
      combined.throwIfAborted()
      connected()
      const stepNow = clock()
      if (!pose || stepNow < pose.atMs || stepNow - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
      if (pose.blocked) throw new GimbalFault('blocked')
      const dYaw = yawDeltaWithinTravel(targetYawRel, pose.yawRelativeDeg)
      const dPitch = targetPitch - levelPitchDeg(pose)
      const dRoll = targetRoll !== undefined ? angleDifference(targetRoll, pose.rollDeg) : 0
      if (Math.abs(dYaw) <= 1.5 && Math.abs(dPitch) <= 1.5 && Math.abs(dRoll) <= 1.5) break
      // Exhausting the correction budget is not evidence of reaching the target.
      if (stepIdx >= 24) throw new GimbalFault('settle')
      const stepsLeft = Math.max(
        1,
        Math.ceil(Math.abs(dYaw) / motionLimits.yawStepDeg),
        Math.ceil(Math.abs(dPitch) / motionLimits.pitchStepDeg),
        Math.ceil(Math.abs(dRoll) / motionLimits.rollStepDeg),
      )
      // Evenly split multi-step spans (e.g. 40° -> 20°+20° instead of 30°+10° slow tail).
      const stepYaw = Math.abs(dYaw) <= 0.5 ? 0 : Math.round((dYaw / stepsLeft) * 10) / 10
      const stepPitch = Math.abs(dPitch) <= 0.5 ? 0 : Math.round((dPitch / stepsLeft) * 10) / 10
      const stepRoll = Math.abs(dRoll) <= 0.5 ? 0 : Math.round((dRoll / stepsLeft) * 10) / 10
      if (stepYaw === 0 && stepPitch === 0 && stepRoll === 0) break
      const pf = motionPoseFault(pose, {
        kind: 'angle', yawDeg: stepYaw, pitchDeg: stepPitch,
        ...(stepRoll !== 0 ? { rollDeg: stepRoll } : {}), maxRateDps: rateDps,
      })
      if (pf) throw makeLimitFault(pose, requestedSummary, originForLimit ?? pose)
      const pacing = stepsLeft > 1 ? 'blend' : blendOut ? 'exact' : 'settle'
      const stepAccepted = await sendAngleStep(stepYaw, stepPitch, stepRoll, rateDps, pose, combined, pacing)
      if (stepAccepted && stepsLeft === 1 && blendOut) break
    }
  }

  async function gotoPreset(slot: PresetSlot, signal: AbortSignal): Promise<void> {
    const saved = presets.get(slot)
    if (!saved) throw new Error(`预设机位 ${slot} 尚未保存。`)
    await runExclusiveMotion({ timeoutMs: 45000, enforceThrottle: false }, signal, async (_c, combined, origin) => {
      const travel = Math.hypot(yawDeltaWithinTravel(saved.yawRelativeDeg, origin.yawRelativeDeg),
        saved.pitchDeg - levelPitchDeg(origin), angleDifference(saved.rollDeg ?? origin.rollDeg, origin.rollDeg))
      if (travel / rotationSpeedDegPerSec + 5 > 45) throw new Error('机位移动及转稳预计超过 45 秒，请分次移动。')
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.preset_goto',
        fields: {
          slot, targetYawRel: saved.yawRelativeDeg, targetPitch: saved.pitchDeg,
          originYawRel: origin.yawRelativeDeg, originPitch: levelPitchDeg(origin),
        },
      })
      await driveToAngleTarget(
        saved.yawRelativeDeg, saved.pitchDeg, rotationSpeedDegPerSec, combined,
        saved.rollDeg,
        origin,
      )
      if (issuedMotion) await waitForPoseSettle(combined, 0, nearTarget(saved.yawRelativeDeg, saved.pitchDeg, saved.rollDeg))
      lastSettledMs = clock()
      lastWriteMs = lastSettledMs
      motionGen++
    })
  }

  async function runGimbalPath(input: GimbalPathInput, signal: AbortSignal, reserveTurn?: () => void): Promise<GimbalPathResult> {
    const rateDps = input.speedDegPerSec !== undefined
      ? validateRotationSpeed(input.speedDegPerSec, 'speed_deg_per_sec')
      : rotationSpeedDegPerSec
    const defaultDwell = input.dwellMs ?? 600
    const loops = input.loops ?? 1
    if (!Number.isInteger(loops) || loops < 1 || loops > 5) throw new Error('Expected integer loops in [1, 5].')
    const points: { label: string; yawRelativeDeg: number; pitchDeg: number; rollDeg?: number; dwellMs: number }[] = []
    if (input.presets) {
      const refs = parsePresetPath(input.presets)
      if (!refs || input.waypoints) throw Error('请提供 2–6 个机位槽位或名称。')
      for (const ref of refs) {
        const slot = isPresetSlot(ref) ? ref : resolvePreset(presets, { action: 'goto', label: ref })
        const saved = presets.get(slot)
        if (!saved) throw new Error(`预设机位 ${slot} 尚未保存，无法加入巡航航迹。`)
        points.push({ label: slot, yawRelativeDeg: saved.yawRelativeDeg, pitchDeg: saved.pitchDeg, ...(saved.rollDeg !== undefined ? { rollDeg: saved.rollDeg } : {}), dwellMs: defaultDwell })
      }
    } else if (input.waypoints) {
      for (let i = 0; i < input.waypoints.length; i++) {
        const wp = input.waypoints[i]
        points.push({
          label: `WP${i + 1}`,
          yawRelativeDeg: wp.yawRelativeDeg,
          pitchDeg: wp.pitchDeg,
          ...(wp.rollDeg !== undefined ? { rollDeg: wp.rollDeg } : {}),
          dwellMs: wp.dwellMs ?? defaultDwell,
        })
      }
    }
    if (!points.length) throw new Error('巡航航迹至少需要一个有效机位点。')
    // Size timeout from actual angular travel distance, per-step settle overhead, and dwell durations.
    let estMoveMs = 0
    let prevYaw = pose ? pose.yawRelativeDeg : points[0].yawRelativeDeg
    let prevPitch = pose ? levelPitchDeg(pose) : points[0].pitchDeg
    let prevRoll = pose ? pose.rollDeg : (points[0].rollDeg ?? 0)
    for (let loopIdx = 0; loopIdx < loops; loopIdx++) {
      for (const pt of points) {
        const dy = Math.abs(yawDeltaWithinTravel(pt.yawRelativeDeg, prevYaw))
        const dp = Math.abs(pt.pitchDeg - prevPitch)
        const dr = pt.rollDeg !== undefined ? Math.abs(angleDifference(pt.rollDeg, prevRoll)) : 0
        if (!Number.isFinite(pt.dwellMs) || pt.dwellMs < 0 || pt.dwellMs > 10000) throw new Error('Expected dwell_ms in [0, 10000].')
        const segSteps = Math.max(
          1,
          Math.ceil(dy / motionLimits.yawStepDeg),
          Math.ceil(dp / motionLimits.pitchStepDeg),
          Math.ceil(dr / motionLimits.rollStepDeg),
        )
        estMoveMs += Math.round((Math.hypot(dy, dp, dr) / rateDps) * 1000) + segSteps * 650 + pt.dwellMs + 1500
        prevYaw = pt.yawRelativeDeg
        prevPitch = pt.pitchDeg
        if (pt.rollDeg !== undefined) prevRoll = pt.rollDeg
      }
    }
    if (estMoveMs > 240000) throw new Error('巡航预计超过 240 秒，请减少航点、循环次数或停留时间。')
    const timeoutMs = Math.min(240000, Math.max(45000, estMoveMs + 15000))
    return runExclusiveMotion({ timeoutMs, enforceThrottle: false }, signal, async (_c, combined, origin) => {
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.path_start',
        fields: { count: points.length, loops, rateDps, dwellMs: defaultDwell },
      })
      let visited = 0
      let loopsCompleted = 0
      for (let loopIdx = 0; loopIdx < loops; loopIdx++) {
        for (let ptIdx = 0; ptIdx < points.length; ptIdx++) {
          const pt = points[ptIdx]
          combined.throwIfAborted()
          reserveTurn?.()
          const isLastStep = loopIdx === loops - 1 && ptIdx === points.length - 1
          const blendOut = pt.dwellMs === 0 && !isLastStep
          await driveToAngleTarget(pt.yawRelativeDeg, pt.pitchDeg, rateDps, combined, pt.rollDeg, origin, blendOut)
          if (isLastStep && issuedMotion) {
            await waitForPoseSettle(combined, 0, nearTarget(pt.yawRelativeDeg, pt.pitchDeg, pt.rollDeg))
          }
          visited++
          if (pt.dwellMs > 0) {
            await cancellable(new Promise<void>(r => setTimeout(r, pt.dwellMs)), combined)
          }
        }
        loopsCompleted++
      }
      lastSettledMs = clock()
      lastWriteMs = lastSettledMs
      motionGen++
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.path_done',
        fields: { visited, loopsCompleted, rateDps },
      })
      return {
        applied: [`path=${points.map(p => p.label).join('→')}`, `loops=${loopsCompleted}`, `rate=${rateDps}°/s`],
        effectiveRateDegPerSec: rateDps,
        visited,
        loopsCompleted,
        status: status(),
      }
    })
  }

  // Serialize the read-modify-write as well as the file replacement. Publish only committed poses.
  function updatePreset(ref: NonNullable<GimbalSettingsInput['preset']>, signal: AbortSignal, saved?: PresetPose) {
    const combined = AbortSignal.any([signal, closing.signal, lifetime.signal])
    const next = presetWrites.then(async () => {
      combined.throwIfAborted()
      const slot = resolvePreset(presets, ref)
      const poses = presetPosesSnapshot() ?? {}
      if (saved) {
        poses[slot] = saved
        if (!cleanPresetPoses(poses)[slot]) throw Error('机位角度超出可控范围。')
      } else delete poses[slot]
      try { await port.presetStore?.save(poses, combined) }
      catch {
        combined.throwIfAborted()
        throw Error('无法写入本地机位，请检查存储权限。')
      }
      if (saved) presets.set(slot, saved)
      else presets.delete(slot)
      if (!closing.signal.aborted && !lifetime.signal.aborted) emitDeviceTelemetry(true)
      return slot
    })
    presetWrites = next.then(() => {}, () => {})
    return next
  }

  async function gimbalSettings(input: GimbalSettingsInput, signal: AbortSignal): Promise<ControlCommandResult> {
    const preset = parsePreset(input.preset)
    if (input.preset !== undefined && !preset) throw Error('请使用 A–F 机位，名称最长 32 个字符。')
    if (preset) resolvePreset(presets, preset)
    const applied: string[] = []
    const notes: string[] = []
    if (input.mode) {
      if (input.mode === 'follow') {
        await sendControl({ kind: 'gimbalMode', mode: 'follow' }, signal, 'mode:follow')
        await sendControl({ kind: 'gimbalTiltLock', locked: false }, signal, 'tiltLock:off')
      } else if (input.mode === 'tilt_locked') {
        await sendControl({ kind: 'gimbalMode', mode: 'follow' }, signal, 'mode:follow')
        await sendControl({ kind: 'gimbalTiltLock', locked: true }, signal, 'tiltLock:on')
        notes.push('tilt_locked applies follow+tiltLock=on; hardware 04/05 telemetry still reports gimbalMode="follow".')
      } else {
        await sendControl({ kind: 'gimbalMode', mode: input.mode }, signal, 'mode:' + input.mode)
      }
      applied.push('mode=' + input.mode)
    }
    if (input.speed) {
      await sendControl({ kind: 'gimbalSpeed', speed: input.speed }, signal, 'speed:' + input.speed)
      applied.push('speed=' + input.speed)
    }
    if (input.rotationSpeedDegPerSec !== undefined) {
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      const validated = validateRotationSpeed(input.rotationSpeedDegPerSec, 'rotationSpeedDegPerSec')
      rotationSpeedDegPerSec = validated
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.rotation_speed',
        fields: { dps: validated },
      })
      emitDeviceTelemetry(true)
      applied.push(`rotationSpeed=${validated}°/s`)
    }
    if (input.steerCurve !== undefined) {
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      if (input.steerCurve !== 'linear' && input.steerCurve !== 'progressive') {
        throw new Error('Expected steerCurve linear or progressive.')
      }
      steerCurve = input.steerCurve
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.steer_curve',
        fields: { curve: steerCurve },
      })
      emitDeviceTelemetry(true)
      applied.push(`curve=${steerCurve}`)
    }
    if (preset) {
      if (preset.action === 'save') {
        connected()
        const now = clock()
        if (!pose) throw new GimbalFault('missing')
        if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
        const savedYawRel = Math.round(normalizeYawTravel(pose.yawRelativeDeg) * 10) / 10
        const savedPitch = levelPitchDeg(pose)
        const savedRoll = Math.round(pose.rollDeg * 10) / 10
        const slot = await updatePreset(preset, signal, {
          yawRelativeDeg: savedYawRel, pitchDeg: savedPitch, rollDeg: savedRoll,
          ...(preset.label ? { label: preset.label } : {}),
          ...(port.presetStore ? { savedAt: new Date().toISOString() } : {}),
        })
        port.trace?.({
          level: 'info', category: 'gimbal', event: 'gimbal.preset_save',
          fields: { slot, yawRel: savedYawRel, pitch: savedPitch, roll: savedRoll },
        })
        applied.push(`preset:${slot}=saved`)
        notes.push(`Preset ${slot} stored ${port.presetStore ? 'locally' : 'in session memory'}. Inspect status.presetPoses.`)
      } else if (preset.action === 'clear') {
        const slot = await updatePreset(preset, signal)
        applied.push(`preset:${slot}=cleared`)
      } else {
        const slot = resolvePreset(presets, preset)
        const target = presets.get(slot)
        await gotoPreset(slot, signal)
        applied.push(`preset:${slot}=goto`)
        if (target) {
          notes.push(`Moved toward preset ${slot} {yawRelativeDeg:${target.yawRelativeDeg}, pitchDeg:${target.pitchDeg}, rollDeg:${target.rollDeg}} (±1.5° settle tolerance, no image attached; compare status.attitude or call pocket_look).`)
        }
      }
    }
    return { applied, ...(notes.length ? { notes } : {}), status: status() }
  }

  async function syncCameraParams(signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    // Never present a previous successful read as the result of a failed refresh.
    // ACK-only writes remain cached separately from hardware-confirmed values.
    for (const key of hardwareSyncedCameraKeys) delete cameraParams[key]
    hardwareSyncedCameraKeys.clear()
    const synced: string[] = []
    const tryQuery = async (cmd: CameraControlCommand, label: string) => {
      try { return await sendControl(cmd, signal, label) }
      catch {
        signal.throwIfAborted()
        closing.signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        return null
      }
    }
    const shutterRaw = await tryQuery({ kind: 'readShutterSpeed' }, 'sync:shutter')
    if (shutterRaw) {
      const parsed = parseShutterReply(shutterRaw)
      if (parsed) { cameraParams.shutterSpeed = parsed; hardwareSyncedCameraKeys.add('shutterSpeed'); synced.push(`shutter=${parsed}`) }
    }
    const isoRaw = await tryQuery({ kind: 'readIso' }, 'sync:iso')
    if (isoRaw) {
      const parsed = parseIsoReply(isoRaw)
      if (parsed !== null) { cameraParams.iso = parsed; hardwareSyncedCameraKeys.add('iso'); synced.push(`iso=${parsed}`) }
    }
    const aeRaw = await tryQuery({ kind: 'readAeLock' }, 'sync:aeLock')
    if (aeRaw) {
      const parsed = parseAeLockReply(aeRaw)
      if (parsed !== null) { cameraParams.aeLock = parsed; hardwareSyncedCameraKeys.add('aeLock'); synced.push(`aeLock=${parsed ? 'on' : 'off'}`) }
    }
    const isoMaxRaw = await tryQuery({ kind: 'readCameraParam', pid: 0x000f }, 'sync:isoMax')
    if (isoMaxRaw) {
      const parsed = parseIsoMaxReply(isoMaxRaw)
      if (parsed !== null) { cameraParams.isoMax = parsed; hardwareSyncedCameraKeys.add('isoMax'); synced.push(`isoMax=${parsed}`) }
    }
    const showcaseRaw = await tryQuery({ kind: 'readCameraParam', pid: 0x003b }, 'sync:productShowcase')
    if (showcaseRaw) {
      const parsed = parseProductShowcaseReply(showcaseRaw)
      if (parsed !== null) { cameraParams.productShowcase = parsed; hardwareSyncedCameraKeys.add('productShowcase'); synced.push(`productShowcase=${parsed ? 'on' : 'off'}`) }
    }
    const audioRaw = await tryQuery({ kind: 'readAudioParam' }, 'sync:audio')
    if (audioRaw && audioRaw.length > 1) {
      let hex = ''
      const n = Math.min(16, audioRaw.length)
      for (let i = 0; i < n; i++) hex += audioRaw[i].toString(16).padStart(2, '0')
      cameraParams.audioParamHex = hex
      hardwareSyncedCameraKeys.add('audioParamHex')
      synced.push('audio=ok')
    }
    if (!synced.length) throw new Error('相机参数回读失败，未收到任何有效参数。')
    return synced
  }

  async function cameraControl(input: CameraControlInput, signal: AbortSignal): Promise<ControlCommandResult> {
    if (cameraControlActive) throw new Error('相机参数操作尚未完成，请稍后重试。')
    cameraControlActive = true
    const applied: string[] = []
    const notes: string[] = []
    let wroteWriteOnlyParam = false
    try {
      if (input.captureMode !== undefined) {
      if (input.captureMode !== 'livestream' && port.status().rtmp === 'streaming' && input.allowStreamInterrupt !== true) {
        throw new Error('切换至非直播拍摄模式会中断当前 RTMP 推流；请传入 allow_stream_interrupt=true 确认。')
      }
      await sendControl({ kind: 'captureMode', mode: input.captureMode }, signal, `mode:${input.captureMode}`)
      applied.push(`captureMode=${input.captureMode}`)
    }
    if (input.zoom !== undefined) {
      const zoom = zoomPosition(input.zoom) / 200
      const label = (Number.isInteger(zoom) ? zoom.toFixed(1) : String(zoom)) + 'x'
      await sendControl({ kind: 'digitalZoom', zoom }, signal, `zoom:${label}`)
      cameraParams.zoom = zoom
      wroteWriteOnlyParam = true
      applied.push(`zoom=${label}`)
    }
    if (input.medTele !== undefined) {
      await sendControl({ kind: 'medTele', enabled: input.medTele }, signal, `medTele:${input.medTele ? 'on' : 'off'}`)
      cameraParams.medTele = input.medTele
      wroteWriteOnlyParam = true
      applied.push(`medTele=${input.medTele ? 'on' : 'off'}`)
    }
    if (input.focusMode !== undefined) {
      await sendControl({ kind: 'focusMode', mode: input.focusMode }, signal, `focus:${input.focusMode}`)
      cameraParams.focusMode = input.focusMode
      wroteWriteOnlyParam = true
      applied.push(`focusMode=${input.focusMode}`)
    }
    if (input.productShowcase !== undefined) {
      await sendControl({ kind: 'productShowcase', enabled: input.productShowcase }, signal, `showcase:${input.productShowcase ? 'on' : 'off'}`)
      cameraParams.productShowcase = input.productShowcase
      hardwareSyncedCameraKeys.delete('productShowcase')
      applied.push(`productShowcase=${input.productShowcase ? 'on' : 'off'}`)
    }
    if (input.exposureMode !== undefined) {
      await sendControl({ kind: 'exposureMode', mode: input.exposureMode }, signal, `expMode:${input.exposureMode}`)
      cameraParams.exposureMode = input.exposureMode
      wroteWriteOnlyParam = true
      applied.push(`exposureMode=${input.exposureMode}`)
    }
    if (input.shutterSpeed !== undefined) {
      await sendControl({ kind: 'shutterSpeed', shutter: input.shutterSpeed }, signal, `shutter:${input.shutterSpeed}`)
      cameraParams.shutterSpeed = input.shutterSpeed
      hardwareSyncedCameraKeys.delete('shutterSpeed')
      applied.push(`shutter=${input.shutterSpeed}`)
    }
    if (input.ev !== undefined) {
      const steps = exposureSteps(input.ev)
      const label = (steps >= 0 ? '+' : '') + (steps % 3 ? `${steps}/3` : (steps / 3).toFixed(1))
      await sendControl({ kind: 'ev', ev: steps / 3 }, signal, `ev:${label}`)
      cameraParams.ev = steps / 3
      wroteWriteOnlyParam = true
      applied.push(`ev=${label}`)
    }
    if (input.iso !== undefined) {
      await sendControl({ kind: 'iso', iso: input.iso }, signal, `iso:${input.iso}`)
      cameraParams.iso = input.iso
      hardwareSyncedCameraKeys.delete('iso')
      applied.push(`iso=${input.iso}`)
    }
    if (input.isoMax !== undefined) {
      await sendControl({ kind: 'isoMax', isoMax: input.isoMax }, signal, `isoMax:${input.isoMax}`)
      cameraParams.isoMax = input.isoMax
      hardwareSyncedCameraKeys.delete('isoMax')
      applied.push(`isoMax=${input.isoMax}`)
    }
    if (input.aeLock !== undefined) {
      await sendControl({ kind: 'aeLock', locked: input.aeLock }, signal, `aeLock:${input.aeLock ? 'on' : 'off'}`)
      cameraParams.aeLock = input.aeLock
      hardwareSyncedCameraKeys.delete('aeLock')
      applied.push(`aeLock=${input.aeLock ? 'on' : 'off'}`)
    }
    if (input.antiFlicker !== undefined) {
      await sendControl({ kind: 'antiFlicker', mode: input.antiFlicker }, signal, `flicker:${input.antiFlicker}`)
      cameraParams.antiFlicker = input.antiFlicker
      wroteWriteOnlyParam = true
      applied.push(`antiFlicker=${input.antiFlicker}`)
    }
    if (input.photoCountdown !== undefined) {
      await sendControl({ kind: 'photoCountdown', seconds: input.photoCountdown }, signal, `timer:${input.photoCountdown}s`)
      cameraParams.photoCountdown = input.photoCountdown
      wroteWriteOnlyParam = true
      applied.push(`photoCountdown=${input.photoCountdown}s`)
    }
    if (input.photoRatio !== undefined) {
      await sendControl({ kind: 'photoRatio', ratio: input.photoRatio }, signal, `photoRatio:${input.photoRatio}`)
      cameraParams.photoRatio = input.photoRatio
      wroteWriteOnlyParam = true
      applied.push(`photoRatio=${input.photoRatio}`)
    }
    if (input.whiteBalance !== undefined) {
      if (input.whiteBalance === 'auto') {
        await sendControl({ kind: 'whiteBalance', mode: 'auto' }, signal, 'wb:auto')
        cameraParams.whiteBalance = 'auto'
        wroteWriteOnlyParam = true
        applied.push('whiteBalance=auto')
      } else {
        const k = Math.round(input.whiteBalance / 100) * 100
        await sendControl({ kind: 'whiteBalance', mode: 'custom', kelvin: k }, signal, `wb:${k}K`)
        cameraParams.whiteBalance = k
        wroteWriteOnlyParam = true
        applied.push(`whiteBalance=${k}K`)
      }
    }
    if (input.color !== undefined) {
      await sendControl({ kind: 'colorProfile', profile: input.color }, signal, `color:${input.color}`)
      cameraParams.color = input.color
      wroteWriteOnlyParam = true
      applied.push(`color=${input.color}`)
    }
    if (input.action === 'photo') {
      await sendControl({ kind: 'takePhoto' }, signal, 'photo')
      applied.push('action=photo')
      notes.push(`02/01 shutter ACK 0x00 received (sdPresent=${storage?.sdPresent ?? 'unknown'}, sdFreeMb=${storage?.sdFreeMb ?? 'unknown'}). Camera saves to microSD without returning filename/path or write-complete telemetry; use pocket_look to inspect live view.`)
    } else if (input.action === 'record_start' || input.action === 'record_stop') {
      await sendControl({ kind: 'recordVideo', start: input.action === 'record_start' }, signal, input.action)
      applied.push(`action=${input.action}`)
      notes.push(`02/02 record ACK 0x00 received (current camera.recording=${cameraStatus?.recording ?? 'unknown'}, sdPresent=${storage?.sdPresent ?? 'unknown'}). Hardware updates status.camera.recording asynchronously via 02/80; call pocket_status after ~1s to confirm.`)
    }
    if (wroteWriteOnlyParam) {
      notes.push('ACK 0x00 cached in status.cameraParams; Pocket 3 firmware has no DUML readback for zoom/ev/whiteBalance/exposureMode/focusMode/antiFlicker — confirm actual live effect via pocket_look.')
    }
      if (input.syncParams === true) {
        const synced = await syncCameraParams(signal)
        applied.push(`sync(${synced.join(',')})`)
        const missing = readableCameraKeys.filter(key => !hardwareSyncedCameraKeys.has(key))
        if (missing.length) applied.push('sync_failed=' + missing.join(','))
        notes.push('sync_params hardware-queried: shutterSpeed, iso, aeLock, isoMax, productShowcase, audioParamHex (confirmed keys in status.cameraParams.hardwareSyncedKeys).')
      }
      return { applied, ...(notes.length ? { notes } : {}), status: status() }
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : String(err)
      const extras: string[] = []
      if (tracking?.active === true && /0xe3/.test(baseMsg) && /expMode:manual|focus:single|showcase:on/.test(baseMsg)) {
        extras.push('ActiveTrack 6.0 正在锁定中导致固件互斥，请先调用 pocket_track_subject(action="stop") 后再试')
      }
      if (applied.length > 0) {
        extras.push(`此前已生效: ${applied.join(', ')}`)
      }
      if (extras.length > 0) {
        throw new Error(`${baseMsg}（${extras.join('；')}）`)
      }
      throw err
    } finally {
      cameraControlActive = false
      if (!lifetime.signal.aborted) emitDeviceTelemetry(true)
    }
  }

  async function stopTracking(signal: AbortSignal) {
    await sendControl({ kind: 'stopTracking' }, signal, 'track:stop')
    trackingGeneration++
    trackingStopAtMs = clock()
    trackingStopGuardUntilWall = performance.now() + trackingStopGuardMs
    resetTrackingInactive()
    emitDeviceTelemetry(true)
  }

  async function trackSubject(input: TrackSubjectInput, signal: AbortSignal): Promise<ControlCommandResult> {
    const applied: string[] = []
    let generation = trackingGeneration
    const verifyGeneration = () => {
      if (generation !== trackingGeneration) throw new Error('Tracking request superseded')
    }
    if (input.action === 'start') {
      trackingReqId = (trackingReqId % 0xffff) + 1
      await sendControl({
        kind: 'trackBox', requestId: trackingReqId,
        centerX: input.centerX, centerY: input.centerY, width: input.width, height: input.height,
      }, signal, `track:start#${trackingReqId}`)
      verifyGeneration()
      generation = ++trackingGeneration
      let activeNow = false
      try {
        const pollReply = await sendControl({ kind: 'readTrackingStatus' }, signal, 'track:poll')
        const parsed = parseTrackingPollReply(pollReply)
        if (parsed !== null) activeNow = parsed
      } catch {
        // A start ACK alone does not establish subject lock.
        signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
      }
      verifyGeneration()
      trackingStopGuardUntilWall = -Infinity
      tracking = {
        active: activeNow,
        centerX: Math.round(input.centerX * 10000) / 10000,
        centerY: Math.round(input.centerY * 10000) / 10000,
        width: Math.round(input.width * 10000) / 10000,
        height: Math.round(input.height * 10000) / 10000,
      }
      if (activeNow) {
        try { trackingAtMs = clock() } catch { trackingAtMs = undefined }
        armTrackingWatchdog(trackingStartGraceMs)
      } else {
        clearTrackingTimer()
        trackingAtMs = undefined
      }
      emitDeviceTelemetry(true)
      applied.push(`tracking=${activeNow ? 'locked' : 'sent'}`)
    } else if (input.action === 'stop') {
      await stopTracking(signal)
      applied.push('tracking=stopped')
    } else {
      const reply = await sendControl({ kind: 'readTrackingStatus' }, signal, 'track:status')
      verifyGeneration()
      const locked = parseTrackingPollReply(reply)
      if (locked !== null) {
        if (locked) {
          trackingStopGuardUntilWall = -Infinity
          tracking = tracking ?? { active: true, centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 }
          tracking.active = true
          try { trackingAtMs = clock() } catch { trackingAtMs = undefined }
          armTrackingWatchdog(trackingStartGraceMs)
        } else {
          resetTrackingInactive()
        }
        emitDeviceTelemetry(true)
      }
      applied.push(`tracking=${locked === true ? 'locked' : locked === false ? 'idle' : 'unknown'}`)
    }
    return { applied, status: status() }
  }

  async function compareFrames(input: FrameCompareInput, signal: AbortSignal): Promise<FrameCompareResult> {
    signal.throwIfAborted()
    connected(false)
    if (port.isPrivacyPaused?.()) {
      throw new Error('相机当前处于隐私暂停状态，请先恢复后再对比画面。')
    }
    if (!port.latestLumaGrid) {
      throw new Error('当前会话不支持轻量帧对比（请改用 pocket_look）。')
    }
    const sample = port.latestLumaGrid()
    if (!sample || !sample.grid.length) {
      throw new Error('尚未收到带亮度网格的实时视频帧，请稍后重试或调用 pocket_look。')
    }
    const threshold = input.threshold ?? 0.08
    if (input.action === 'snapshot' || !compareBaseline || compareBaseline.grid.length !== sample.grid.length) {
      compareBaseline = { grid: sample.grid.slice(), atMs: sample.atMs }
      const baselineInitialized = input.action === 'compare'
      const zero = compareLumaGrids(compareBaseline.grid, compareBaseline.grid, threshold)
      return {
        action: input.action,
        baselineInitialized,
        baselineAtMs: compareBaseline.atMs,
        currentAtMs: sample.atMs,
        elapsedMs: 0,
        ...zero,
        changed: false,
        hotspot: null,
        recommendation: 'baseline_captured',
      }
    }
    const metrics = compareLumaGrids(compareBaseline.grid, sample.grid, threshold)
    const baselineAtMs = compareBaseline.atMs
    if (input.updateBaseline === true) {
      compareBaseline = { grid: sample.grid.slice(), atMs: sample.atMs }
    }
    return {
      action: 'compare',
      baselineInitialized: false,
      baselineAtMs,
      currentAtMs: sample.atMs,
      elapsedMs: Math.max(0, Math.round(sample.atMs - baselineAtMs)),
      ...metrics,
      recommendation: metrics.changed ? 'scene_changed_call_look' : 'scene_stable',
    }
  }

  async function setPrivacyPause(paused: boolean, signal: AbortSignal): Promise<PrivacyPauseResult> {
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    if (!port.setPrivacyPaused) {
      throw new Error('当前会话不支持隐私暂停。')
    }
    if (paused) compareBaseline = null
    port.setPrivacyPaused(paused)
    emitDeviceTelemetry(true)
    return { paused, status: status() }
  }

  function cancelMotion() {
    const controller = active ?? steer?.controller
    const stoppedSteer = Boolean(endSteer(undefined, true))
    const stoppedMotion = Boolean(active)
    active?.abort(new Error('Gimbal motion stopped'))
    if (controller && !brakes.has(controller)) interruptMotion()
    const pending = controller ? brake(controller) : braking ?? (retryBrake ? brake(new AbortController()) : undefined)
    return { stoppedSteer, stoppedMotion, pending }
  }

  async function stopGimbal(input: StopGimbalInput = {}, signal: AbortSignal): Promise<StopGimbalResult> {
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    const { stoppedSteer, stoppedMotion, pending } = cancelMotion()
    const applied = pending ? ['gimbal=cancelled', 'brake=' + await pending] : ['gimbal=idle']
    let stoppedTracking = false
    if (input.stopTracking === true) {
      await stopTracking(signal)
      stoppedTracking = true
      applied.push('tracking=stopped')
    }
    port.trace?.({
      level: 'info', category: 'gimbal', event: 'gimbal.explicit_stop',
      fields: { route: port.route ?? 'ble', stoppedSteer, stoppedMotion, stoppedTracking },
    })
    return { applied, stoppedSteer, stoppedMotion, stoppedTracking, status: status() }
  }

  if (presets.size) emitDeviceTelemetry(true)
  return {
    epoch, status, stop,
    invalidateControl() {
      // A new datalink has a new sequence space. Retire the old command and
      // telemetry state without cancelling the independent media lifetime.
      control.abort()
      control = new AbortController()
      cancelMotion()
      streams.FFF4 = new DumlStream()
      lastPoseSeq = undefined
      pose = lastDevicePose = undefined
      motionGen++
      clearSoftLimits()
      clearTrackingTimer()
      trackingGeneration++
      tracking = null
      trackingAtMs = undefined
      hardwareSyncedCameraKeys.clear()
      emitDeviceTelemetry(true)
    },
    retryControlBrake() {
      return braking ?? (retryBrake ? brake(new AbortController()) : undefined)
    },
    brakeBeforeClose() {
      if (lifetime.signal.aborted) return
      closing.abort()
      return cancelMotion().pending
    },
    // Manual controls and recenter need only telemetry. Image-returning tools opt in separately.
    manualMotion(command, signal) { return runMotion(command,signal,async settled=>settled,true) },
    manualSteer,
    stopSteer,
    getRotationSpeed() { return rotationSpeedDegPerSec },
    getSteerCurve() { return steerCurve },
    clearBaseline() { compareBaseline=null },
    notifyPrivacyChanged() {
      if (port.isPrivacyPaused?.()) compareBaseline = null
      emitDeviceTelemetry(true)
    },
    gimbalSettings,
    cameraControl,
    trackSubject,
    compareFrames,
    setPrivacyPause,
    stopGimbal,
    runGimbalPath,
    dispose() { clearTrackingTimer(); pendingControls.clear(); stop(); unsubscribe() },
    async look(view, signal) {
      if (port.isPrivacyPaused?.()) throw new Error('相机当前处于隐私暂停状态，请先恢复后再获取画面。')
      if (active || steer || braking || retryBrake) throw new Error('View unstable during gimbal movement')
      const gen = motionGen
      const frameWaitMs = Math.max(motionLimits.timeoutMs, (port.frameDelayMs ?? 0) + 3000)
      const frame = await image(view, lastSettledMs, AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(frameWaitMs)]))
      if (gen !== motionGen || active || steer) throw new Error('View changed while retrieving frame')
      return withAttitude(frame)
    },
    async zoom(region, signal) {
      if (port.isPrivacyPaused?.()) throw new Error('相机当前处于隐私暂停状态，请先恢复后再获取画面。')
      if (!port.zoomImage) throw new Error('ROI zoom unavailable on this host bridge.')
      if (active || steer || braking || retryBrake) throw new Error('View unstable during gimbal movement')
      connected(false)
      signal.throwIfAborted()
      clock()
      const gen = motionGen
      const frameWaitMs = Math.max(motionLimits.timeoutMs, (port.frameDelayMs ?? 0) + 3000)
      const bounded = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(frameWaitMs)])
      const result = await cancellable(port.zoomImage(region, lastSettledMs, bounded), bounded)
      signal.throwIfAborted()
      const now = clock()
      connected(false)
      if (gen !== motionGen || active || steer) throw new Error('View changed while retrieving frame')
      const earliest = result.captureEarliestMs
      if (result.epoch !== epoch || !Number.isFinite(result.receivedAtMs) || result.receivedAtMs > now ||
          (earliest !== null && (!Number.isFinite(earliest) || earliest > result.receivedAtMs)) ||
          (lastSettledMs !== null && (earliest === null || earliest <= lastSettledMs))) {
        throw new Error('No proven fresh frame from this stream')
      }
      const attachment = result.attachment
      if (!attachment || typeof attachment.attachmentId !== 'string' || !attachment.attachmentId.trim() ||
          attachment.mediaType !== 'image/jpeg' ||
          ![attachment.width, attachment.height, attachment.bytes].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw new Error('Capture lacks a usable image attachment')
      }
      return withAttitude(result)
    },
    async move(yaw, pitch, signal, speedDegPerSec, options?: MoveGimbalOptions) {
      const rollRaw = options?.rollDeltaDeg ?? 0
      if (!Number.isFinite(yaw) || !Number.isFinite(pitch) || !Number.isFinite(rollRaw)) {
        throw new Error('Expected finite angles')
      }
      if (Math.abs(yaw) > motionLimits.maxToolYawDeltaDeg ||
          Math.abs(pitch) > motionLimits.maxToolPitchDeltaDeg ||
          Math.abs(rollRaw) > motionLimits.maxToolRollDeltaDeg) {
        throw new Error(
          `Relative gimbal move exceeds tool envelope (max ±${motionLimits.maxToolYawDeltaDeg}° yaw, ±${motionLimits.maxToolPitchDeltaDeg}° pitch, ±${motionLimits.maxToolRollDeltaDeg}° roll).`,
        )
      }
      const rate = speedDegPerSec !== undefined
        ? validateRotationSpeed(speedDegPerSec, 'speed_deg_per_sec')
        : rotationSpeedDegPerSec
      const roundTenth = (v: number) => Math.round(v * 10) / 10
      const yawR = roundTenth(yaw), pitchR = roundTenth(pitch), rollR = roundTenth(rollRaw)
      if (yawR === 0 && pitchR === 0 && rollR === 0) throw new Error('No movement after rounding')
      if (Math.abs(yawR) <= motionLimits.yawStepDeg &&
          Math.abs(pitchR) <= motionLimits.pitchStepDeg &&
          Math.abs(rollR) <= motionLimits.rollStepDeg) {
        return runMotion({
          kind: 'angle', yawDeg: yawR, pitchDeg: pitchR,
          ...(rollR !== 0 ? { rollDeg: rollR } : {}), maxRateDps: rate,
        }, signal, observedFrame)
      }
      const steps = Math.max(
        Math.ceil(Math.abs(yawR) / motionLimits.yawStepDeg),
        Math.ceil(Math.abs(pitchR) / motionLimits.pitchStepDeg),
        Math.ceil(Math.abs(rollR) / motionLimits.rollStepDeg),
      )
      const estSeconds = Math.hypot(yawR, pitchR, rollR) / rate + steps * 0.4 + ((port.frameDelayMs ?? 0) + 5000) / 1000
      if (estSeconds > 45) throw new Error('相对旋转及取景预计超过 45 秒，请减小旋转角度或分次移动。')
      const timeoutMs = Math.max(12000, Math.round(estSeconds * 1000))
      const requested = { yawDeg: yawR, pitchDeg: pitchR, rollDeg: rollR }
      const preflightStep: Motion = {
        kind: 'angle',
        yawDeg: Math.max(-motionLimits.yawStepDeg, Math.min(motionLimits.yawStepDeg, yawR)),
        pitchDeg: Math.max(-motionLimits.pitchStepDeg, Math.min(motionLimits.pitchStepDeg, pitchR)),
        ...(rollR !== 0 ? { rollDeg: Math.max(-motionLimits.rollStepDeg, Math.min(motionLimits.rollStepDeg, rollR)) } : {}),
        maxRateDps: rate,
      }
      return runExclusiveMotion(
        { timeoutMs, enforceThrottle: true, requested, preflightCommand: preflightStep },
        signal,
        async (_c, combined, origin) => {
          let remY = yawR, remP = pitchR, remR = rollR
          for (let i = 0; i < steps; i++) {
            combined.throwIfAborted()
            connected()
            const now = clock()
            if (!pose || now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
            if (pose.blocked) throw new GimbalFault('blocked')
            const left = steps - i
            const sy = i === steps - 1 ? remY : roundTenth(remY / left)
            const sp = i === steps - 1 ? remP : roundTenth(remP / left)
            const sr = i === steps - 1 ? remR : roundTenth(remR / left)
            remY = roundTenth(remY - sy); remP = roundTenth(remP - sp); remR = roundTenth(remR - sr)
            if (sy === 0 && sp === 0 && sr === 0) continue
            const pf = motionPoseFault(pose, {
              kind: 'angle', yawDeg: sy, pitchDeg: sp, ...(sr !== 0 ? { rollDeg: sr } : {}), maxRateDps: rate,
            })
            if (pf) throw pf.code === 'limit' ? makeLimitFault(pose, requested, origin) : pf
            let acceptedStep = false
            for (let attempt = 0; attempt < 4; attempt++) {
              acceptedStep = await sendAngleStep(sy, sp, sr, rate, pose, combined, i < steps - 1 ? 'blend' : 'settle')
              if (acceptedStep) break
              combined.throwIfAborted()
              connected()
              const retryNow = clock()
              if (!pose || retryNow < pose.atMs || retryNow - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
              if (pose.blocked) throw new GimbalFault('blocked')
            }
            if (!acceptedStep) throw new GimbalFault('busy', 0xd7)
          }
          // Open-loop multi-step 04/14 has no feedback correction loop; match MotionWitness's
          // proportional tolerance (±25% on moved axes, ±1.5° on unmoved axes) so real Pocket 3
          // open-loop error (~2–5° over 90–180°) succeeds while stalled moves still reject.
          const matchesRelative = (observed: number, req: number) => req === 0
            ? Math.abs(observed) <= 1.5
            : observed * req > 0 && Math.abs(observed - req) <= Math.max(1.5, Math.abs(req) * 0.25)
          const settled = await waitForPoseSettle(combined, 0, p =>
            matchesRelative(yawDeltaWithinTravel(p.yawRelativeDeg, origin.yawRelativeDeg), yawR) &&
            matchesRelative(levelPitchDeg(p) - levelPitchDeg(origin), pitchR) &&
            (rollR === 0 || matchesRelative(angleDifference(p.rollDeg, origin.rollDeg), rollR)),
          )
          lastSettledMs = settled.atMs
          lastWriteMs = clock()
          motionGen++
          return observedFrame(settled, combined)
        },
      )
    },
    async moveAbsolute(target: AbsoluteGimbalTarget, signal: AbortSignal) {
      if (target.yawRelativeDeg === undefined && target.pitchDeg === undefined && target.rollDeg === undefined) {
        throw new Error('Specify at least one of target_yaw_relative_deg, target_pitch_deg, or target_roll_deg.')
      }
      if (target.yawRelativeDeg !== undefined && (!Number.isFinite(target.yawRelativeDeg) ||
          target.yawRelativeDeg < motionLimits.minTargetYawDeg || target.yawRelativeDeg > motionLimits.maxTargetYawDeg)) {
        throw new Error(`Expected target_yaw_relative_deg in [${motionLimits.minTargetYawDeg}, ${motionLimits.maxTargetYawDeg}].`)
      }
      if (target.pitchDeg !== undefined && (!Number.isFinite(target.pitchDeg) ||
          target.pitchDeg < motionLimits.minTargetPitchDeg || target.pitchDeg > motionLimits.maxTargetPitchDeg)) {
        throw new Error(`Expected target_pitch_deg in [${motionLimits.minTargetPitchDeg}, ${motionLimits.maxTargetPitchDeg}].`)
      }
      if (target.rollDeg !== undefined && (!Number.isFinite(target.rollDeg) ||
          target.rollDeg < -motionLimits.maxTargetRollDeg || target.rollDeg > motionLimits.maxTargetRollDeg)) {
        throw new Error(`Expected target_roll_deg in [-${motionLimits.maxTargetRollDeg}, ${motionLimits.maxTargetRollDeg}].`)
      }
      const rate = target.speedDegPerSec !== undefined
        ? validateRotationSpeed(target.speedDegPerSec, 'speed_deg_per_sec')
        : rotationSpeedDegPerSec
      const estAbsMs = pose
        ? Math.round((Math.hypot(
            target.yawRelativeDeg !== undefined ? yawDeltaWithinTravel(target.yawRelativeDeg, pose.yawRelativeDeg) : 0,
            target.pitchDeg !== undefined ? target.pitchDeg - levelPitchDeg(pose) : 0,
            target.rollDeg !== undefined ? angleDifference(target.rollDeg, pose.rollDeg) : 0,
          ) / rate) * 1000) + 18000
        : 45000
      const absTimeoutMs = Math.min(90000, Math.max(35000, estAbsMs))
      return runExclusiveMotion({ timeoutMs: absTimeoutMs, enforceThrottle: true }, signal, async (_c, combined, origin) => {
        const goalYaw = target.yawRelativeDeg ?? Math.round(normalizeYawTravel(origin.yawRelativeDeg) * 10) / 10
        const goalPitch = target.pitchDeg ?? levelPitchDeg(origin)
        const goalRoll = target.rollDeg
        const dY = yawDeltaWithinTravel(goalYaw, origin.yawRelativeDeg)
        const dP = goalPitch - levelPitchDeg(origin)
        const dR = goalRoll !== undefined ? angleDifference(goalRoll, origin.rollDeg) : 0
        if (Math.abs(dY) <= 1.0 && Math.abs(dP) <= 1.0 && Math.abs(dR) <= 1.0) {
          throw new Error('Already within 1.0° of target gimbal angle (no movement needed).')
        }
        const req = { yawDeg: Math.round(dY * 10) / 10, pitchDeg: Math.round(dP * 10) / 10, rollDeg: Math.round(dR * 10) / 10 }
        activeLimitCtx = { origin, requested: req }
        await driveToAngleTarget(goalYaw, goalPitch, rate, combined, goalRoll, origin)
        const settled = await waitForPoseSettle(combined, 0, nearTarget(goalYaw, goalPitch, goalRoll))
        lastSettledMs = settled.atMs
        lastWriteMs = clock()
        motionGen++
        return observedFrame(settled, combined)
      })
    },
    async moveVelocity(input: VelocityGimbalInput, signal: AbortSignal) {
      const vel = validateVelocityCommand(input.yawDps ?? 0, input.pitchDps ?? 0, input.rollDps ?? 0, true)
      if (!Number.isFinite(input.durationMs) || input.durationMs < motionLimits.minVelocityDurationMs ||
          input.durationMs > motionLimits.maxVelocityDurationMs) {
        throw new Error(`Expected duration_ms in [${motionLimits.minVelocityDurationMs}, ${motionLimits.maxVelocityDurationMs}].`)
      }
      const durationMs = Math.round(input.durationMs)
      const preflightVel: Motion = {
        kind: 'gimbalVelocity', yawDps: vel.yawDps, pitchDps: vel.pitchDps, rollDps: vel.rollDps, enable: true,
      }
      const req = {
        yawDeg: Math.round(vel.yawDps * durationMs / 100) / 10,
        pitchDeg: Math.round(vel.pitchDps * durationMs / 100) / 10,
        rollDeg: Math.round(vel.rollDps * durationMs / 100) / 10,
      }
      return runExclusiveMotion(
        { timeoutMs: durationMs + 8000, enforceThrottle: true, requested: req, preflightCommand: preflightVel },
        signal,
        async (controller, combined, origin) => {
          const endWall = performance.now() + durationMs
          // 04/0C carries no duration. Do not let a delayed write or ACK hold
          // the motor past our deadline, or leave an old STA retry alive.
          const deadline = new AbortController()
          const drive = AbortSignal.any([combined, deadline.signal])
          let startedVelocity = false
          let accepted = false
          let sent = false
          let brakeResult: BrakeResult | undefined
          const timer = setTimeout(() => {
            deadline.abort(new GimbalFault(sent ? 'ack' : 'write'))
            if (startedVelocity && !lifetime.signal.aborted) void brake(controller)
          }, durationMs)
          try {
            while (!deadline.signal.aborted && performance.now() < endWall) {
              combined.throwIfAborted()
              connected()
              const stepNow = clock()
              if (!pose || stepNow < pose.atMs || stepNow - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
              if (pose.resetting) throw new GimbalFault('reset')
              const pf = motionPoseFault(pose, preflightVel)
              if (pf) throw pf
              const seq = moveSeq = (moveSeq + 1) & 0xffff
              // Live-verified on Pocket 3 (01.07.05.01): 04/0C pitch sign is direct (+up / -down),
              // unlike 04/14 which requires wireAnglePitch inversion.
              const frame = buildCommand({
                kind: 'gimbalVelocity',
                yawDps: wireAngleYaw(vel.yawDps, pose),
                pitchDps: vel.pitchDps,
                rollDps: vel.rollDps,
                enable: true,
              }, seq)
              if (performance.now() >= endWall) break
              startedVelocity = true
              sent = false
              let ok = false
              try {
                ok = await sendControlFrame(4, 4, 0x0c, seq, frame, drive, true, 1000, () => { sent = true })
              } catch (err) {
                // If an earlier 04/0C was already accepted and the sweep deadline elapsed while
                // awaiting a tail refresh ACK, finish the sweep cleanly and apply the brake.
                if (deadline.signal.aborted && !combined.aborted && accepted) break
                throw err
              }
              if (ok) accepted = true
              const remaining = endWall - performance.now()
              if (remaining <= 0) break
              await cancellable(new Promise<void>(r => setTimeout(r, Math.ceil(Math.min(100, remaining)))), combined)
              if (remaining <= 100) break
            }
          } finally {
            clearTimeout(timer)
            if (startedVelocity && !lifetime.signal.aborted) brakeResult = await brake(controller)
          }
          combined.throwIfAborted()
          if (brakeResult !== 'acked') {
            throw new GimbalFault(brakeResult === 'rejected' ? 'rejected' : brakeResult === 'sent' ? 'ack' : 'write',
              undefined, { message: '云台制动未获确认，请检查机身状态。' })
          }
          if (!accepted) throw new GimbalFault('busy', 0xd7, { message: '云台持续忙碌，未确认执行速度扫拍。' })
          if (activeLimitCtx) activeLimitCtx.acknowledged = true
          const settled = await waitForPoseSettle(combined, 100)
          // A stable, stationary pose can also follow a silently ignored sweep.
          // Check net travel along the requested direction without assuming a
          // firmware-specific ratio between requested and actual angular speed.
          if (!pose) throw new GimbalFault('missing')
          const forward = (
            yawDeltaWithinTravel(pose.yawRelativeDeg, origin.yawRelativeDeg) * vel.yawDps +
            (levelPitchDeg(pose) - levelPitchDeg(origin)) * vel.pitchDps +
            angleDifference(pose.rollDeg, origin.rollDeg) * vel.rollDps
          ) / Math.hypot(vel.yawDps, vel.pitchDps, vel.rollDps)
          if (!(forward > motionLimits.jitterDeg + 1e-9)) {
            throw new GimbalFault('settle', undefined, { message: '机身已应答制动，姿态变化不足以确认沿请求方向扫拍。' })
          }
          lastSettledMs = settled.atMs
          lastWriteMs = clock()
          motionGen++
          return observedFrame(settled, combined)
        },
      )
    },
    async recenter(mode: RecenterMode, signal: AbortSignal) {
      await runMotion({ kind: 'recenter', mode }, signal, async settled => settled)
      return status()
    },
  }
}
