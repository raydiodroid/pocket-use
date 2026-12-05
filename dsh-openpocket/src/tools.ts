import {
  boundedAngle, buildCommand, commandRegistry, gimbalRotationPresets, motionLimits,
  parseTrackingPollReply, readAttitude, readBatteryTelemetry, readCameraStatus, readStorageTelemetry,
  readTrackingTelemetry, steerMotionPlan, validateRotationSpeed,
} from './commands.js'
import type {
  BatteryTelemetry, CameraControlCommand, CameraStatusTelemetry, GimbalMode, StorageTelemetry,
} from './commands.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import { DumlStream } from './duml.js'
import { angleDifference, GimbalFault, motionPoseFault, MotionWitness, posesNear } from './gimbal.js'
import type { Motion, Pose } from './gimbal.js'
import type {
  CameraControlInput, ControlCommandResult, GimbalSettingsInput, Observation, PocketSession,
  PresetSlot, Status, TrackingState, TrackSubjectInput,
} from './index.js'
import type { CropRegion, Stamp, Unsubscribe } from './bridge.js'

export interface DeviceTelemetrySnapshot {
  batteryPercent: number | null
  temperatureC: number | null
  overheat: boolean | null
  voltageMv: number | null
  currentMa: number | null
  gimbalMode: GimbalMode | null
  yawRelativeDeg: number | null
  recording: boolean | null
  playback: boolean | null
  captureMode: string | null
  sdPresent: boolean | null
  sdFreeMb: number | null
  sdTotalMb: number | null
  presets: readonly PresetSlot[]
  tracking: TrackingState | null
  rotationSpeedDegPerSec: number
}

/** Bound by the host to exactly one device and one monotonic epoch. */
interface SessionPort {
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

function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    promise.then(value => { signal.removeEventListener('abort', cancel); resolve(value) },
      error => { signal.removeEventListener('abort', cancel); reject(error) })
  })
}

export interface SteerSummary {
  steps: number
  acked: number
  busy: number
  ms: number
  dYawRel: number
  dI16At20?: number
  fault?: GimbalFault
}

function displayAttitude(attitude: Pose) {
  const { yawDeg, rollDeg, blocked, limit } = attitude
  // Pocket 3 50-byte 04/05 encodes level-centered tilt as -i16@20 (+up / -down), whereas i16@0 sits near ±180°.
  const rawPitch = attitude.i16At20Deg !== undefined ? Math.round(-attitude.i16At20Deg * 10) / 10 : attitude.pitchDeg
  const pitchDeg = rawPitch === 0 ? 0 : rawPitch
  return { yawDeg, pitchDeg, rollDeg, blocked, limit }
}

/** Host calls stop synchronously on disconnect, foreground loss, serious thermal event or emergency stop.
 * A terminal safety fault requires a fresh controller and operator authorization. */
export function createPocketToolsSession(port: ToolPort, arm?: ArmMotion): PocketSession & {
  manualMotion(command: Motion, signal: AbortSignal): Promise<Stamp>
  manualSteer(yawDeg: number, pitchDeg: number, onEnd?: (summary: SteerSummary) => void): void
  stopSteer(): SteerSummary | null
  getRotationSpeed(): number
  stop(): void; dispose(): void
} {
  const epoch = port.epoch
  const streams = { FFF4: new DumlStream(), FFF5: new DumlStream() }
  const lifetime = new AbortController()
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
  let trackingLogged = false
  let trackingReqId = 0
  const presets = new Map<PresetSlot, { yawRelativeDeg: number; pitchDeg: number }>()
  let rotationSpeedDegPerSec: number = motionLimits.defaultRotationSpeedDegPerSec
  const rotationSpeedBounds = Object.freeze({
    minDegPerSec: motionLimits.minDegreesPerSecond,
    maxDegPerSec: motionLimits.maxDegreesPerSecond,
    presets: gimbalRotationPresets,
  })
  let lastPoseSeq: number | undefined
  let moveSeq = 0x7100
  let lastWriteMs = -Infinity
  let motionGen = 0
  let lastSettledMs: number | null = null
  let active: AbortController | undefined
  let activeStartedAtLimit = false
  const pendingControls = new Map<string, (reply: { status: number | undefined; payload: Uint8Array }) => void>()
  let lastEmittedDeviceKey = ''

  function deviceSnapshot(): DeviceTelemetrySnapshot {
    return {
      batteryPercent: battery?.batteryPercent ?? null,
      temperatureC: battery?.temperatureC ?? null,
      overheat: battery?.overheat ?? null,
      voltageMv: battery?.voltageMv ?? null,
      currentMa: battery?.currentMa ?? null,
      gimbalMode: pose?.gimbalMode ?? null,
      yawRelativeDeg: pose ? Math.round(pose.yawRelativeDeg * 10) / 10 : null,
      recording: cameraStatus?.recording ?? null,
      playback: cameraStatus?.playback ?? null,
      captureMode: cameraStatus?.captureMode ?? null,
      sdPresent: storage?.sdPresent ?? null,
      sdFreeMb: storage?.sdFreeMb ?? null,
      sdTotalMb: storage?.sdTotalMb ?? null,
      presets: (['A', 'B', 'C'] as const).filter(s => presets.has(s)),
      tracking: tracking ? { ...tracking } : null,
      rotationSpeedDegPerSec,
    }
  }
  function emitDeviceTelemetry(force = false) {
    if (!port.deviceTelemetryChanged) return
    const snap = deviceSnapshot()
    const key = JSON.stringify({ ...snap, yawRelativeDeg: snap.yawRelativeDeg !== null ? Math.round(snap.yawRelativeDeg) : null })
    if (!force && key === lastEmittedDeviceKey) return
    lastEmittedDeviceKey = key
    port.deviceTelemetryChanged(snap)
  }
  let steer: {
    yawSign: number
    pitchSign: number
    yawDeg: number
    pitchDeg: number
    rateDps: number
    startedWall: number
    origin: Pose
    steps: number
    acked: number
    busy: number
    inFlight: boolean
    pendingSeqs: Set<number>
    interval: ReturnType<typeof setInterval>
    watchdog: ReturnType<typeof setTimeout>
    controller: AbortController
    onEnd?: (summary: SteerSummary) => void
  } | undefined
  let onPose: ((p: Pose) => void) | undefined
  let onAck: ((cmdId: number, seq: number, result: number | undefined) => void) | undefined

  const clock = () => {
    const stamp = port.now()
    if (stamp.epoch !== epoch || !Number.isFinite(stamp.atMs)) throw new Error('Stale device epoch')
    return stamp.atMs
  }
  const connected = (motion = true) => {
    lifetime.signal.throwIfAborted()
    const current = port.status()
    if (current.rtmp !== 'streaming') throw new GimbalFault('link')
    if (motion && (current.control !== (port.route ?? 'ble') || (port.route !== 'sta' && current.ble !== 'connected'))) {
      throw new GimbalFault('link')
    }
  }
  function endSteer(fault?: GimbalFault, silent = false): SteerSummary | null {
    const s = steer
    if (!s) return null
    steer = undefined
    clearInterval(s.interval)
    clearTimeout(s.watchdog)
    s.controller.abort(fault)
    if (fault && !lifetime.signal.aborted) port.interruptMotion()
    const endPose = pose ?? s.origin
    const ms = Math.round(performance.now() - s.startedWall)
    const dYawRel = Math.round(angleDifference(endPose.yawRelativeDeg, s.origin.yawRelativeDeg) * 10) / 10
    const dI16At20 = endPose.i16At20Deg !== undefined && s.origin.i16At20Deg !== undefined
      ? Math.round((endPose.i16At20Deg - s.origin.i16At20Deg) * 10) / 10
      : undefined
    try {
      const now = clock()
      lastSettledMs = Math.max(lastSettledMs ?? -Infinity, now + 500)
    } catch { /* epoch closed */ }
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
    }
    if (!silent) s.onEnd?.(summary)
    return summary
  }
  function stop(reason: unknown = new Error('Pocket session stopped')) {
    if (lifetime.signal.aborted) return
    const wasMoving = Boolean(active || steer)
    lifetime.abort(reason)
    active?.abort(reason)
    if (steer) endSteer(reason instanceof GimbalFault ? reason : undefined, true)
    if (wasMoving && armed) port.interruptMotion()
  }
  const onFrame = (bytes: Uint8Array, channel: 'FFF4' | 'FFF5' = 'FFF4', received?: Stamp) => {
    if (lifetime.signal.aborted) return
    try {
      const now=clock()
      if(received && (received.epoch!==epoch || !Number.isFinite(received.atMs) || received.atMs>now || now-received.atMs>motionLimits.telemetryAgeMs))return
      for (const frame of streams[channel].push(bytes)) {
        const attitude = readAttitude(frame)
        if (attitude) {
          // Ignore duplicated or reordered pushes; support 16-bit sequence rollover.
          if (lastPoseSeq !== undefined) {
            const advance = (frame.seq - lastPoseSeq) & 0xffff
            if (advance === 0 || advance >= 0x8000) continue
          }
          lastPoseSeq = frame.seq
          pose = { ...attitude, atMs: received?.atMs ?? now }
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
          emitDeviceTelemetry()
          if (active || steer) {
            if (pose.blocked) { stop(new GimbalFault('blocked')); return }
            if (pose.limit) {
              if (active && !activeStartedAtLimit) { active.abort(new GimbalFault('limit')); return }
              if (steer && motionPoseFault(pose, { kind: 'angle', yawDeg: steer.yawDeg, pitchDeg: steer.pitchDeg })) {
                endSteer(new GimbalFault('limit'))
                return
              }
            }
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
              route:port.route ?? 'ble', percent:bat.batteryPercent, tempC:bat.temperatureC ?? 'n/a',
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
          tracking = {
            active: trk.active,
            centerX: trk.centerX,
            centerY: trk.centerY,
            width: trk.width,
            height: trk.height,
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
            const statusByte = frame.payload.length === 1 ? frame.payload[0] : undefined
            if (steer && frame.cmdId === 0x14 && steer.pendingSeqs.has(frame.seq)) {
              steer.pendingSeqs.delete(frame.seq)
              if (statusByte === 0) steer.acked++
              else if (statusByte === 0xd7) steer.busy++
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
    const extras = {
      batteryPercent: battery?.batteryPercent ?? base.batteryPercent,
      temperatureC: battery?.temperatureC ?? base.temperatureC,
      overheat: battery?.overheat ?? base.overheat,
      ...(cameraStatus ? { camera: { recording: cameraStatus.recording, playback: cameraStatus.playback, captureMode: cameraStatus.captureMode } } : {}),
      ...(storage ? { sdPresent: storage.sdPresent, ...(storage.sdFreeMb !== null ? { sdFreeMb: storage.sdFreeMb, sdTotalMb: storage.sdTotalMb } : {}) } : {}),
      ...(presets.size ? { presets: (['A', 'B', 'C'] as const).filter(s => presets.has(s)) } : {}),
      ...(tracking ? { tracking: { ...tracking } } : {}),
      rotationSpeedDegPerSec,
      rotationSpeedBounds,
    }
    if (lifetime.signal.aborted || now.epoch !== epoch || base.control !== (port.route ?? 'ble') ||
        (port.route !== 'sta' && base.ble !== 'connected') || !pose ||
        now.atMs < pose.atMs || now.atMs - pose.atMs > motionLimits.telemetryAgeMs) {
      return { ...base, ...extras, attitude: null }
    }
    return {
      ...base,
      ...extras,
      attitude: displayAttitude(pose),
      gimbalMode: pose.gimbalMode,
      yawRelativeDeg: Math.round(pose.yawRelativeDeg * 10) / 10,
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

  // Live-verified on Pocket 3 (01.07.05.01): 04/14 yaw matches +dYawRel in FPV mode,
  // but inverts sign in Follow / Tilt-Locked mode (04/4C 02 08). Pitch never inverts.
  const wireAngleYaw = (yawDeg: number, p: Pose) =>
    yawDeg === 0 ? 0 : (p.gimbalMode === 'follow' ? -yawDeg : yawDeg)

  async function runMotion<T>(command: Motion, signal: AbortSignal,
    complete: (settled: Stamp, signal: AbortSignal) => Promise<T>, manual = false) {
    signal.throwIfAborted()
    connected()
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
      ? { ...command, yawDeg: wireAngleYaw(command.yawDeg, origin) }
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
    activeStartedAtLimit = origin.limit
    lastWriteMs = now
    motionGen++
    let resolveSettled!: (stamp: Stamp) => void
    const settledPromise = new Promise<Stamp>(resolve => { resolveSettled = resolve })
    const witness = new MotionWitness(origin, command, now)
    const plannedAngle = command.kind === 'angle' ? boundedAngle(command.yawDeg, command.pitchDeg, command.maxRateDps) : null
    const motionTimeoutMs = plannedAngle
      ? Math.min(8000, Math.max(motionLimits.timeoutMs, plannedAngle.durationTicks * 100 + 2500))
      : motionLimits.timeoutMs
    let written = false, accepted = false
    let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      controller.abort(new GimbalFault(accepted ? 'settle' : written ? 'ack' : 'write'))
    }, motionTimeoutMs)
    let frameDeadline: ReturnType<typeof setTimeout> | undefined
    const guard = setInterval(() => {
      try {
        connected()
        if (!pose || clock() - pose.atMs > motionLimits.telemetryAgeMs) controller.abort(new GimbalFault('stale'))
      } catch (err) { stop(err) }
    }, 100)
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
        if (p.resetting || !posesNear(positionAtSettle, p)) controller.abort(new GimbalFault('drift'))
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
        controller.abort(result === undefined ? new GimbalFault('malformed') : new GimbalFault('rejected',result))
        return
      }
      accepted = true
      finishIfConfirmed()
    }
    port.trace?.({
      level: 'info', category: 'gimbal', event: 'gimbal.tx',
      fields: {
        source, route, cmd: cmdHex, seq: seqHex, bytes: frame.length, gimbalMode: origin.gimbalMode,
        ...(command.kind === 'recenter'
          ? { mode: command.mode }
          : { yaw: command.yawDeg, wireYaw: wireCommand.kind === 'angle' ? wireCommand.yawDeg : command.yawDeg,
              pitch: command.pitchDeg, rateDps: plannedAngle!.rateDps, durationTicks: plannedAngle!.durationTicks }),
        originYawRel: origin.yawRelativeDeg, originPitch: origin.pitchDeg,
        ...(origin.i16At20Deg !== undefined ? { originI16At20: origin.i16At20Deg } : {}),
      },
    })
    try {
      port.motionMask(true)
      combined.throwIfAborted()
      try {
        await cancellable(port.route === 'sta' ? port.writeSta(frame, combined) : port.writeBle(frame, combined), combined)
        written = true
      } catch {
        combined.throwIfAborted()
        throw new GimbalFault('write')
      }
      const settled = await cancellable(settledPromise, combined)
      clearTimeout(deadline); deadline = undefined
      lastSettledMs = settled.atMs
      const endPose = positionAtSettle ?? pose ?? origin
      port.trace?.({
        level: 'info', category: 'gimbal', event: 'gimbal.settled',
        fields: {
          source, route, cmd: cmdHex, seq: seqHex, ms: Math.round(performance.now() - wallStart),
          endYawRel: endPose.yawRelativeDeg, endPitch: endPose.pitchDeg,
          dYawRel: Math.round((endPose.yawRelativeDeg - origin.yawRelativeDeg) * 10) / 10,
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
      // Physical obstruction (blocked) or dropped link terminates the session; hitting a soft/mechanical
      // travel limit only halts the current motion so look/zoom/status and opposite-direction recovery remain usable.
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
      if (terminalFault) {
        stop(err)
      } else if (!lifetime.signal.aborted) {
        if (err instanceof GimbalFault && err.code === 'limit') {
          try { lastSettledMs = Math.max(lastSettledMs ?? -Infinity, clock()) } catch { /* epoch closed */ }
        }
        // Recoverable action failure (e.g. limit boundary / ACK timeout / reject / frame wait) fails closed for this
        // call and interrupts any queued write without permanently bricking the rest of the live camera session.
        controller.abort()
        port.interruptMotion()
      }
      throw err
    } finally {
      clearTimeout(deadline)
      clearTimeout(frameDeadline)
      clearInterval(guard)
      active = undefined
      activeStartedAtLimit = false
      onPose = undefined
      onAck = undefined
      if (!lifetime.signal.aborted) port.motionMask(false)
    }
  }

  async function observedFrame(settled: Stamp, signal: AbortSignal) {
    return {settled, frame:await image('stable',settled.atMs,signal)}
  }

  function manualSteer(yawDeg: number, pitchDeg: number, onEnd?: (summary: SteerSummary) => void) {
    connected()
    if (!armed) throw new Error('Motion requires explicit execute and risk confirmation')
    if (active) throw new GimbalFault('busy')
    const now = clock()
    if (!pose) throw new GimbalFault('missing')
    if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    const plan = steerMotionPlan(yawDeg, pitchDeg, rotationSpeedDegPerSec)
    const fault = motionPoseFault(pose, { kind: 'angle', yawDeg: plan.yawDeg, pitchDeg: plan.pitchDeg })
    if (fault) throw fault
    if (pose.resetting) throw new GimbalFault('reset')
    if (steer && steer.yawSign === plan.yawSign && steer.pitchSign === plan.pitchSign && steer.rateDps === plan.rateDps) {
      clearTimeout(steer.watchdog)
      steer.watchdog = setTimeout(() => endSteer(), 550)
      if (onEnd) steer.onEnd = onEnd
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
        route, gimbalMode: origin.gimbalMode, yaw: plan.yawDeg, wireYaw: wireAngleYaw(plan.yawDeg, origin),
        pitch: plan.pitchDeg, rateDps: plan.rateDps,
        durationTicks: plan.durationTicks, intervalMs: plan.intervalMs,
        originYawRel: origin.yawRelativeDeg, originPitch: origin.pitchDeg,
        ...(origin.i16At20Deg !== undefined ? { originI16At20: origin.i16At20Deg } : {}),
      },
    })
    const sendStep = () => {
      const current = steer
      if (!current || current.controller !== controller || combined.aborted || current.inFlight) return
      try { connected() } catch (err) { endSteer(err instanceof GimbalFault ? err : new GimbalFault('link')); return }
      let stepNow: number
      try { stepNow = clock() } catch { endSteer(new GimbalFault('link')); return }
      if (!pose || stepNow < pose.atMs || stepNow - pose.atMs > motionLimits.telemetryAgeMs) {
        endSteer(new GimbalFault('stale')); return
      }
      if (pose.blocked) { stop(new GimbalFault('blocked')); return }
      const pf = motionPoseFault(pose, { kind: 'angle', yawDeg: plan.yawDeg, pitchDeg: plan.pitchDeg })
      if (pf) { endSteer(pf); return }
      const seq = moveSeq = (moveSeq + 1) & 0xffff
      const frame = buildCommand({
        kind: 'angle', yawDeg: wireAngleYaw(plan.yawDeg, pose), pitchDeg: plan.pitchDeg,
        maxRateDps: plan.rateDps,
      }, seq)
      if (current.pendingSeqs.size >= 8) {
        const oldest = current.pendingSeqs.values().next().value
        if (oldest !== undefined) current.pendingSeqs.delete(oldest)
      }
      current.pendingSeqs.add(seq)
      current.steps++
      current.inFlight = true
      motionGen++
      const write = port.route === 'sta' ? port.writeSta(frame, combined) : port.writeBle(frame, combined)
      void cancellable(write, combined).catch(() => {
        if (steer?.controller === controller && !combined.aborted) endSteer(new GimbalFault('write'))
      }).finally(() => {
        if (steer?.controller === controller) steer.inFlight = false
      })
    }
    const interval = setInterval(sendStep, plan.intervalMs)
    const watchdog = setTimeout(() => endSteer(), 550)
    steer = {
      yawSign: plan.yawSign, pitchSign: plan.pitchSign, yawDeg: plan.yawDeg, pitchDeg: plan.pitchDeg,
      rateDps: plan.rateDps, startedWall: performance.now(), origin,
      steps: 0, acked: 0, busy: 0, inFlight: false, pendingSeqs: new Set(),
      interval, watchdog, controller, onEnd,
    }
    sendStep()
  }

  async function sendControl(command: CameraControlCommand, signal: AbortSignal, label: string): Promise<Uint8Array> {
    signal.throwIfAborted()
    connected()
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
    const bounded = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(2500)])
    let resolveAck!: (reply: { status: number | undefined; payload: Uint8Array }) => void
    const ackPromise = new Promise<{ status: number | undefined; payload: Uint8Array }>(r => { resolveAck = r })
    pendingControls.set(ctrlKey, resolveAck)
    port.trace?.({
      level: 'info', category: 'duml', event: 'duml.ctrl_tx',
      fields: { route, cmd: cmdHex, receiver: '0x' + entry.receiver.toString(16).padStart(2, '0'), seq: seqHex, label },
    })
    try {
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
      pendingControls.delete(ctrlKey)
    }
  }

  async function gotoPreset(slot: PresetSlot, signal: AbortSignal): Promise<void> {
    const saved = presets.get(slot)
    if (!saved) throw new Error(`预设机位 ${slot} 尚未保存。`)
    signal.throwIfAborted()
    connected()
    if (!armed) throw new Error('Motion requires explicit execute and risk confirmation')
    if (active || steer) throw new GimbalFault('busy')
    const now = clock()
    if (!pose) throw new GimbalFault('missing')
    if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
    if (pose.blocked) throw new GimbalFault('blocked')
    if (pose.resetting) throw new GimbalFault('reset')
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal, lifetime.signal, AbortSignal.timeout(15000)])
    active = controller
    activeStartedAtLimit = true
    motionGen++
    port.motionMask(true)
    port.trace?.({
      level: 'info', category: 'gimbal', event: 'gimbal.preset_goto',
      fields: {
        slot, targetYawRel: saved.yawRelativeDeg, targetPitch: saved.pitchDeg,
        originYawRel: pose.yawRelativeDeg, originPitch: pose.pitchDeg,
      },
    })
    try {
      for (let stepIdx = 0; stepIdx < 16; stepIdx++) {
        combined.throwIfAborted()
        connected()
        const stepNow = clock()
        if (!pose || stepNow < pose.atMs || stepNow - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
        if (pose.blocked) { stop(new GimbalFault('blocked')); throw new GimbalFault('blocked') }
        const dYaw = angleDifference(saved.yawRelativeDeg, pose.yawRelativeDeg)
        const dPitch = angleDifference(saved.pitchDeg, pose.pitchDeg)
        if (Math.abs(dYaw) <= 1.5 && Math.abs(dPitch) <= 1.5) break
        const stepYaw = Math.max(-motionLimits.yawStepDeg, Math.min(motionLimits.yawStepDeg, Math.round(dYaw * 10) / 10))
        const stepPitch = Math.max(-motionLimits.pitchStepDeg, Math.min(motionLimits.pitchStepDeg, Math.round(dPitch * 10) / 10))
        const target = boundedAngle(stepYaw, stepPitch, rotationSpeedDegPerSec)
        const seq = moveSeq = (moveSeq + 1) & 0xffff
        const frame = buildCommand({
          kind: 'angle', yawDeg: wireAngleYaw(target.yawDeg, pose), pitchDeg: target.pitchDeg,
          maxRateDps: target.rateDps,
        }, seq)
        const ctrlKey = `4:4:20:${seq}`
        let resolveAck!: (reply: { status: number | undefined; payload: Uint8Array }) => void
        const ackPromise = new Promise<{ status: number | undefined; payload: Uint8Array }>(r => { resolveAck = r })
        pendingControls.set(ctrlKey, resolveAck)
        try {
          const write = port.route === 'sta' ? port.writeSta(frame, combined) : port.writeBle(frame, combined)
          await cancellable(write, combined)
          const reply = await cancellable(ackPromise, AbortSignal.any([combined, AbortSignal.timeout(2000)]))
          if (reply.status !== 0 && reply.status !== 0xd7) {
            throw new GimbalFault(reply.status === undefined ? 'malformed' : 'rejected', reply.status)
          }
        } finally {
          pendingControls.delete(ctrlKey)
        }
        await cancellable(new Promise<void>(r => setTimeout(r, target.durationTicks * 100 + 120)), combined)
      }
      lastSettledMs = clock()
      lastWriteMs = lastSettledMs
      motionGen++
    } finally {
      active = undefined
      activeStartedAtLimit = false
      if (!lifetime.signal.aborted) port.motionMask(false)
    }
  }

  async function gimbalSettings(input: GimbalSettingsInput, signal: AbortSignal): Promise<ControlCommandResult> {
    const applied: string[] = []
    if (input.mode) {
      if (input.mode === 'follow') {
        await sendControl({ kind: 'gimbalMode', mode: 'follow' }, signal, 'mode:follow')
        await sendControl({ kind: 'gimbalTiltLock', locked: false }, signal, 'tiltLock:off')
      } else if (input.mode === 'tilt_locked') {
        await sendControl({ kind: 'gimbalMode', mode: 'follow' }, signal, 'mode:follow')
        await sendControl({ kind: 'gimbalTiltLock', locked: true }, signal, 'tiltLock:on')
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
    if (input.preset) {
      const { action, slot } = input.preset
      if (action === 'save') {
        connected()
        const now = clock()
        if (!pose) throw new GimbalFault('missing')
        if (now < pose.atMs || now - pose.atMs > motionLimits.telemetryAgeMs) throw new GimbalFault('stale')
        presets.set(slot, { yawRelativeDeg: pose.yawRelativeDeg, pitchDeg: pose.pitchDeg })
        port.trace?.({
          level: 'info', category: 'gimbal', event: 'gimbal.preset_save',
          fields: { slot, yawRel: pose.yawRelativeDeg, pitch: pose.pitchDeg },
        })
        emitDeviceTelemetry(true)
        applied.push(`preset:${slot}=saved`)
      } else if (action === 'clear') {
        presets.delete(slot)
        emitDeviceTelemetry(true)
        applied.push(`preset:${slot}=cleared`)
      } else {
        await gotoPreset(slot, signal)
        applied.push(`preset:${slot}=goto`)
      }
    }
    return { applied, status: status() }
  }

  async function cameraControl(input: CameraControlInput, signal: AbortSignal): Promise<ControlCommandResult> {
    const applied: string[] = []
    if (input.zoom !== undefined) {
      await sendControl({ kind: 'digitalZoom', zoom: input.zoom }, signal, `zoom:${input.zoom.toFixed(1)}x`)
      applied.push(`zoom=${input.zoom.toFixed(1)}x`)
    }
    if (input.medTele !== undefined) {
      await sendControl({ kind: 'medTele', enabled: input.medTele }, signal, `medTele:${input.medTele ? 'on' : 'off'}`)
      applied.push(`medTele=${input.medTele ? 'on' : 'off'}`)
    }
    if (input.exposureMode !== undefined) {
      await sendControl({ kind: 'exposureMode', mode: input.exposureMode }, signal, `expMode:${input.exposureMode}`)
      applied.push(`exposureMode=${input.exposureMode}`)
    }
    if (input.ev !== undefined) {
      await sendControl({ kind: 'ev', ev: input.ev }, signal, `ev:${input.ev >= 0 ? '+' : ''}${input.ev.toFixed(1)}`)
      applied.push(`ev=${input.ev >= 0 ? '+' : ''}${input.ev.toFixed(1)}`)
    }
    if (input.iso !== undefined) {
      await sendControl({ kind: 'iso', iso: input.iso }, signal, `iso:${input.iso}`)
      applied.push(`iso=${input.iso}`)
    }
    if (input.whiteBalance !== undefined) {
      if (input.whiteBalance === 'auto') {
        await sendControl({ kind: 'whiteBalance', mode: 'auto' }, signal, 'wb:auto')
        applied.push('whiteBalance=auto')
      } else {
        const k = Math.round(input.whiteBalance / 100) * 100
        await sendControl({ kind: 'whiteBalance', mode: 'custom', kelvin: k }, signal, `wb:${k}K`)
        applied.push(`whiteBalance=${k}K`)
      }
    }
    if (input.color !== undefined) {
      await sendControl({ kind: 'colorProfile', profile: input.color }, signal, `color:${input.color}`)
      applied.push(`color=${input.color}`)
    }
    if (input.action === 'photo') {
      await sendControl({ kind: 'takePhoto' }, signal, 'photo')
      applied.push('action=photo')
    } else if (input.action === 'record_start' || input.action === 'record_stop') {
      await sendControl({ kind: 'recordVideo', start: input.action === 'record_start' }, signal, input.action)
      applied.push(`action=${input.action}`)
    }
    return { applied, status: status() }
  }

  async function trackSubject(input: TrackSubjectInput, signal: AbortSignal): Promise<ControlCommandResult> {
    const applied: string[] = []
    if (input.action === 'start') {
      trackingReqId = (trackingReqId % 0xffff) + 1
      await sendControl({
        kind: 'trackBox', requestId: trackingReqId,
        centerX: input.centerX, centerY: input.centerY, width: input.width, height: input.height,
      }, signal, `track:start#${trackingReqId}`)
      let activeNow = true
      try {
        const pollReply = await sendControl({ kind: 'readTrackingStatus' }, signal, 'track:poll')
        const parsed = parseTrackingPollReply(pollReply)
        if (parsed !== null) activeNow = parsed
      } catch { /* best-effort status confirmation; 02/A6 ACK already succeeded */ }
      tracking = {
        active: activeNow,
        centerX: Math.round(input.centerX * 10000) / 10000,
        centerY: Math.round(input.centerY * 10000) / 10000,
        width: Math.round(input.width * 10000) / 10000,
        height: Math.round(input.height * 10000) / 10000,
      }
      emitDeviceTelemetry(true)
      applied.push(`tracking=${activeNow ? 'locked' : 'sent'}`)
    } else if (input.action === 'stop') {
      await sendControl({ kind: 'stopTracking' }, signal, 'track:stop')
      tracking = { active: false, centerX: 0, centerY: 0, width: 0, height: 0 }
      emitDeviceTelemetry(true)
      applied.push('tracking=stopped')
    } else {
      const reply = await sendControl({ kind: 'readTrackingStatus' }, signal, 'track:status')
      const locked = parseTrackingPollReply(reply)
      if (locked !== null) {
        tracking = locked
          ? (tracking ?? { active: true, centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 })
          : { active: false, centerX: 0, centerY: 0, width: 0, height: 0 }
        if (locked) tracking.active = true
        emitDeviceTelemetry(true)
      }
      applied.push(`tracking=${locked === true ? 'locked' : locked === false ? 'idle' : 'unknown'}`)
    }
    return { applied, status: status() }
  }

  return {
    epoch, status, stop,
    // Manual controls confirm telemetry. A model turn also needs a dated image.
    manualMotion(command, signal) { return runMotion(command,signal,async settled=>settled,true) },
    manualSteer,
    stopSteer() { return endSteer(undefined, true) },
    getRotationSpeed() { return rotationSpeedDegPerSec },
    gimbalSettings,
    cameraControl,
    trackSubject,
    dispose() { pendingControls.clear(); stop(); unsubscribe() },
    async look(view, signal) {
      if (active || steer) throw new Error('View unstable during gimbal movement')
      const gen = motionGen
      const frameWaitMs = Math.max(motionLimits.timeoutMs, (port.frameDelayMs ?? 0) + 3000)
      const frame = await image(view, lastSettledMs, AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(frameWaitMs)]))
      if (gen !== motionGen || active || steer) throw new Error('View changed while retrieving frame')
      return frame
    },
    async zoom(region, signal) {
      if (!port.zoomImage) throw new Error('ROI zoom unavailable on this host bridge.')
      if (active || steer) throw new Error('View unstable during gimbal movement')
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
      return result
    },
    async move(yaw, pitch, signal, speedDegPerSec) {
      const rate = speedDegPerSec !== undefined
        ? validateRotationSpeed(speedDegPerSec, 'speed_deg_per_sec')
        : rotationSpeedDegPerSec
      const { yawDeg, pitchDeg, rateDps } = boundedAngle(yaw, pitch, rate)
      return runMotion({ kind: 'angle', yawDeg, pitchDeg, maxRateDps: rateDps }, signal, observedFrame)
    },
    async recenter(mode, signal) {
      await runMotion({ kind: 'recenter', mode }, signal, observedFrame)
      return status()
    },
  }
}
