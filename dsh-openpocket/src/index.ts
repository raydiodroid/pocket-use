import {
  antiFlickerCodeMap, captureModeCodeMap, defaultSteerCurve, focusModeCodeMap, gimbalControlLimits,
  gimbalRotationPresets, isoMaxCodeMap, motionLimits, photoCountdownValues, photoRatioCodeMap,
  recenterModeCodeMap, resolveRotationSpeedInput, shutterSpeedValueMap, validateVelocityCommand,
} from './commands.js'
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraExposureMode, CameraFocusMode,
  CameraIso, CameraIsoMax, CameraPhotoCountdown, CameraPhotoRatio, CameraShutterSpeed, GimbalLimitAxis,
  GimbalMode, GimbalRotationPreset, GimbalSpeed, GimbalSteerCurve, GimbalWorkModeRequest, RecenterMode,
} from './commands.js'
import type { FrameDiffHotspot } from './observation.js'
import { createPocketHost } from './host.js'
import type { HostContext, PluginConfig } from './host.js'
import { formatEntryLine } from './diagnostic-log.js'
import type { CropRegion, Source, Stamp } from './bridge.js'
import { platformConfig } from './platform-config.js'
import { bindPocketCommands } from './bootstrap.js'
import type { ConsoleContext } from './bootstrap.js'

export const name = 'dsh-openpocket'
export const inject = ['tools']

export type PresetSlot = 'A' | 'B' | 'C'

export interface PresetPose {
  yawRelativeDeg: number
  pitchDeg: number
  rollDeg: number
}

export interface ObservationAttitude {
  yawRelativeDeg: number
  pitchDeg: number
  rollDeg: number
  limitAxes: readonly GimbalLimitAxis[]
}

export interface GimbalSettingsInput {
  mode?: GimbalWorkModeRequest
  speed?: GimbalSpeed
  rotationSpeedDegPerSec?: number
  steerCurve?: GimbalSteerCurve
  preset?: { action: 'save' | 'goto' | 'clear'; slot: PresetSlot }
}

export interface FrameCompareInput {
  action: 'snapshot' | 'compare'
  threshold?: number
  updateBaseline?: boolean
}

export interface FrameCompareResult {
  action: 'snapshot' | 'compare'
  baselineInitialized: boolean
  baselineAtMs: number
  currentAtMs: number
  elapsedMs: number
  changed: boolean
  threshold: number
  globalLumaShift: number
  localMotionScore: number
  maxCellDelta: number
  changedCellRatio: number
  hotspot: FrameDiffHotspot | null
  gridCols: number
  gridRows: number
  recommendation: 'baseline_captured' | 'scene_changed_call_look' | 'scene_stable'
}

export interface PrivacyPauseResult {
  paused: boolean
  status: Status
}

export interface StopGimbalInput {
  stopTracking?: boolean
}

export interface StopGimbalResult {
  applied: readonly string[]
  stoppedSteer: boolean
  stoppedMotion: boolean
  stoppedTracking: boolean
  status: Status
}

export interface CameraParamsSnapshot {
  zoom?: number | null
  medTele?: boolean | null
  exposureMode?: CameraExposureMode | null
  ev?: number | null
  whiteBalance?: 'auto' | number | null
  color?: CameraColorProfile | null
  focusMode?: CameraFocusMode | null
  productShowcase?: boolean | null
  shutterSpeed?: CameraShutterSpeed | null
  iso?: CameraIso | null
  isoMax?: CameraIsoMax | null
  aeLock?: boolean | null
  antiFlicker?: CameraAntiFlicker | null
  photoCountdown?: CameraPhotoCountdown | null
  photoRatio?: CameraPhotoRatio | null
  audioParamHex?: string | null
  hardwareSyncedKeys?: readonly string[]
}

export interface CameraControlInput {
  zoom?: number
  medTele?: boolean
  exposureMode?: CameraExposureMode
  shutterSpeed?: CameraShutterSpeed
  ev?: number
  iso?: CameraIso
  isoMax?: CameraIsoMax
  focusMode?: CameraFocusMode
  productShowcase?: boolean
  aeLock?: boolean
  antiFlicker?: CameraAntiFlicker
  photoCountdown?: CameraPhotoCountdown
  photoRatio?: CameraPhotoRatio
  whiteBalance?: 'auto' | number
  color?: CameraColorProfile
  captureMode?: CameraCaptureMode
  allowStreamInterrupt?: boolean
  syncParams?: boolean
  action?: 'photo' | 'record_start' | 'record_stop'
}

export interface GimbalWaypoint {
  yawRelativeDeg: number
  pitchDeg: number
  rollDeg?: number
  dwellMs?: number
}

export interface MoveGimbalOptions {
  rollDeltaDeg?: number
}

export interface AbsoluteGimbalTarget {
  yawRelativeDeg?: number
  pitchDeg?: number
  rollDeg?: number
  speedDegPerSec?: number
}

export interface VelocityGimbalInput {
  yawDps?: number
  pitchDps?: number
  rollDps?: number
  durationMs: number
}

export interface GimbalPathInput {
  presets?: readonly PresetSlot[]
  waypoints?: readonly GimbalWaypoint[]
  speedDegPerSec?: number
  dwellMs?: number
  loops?: number
}

export interface GimbalPathResult {
  applied: readonly string[]
  effectiveRateDegPerSec: number
  visited: number
  loopsCompleted: number
  status: Status
}

export interface TrackingState {
  active: boolean
  centerX: number
  centerY: number
  width: number
  height: number
}

export type TrackSubjectInput =
  | { action: 'start'; centerX: number; centerY: number; width: number; height: number }
  | { action: 'stop' }
  | { action: 'status' }

export interface ControlCommandResult {
  applied: readonly string[]
  notes?: readonly string[]
  status: Status
}

export interface Status {
  /** Whether this receiver can prove a frame was captured after settling. */
  canConfirmPostMotionFrame?: boolean
  ble: 'disconnected' | 'connected'
  rtmp: 'stopped' | 'streaming'
  control: 'none' | 'ble' | 'sta'
  activeInputs: readonly Source[]
  dsh: 'registered'
  modelLink: 'unknown' | 'online' | 'offline'
  model: 'unknown' | 'image' | 'text' | 'vl-fallback'
  attitude: { yawDeg: number; yawRelativeDeg?: number; pitchDeg: number; rollDeg: number; blocked: boolean; limit: boolean } | null
  limitAxes?: readonly GimbalLimitAxis[]
  softLimitAxes?: readonly GimbalLimitAxis[]
  batteryPercent: number | null
  batteryCharging?: boolean | null
  temperatureC: number | null
  overheat: boolean | null
  gimbalMode?: GimbalMode | null
  yawRelativeDeg?: number | null
  camera?: { recording: boolean; playback: boolean; captureMode: string | null } | null
  cameraParams?: CameraParamsSnapshot | null
  sdPresent?: boolean | null
  sdFreeMb?: number | null
  sdTotalMb?: number | null
  presets?: readonly PresetSlot[]
  presetPoses?: Partial<Record<PresetSlot, PresetPose>>
  tracking?: TrackingState | null
  rotationSpeedDegPerSec?: number
  steerCurve?: GimbalSteerCurve
  privacyPaused?: boolean
  rotationSpeedBounds?: {
    readonly minDegPerSec: number
    readonly maxDegPerSec: number
    readonly presets: Readonly<Record<GimbalRotationPreset, number>>
  }
  gimbalLimits?: typeof gimbalControlLimits
}

/** DSH image attachment produced by the host from the selected JPEG. */
interface ImageRef {
  attachmentId: string
  mediaType: 'image/jpeg'
  bytes: number
  width: number
  height: number
}

export interface Observation {
  epoch: string
  captureEarliestMs: number | null
  receivedAtMs: number
  attachment: ImageRef
  attitude?: ObservationAttitude
  region?: CropRegion
  sequence?: readonly {ptsMs:number; attachment:ImageRef}[]
  /** Only supplied when DSH routes this exact attachment through the configured VL provider. */
  visionText?: string
}

/** Pure TS session controller seam. The host binds an activated bridge to one DSH conversation. */
export interface PocketSession {
  readonly epoch: string
  status(): Status
  look(view: 'stable' | 'recent', signal: AbortSignal): Promise<Observation>
  zoom?(region: CropRegion, signal: AbortSignal): Promise<Observation>
  move(yawDeltaDeg: number, pitchDeltaDeg: number, signal: AbortSignal, speedDegPerSec?: number, options?: MoveGimbalOptions):
    Promise<{ settled: Stamp; frame: Observation }>
  moveAbsolute?(target: AbsoluteGimbalTarget, signal: AbortSignal):
    Promise<{ settled: Stamp; frame: Observation }>
  moveVelocity?(input: VelocityGimbalInput, signal: AbortSignal):
    Promise<{ settled: Stamp; frame: Observation }>
  recenter(mode: RecenterMode, signal: AbortSignal): Promise<Status>
  gimbalSettings?(input: GimbalSettingsInput, signal: AbortSignal): Promise<ControlCommandResult>
  cameraControl?(input: CameraControlInput, signal: AbortSignal): Promise<ControlCommandResult>
  trackSubject?(input: TrackSubjectInput, signal: AbortSignal): Promise<ControlCommandResult>
  compareFrames?(input: FrameCompareInput, signal: AbortSignal): Promise<FrameCompareResult>
  setPrivacyPause?(paused: boolean, signal: AbortSignal, requester?: string): Promise<PrivacyPauseResult>
  stopGimbal?(input: StopGimbalInput, signal: AbortSignal): Promise<StopGimbalResult>
  runGimbalPath?(input: GimbalPathInput, signal: AbortSignal): Promise<GimbalPathResult>
}

type Result = Status | Observation | ControlCommandResult | FrameCompareResult | PrivacyPauseResult | StopGimbalResult | GimbalPathResult
type Args = Record<string, unknown>
interface Tool {
  name: string
  description: string
  parameters: object
  output: {
    schema: object
    render(args: unknown, result: Result): object[]
  }
  execute(args: Args, exec: { signal: AbortSignal; agent?: {id: string} }): Promise<Result>
}
interface PluginLogger {
  info?(message: string): unknown
  warn?(message: string): unknown
  error?(message: string): unknown
}
interface SystemPromptService {
  section(spec: { name: string; order: number; interpolate?: boolean; text: (input: { agent?: { id: string } }) => string }): (() => void) | void
}
interface Context extends HostContext, ConsoleContext {
  provide?(name:string, value:unknown): unknown
  inject?(deps: readonly string[], callback: (scope: Context) => unknown): unknown
  effect?(setup:()=>((() => void) | (() => Promise<void>) | void), label:string): unknown
  logger?: PluginLogger | ((name: string) => PluginLogger)
  systemPrompt?: SystemPromptService
  on?: {
    (event: 'dispose', fn:()=>Promise<void>): unknown
    (event: 'agent/disposed', fn:(event:{agent:{id:string}})=>void): () => void
  }
  tools: { register(tool: Tool): unknown }
  /** Supplied only after explicit operator activation of an established bridge. */
  openpocket?: { session(id?:string): PocketSession | undefined }
}

const rotationSpeedBounds = Object.freeze({
  minDegPerSec: motionLimits.minDegreesPerSecond,
  maxDegPerSec: motionLimits.maxDegreesPerSecond,
  presets: gimbalRotationPresets,
})

function idleStatus(): Status {
  return {
    ble: 'disconnected', rtmp: 'stopped', control: 'none', activeInputs: [],
    dsh: 'registered', modelLink: 'unknown', model: 'unknown', attitude: null, limitAxes: [],
    batteryPercent: null, batteryCharging: null, temperatureC: null, overheat: null,
    rotationSpeedDegPerSec: motionLimits.defaultRotationSpeedDegPerSec,
    steerCurve: defaultSteerCurve,
    privacyPaused: false,
    rotationSpeedBounds,
    gimbalLimits: gimbalControlLimits,
  }
}

function parameters(properties: Record<string, object>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const noArgs = parameters({})
const output = {
  schema: { type: 'object' },
  render(_args: unknown, result: Result) {
    if ('attachment' in result) {
      const { attachment, sequence, visionText, ...timing } = result
      if (visionText !== undefined) {
        if (!visionText.trim()) throw new Error('Vision provider returned an empty caption.')
        return [{ type: 'text', text: JSON.stringify({ ...timing, visualDescription: visionText }) }]
      }
      const frames = sequence?.flatMap(f => [
        {type:'text', text:'PTS ' + f.ptsMs + ' ms'}, {type:'image', attachment:f.attachment}
      ]) ?? [{type:'image', attachment}]
      return [{type:'text', text:JSON.stringify(timing)}, ...frames]
    }
    return [{ type: 'text', text: JSON.stringify(result) }]
  },
}

/** Resolve the active controller at invocation time, including after reconnect. */
export function registerTools(ctx: Context, session?: PocketSession | ((id?:string) => PocketSession | undefined)): void {
  const resolve = (id?:string) => typeof session === 'function' ? session(id) : session
  function active(signal: AbortSignal, id?:string): PocketSession {
    signal.throwIfAborted()
    const selected = resolve(id)
    if (!selected) throw new Error('Pocket 3 session unavailable (device not active for this conversation).')
    return selected
  }

  ctx.tools.register({
    name: 'pocket_status',
    description: 'Read Pocket 3 link state (ble/rtmp/sta), battery, temp, microSD space, gimbal attitude & mode, saved A/B/C presetPoses, ActiveTrack state, privacy pause, and cached/synced cameraParams. If canConfirmPostMotionFrame is false, calibrate the receiver delay before using pocket_move_gimbal or relying on post-motion vision. Use yawRelativeDeg (handle-relative) for limits/targets. Attitude is null for stale telemetry (>500 ms). Hardware reads are listed in hardwareSyncedKeys.',
    parameters: noArgs, output,
    async execute(_args, exec) { return resolve(exec?.agent?.id)?.status() ?? idleStatus() },
  })
  ctx.tools.register({
    name: 'pocket_look',
    description: 'Capture and return the latest clear Pocket 3 JPEG ("stable") or cached recent-change storyboard ("recent", not a newly recorded clip), together with current gimbal attitude (yawRelativeDeg/pitchDeg/rollDeg/limitAxes). Call directly whenever the user asks to see or find something; reserve pocket_compare_frames for periodic watch of a static scene. Fails while gimbal is moving or privacy-paused.',
    parameters: parameters({ view: { type: 'string', enum: ['stable', 'recent'], description: '"stable": newest clear frame; "recent": cached recent-change frames with PTS timestamps.' } }), output,
    async execute({ view = 'stable' }, { signal, agent }) {
      if (view !== 'stable' && view !== 'recent') throw new Error('Expected stable or recent.')
      const current = active(signal, agent?.id)
      const frame = await current.look(view, signal)
      signal.throwIfAborted()
      if (frame.epoch !== current.epoch) throw new Error('Frame belongs to a previous stream.')
      return frame
    },
  })
  ctx.tools.register({
    name: 'pocket_zoom',
    description: 'Software crop-zoom a normalized top-left [0..1] ROI of the current live stream frame (returns JPEG + current attitude) to read small text or details. Does NOT change camera optical/digital zoom — combine with pocket_camera_control(zoom=...) for higher distant detail. Accepts hotspot ROI from pocket_compare_frames directly. Fails while moving or privacy-paused.',
    parameters: parameters({
      x: { type: 'number', description: 'Left edge in [0, 1) (origin is image top-left).' },
      y: { type: 'number', description: 'Top edge in [0, 1) (origin is image top-left).' },
      width: { type: 'number', description: 'Crop width in [0.05, 1].' },
      height: { type: 'number', description: 'Crop height in [0.05, 1].' },
    }, ['x', 'y', 'width', 'height']), output,
    async execute({ x, y, width, height }, { signal, agent }) {
      if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
          ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 0.05 || height < 0.05 ||
          width > 1 || height > 1 || x + width > 1.001 || y + height > 1.001) {
        throw new Error('Expected normalized ROI bounds: x,y in [0,1), width,height in [0.05,1], x+width<=1, y+height<=1.')
      }
      const current = active(signal, agent?.id)
      if (!current.zoom) throw new Error('ROI zoom unavailable on this session.')
      const frame = await current.zoom({ x, y, width, height }, signal)
      signal.throwIfAborted()
      if (frame.epoch !== current.epoch) throw new Error('Frame belongs to a previous stream.')
      return frame
    },
  })
  ctx.tools.register({
    name: 'pocket_move_gimbal',
    description: 'Rotate Pocket 3 3-axis gimbal in one mutually exclusive mode — (1) relative delta, (2) handle-relative absolute target (yawRelative [-235°, +58°], pitch [-70°, +120°], roll [-45°, +45°]; prefer this over yaw_delta_deg when returning to a known angle like -180° selfie), or (3) one-way timed velocity sweep (04/0C, calibrated 1:1 physical deg/s <=120°/s, 200–5000 ms, single direction only — use pocket_gimbal_path with dwell_ms=0 for rapid back-and-forth gestures) — then wait to settle and return post-settle JPEG + settled attitude (yawRelativeDeg/pitchDeg/rollDeg/limitAxes). Passing multiple axes moves simultaneously in a diagonal arc; pass a single axis for pure horizontal/vertical movement. Unmirrored first-person centering rule (all orientations, 1x FOV ~80°H x 48°V): subject left -> yaw_delta_deg < 0, right -> > 0, up -> pitch_delta_deg > 0, down -> < 0. Constraints: 1 s throttle between calls; absolute target within 1° throws; does not auto-cancel ActiveTrack; limit hits stop safely and report escape guidance.',
    parameters: parameters({
      yaw_delta_deg: { type: 'number', minimum: -motionLimits.maxToolYawDeltaDeg, maximum: motionLimits.maxToolYawDeltaDeg, description: '[Mode 1 relative — do not mix with target_* or velocity_*] Pan deg: -left (chases subject on left of image, increases yawRelativeDeg toward +58°), +right (chases subject on right, decreases yawRelativeDeg toward -235°). Auto-segmented >45°.' },
      pitch_delta_deg: { type: 'number', minimum: -motionLimits.maxToolPitchDeltaDeg, maximum: motionLimits.maxToolPitchDeltaDeg, description: '[Mode 1 relative] Tilt deg: +up (chases subject near top of image, toward +120°), -down (chases subject near bottom, toward -70°). Auto-segmented >30°.' },
      roll_delta_deg: { type: 'number', minimum: -motionLimits.maxToolRollDeltaDeg, maximum: motionLimits.maxToolRollDeltaDeg, description: '[Mode 1 relative] Optional roll deg ([-45°, +45°], auto-segmented >30°).' },
      target_yaw_relative_deg: { type: 'number', minimum: motionLimits.minTargetYawDeg, maximum: motionLimits.maxTargetYawDeg, description: '[Mode 2 absolute — do not mix with *_delta_deg or velocity_*] Handle-relative absolute yaw target in [-235°, +58°] (0°=front, -180°=selfie; use yawRelativeDeg, NOT attitude.yawDeg).' },
      target_pitch_deg: { type: 'number', minimum: motionLimits.minTargetPitchDeg, maximum: motionLimits.maxTargetPitchDeg, description: '[Mode 2 absolute] Level-referenced absolute pitch target in [-70°, +120°] (-70°=down stop, 0°=level, +120°=up stop).' },
      target_roll_deg: { type: 'number', minimum: -motionLimits.maxTargetRollDeg, maximum: motionLimits.maxTargetRollDeg, description: '[Mode 2 absolute] Absolute roll target in [-45°, +45°].' },
      velocity_yaw_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: '[Mode 3 velocity — do not mix with *_delta_deg or target_*] One-way yaw rate deg/s (+right, -left, -120..+120; requires duration_ms; combined norm <= 120 deg/s).' },
      velocity_pitch_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: '[Mode 3 velocity] One-way pitch rate deg/s (+up, -down, -120..+120; requires duration_ms).' },
      velocity_roll_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: '[Mode 3 velocity] One-way roll rate deg/s (-120..+120; requires duration_ms).' },
      duration_ms: { type: 'integer', minimum: motionLimits.minVelocityDurationMs, maximum: motionLimits.maxVelocityDurationMs, description: '[Mode 3 velocity] Required sweep duration in ms (200–5000 ms), followed by an automatic stop brake.' },
      speed_deg_per_sec: {
        type: 'number',
        minimum: motionLimits.minDegreesPerSecond,
        maximum: motionLimits.maxDegreesPerSecond,
        description: `Optional angular rotation speed in deg/s for Mode 1/2 moves (${motionLimits.minDegreesPerSecond}–${motionLimits.maxDegreesPerSecond} deg/s; overrides default for this call only).`,
      },
      speed_preset: {
        type: 'string',
        enum: ['slow', 'normal', 'fast', 'turbo'],
        description: 'Optional speed preset for Mode 1/2 moves: slow (30°/s), normal (60°/s), fast (90°/s), turbo (120°/s). Mutually exclusive with speed_deg_per_sec.',
      },
    }), output,
    async execute(args, { signal, agent }) {
      const hasRel = args.yaw_delta_deg !== undefined || args.pitch_delta_deg !== undefined || args.roll_delta_deg !== undefined
      const hasAbs = args.target_yaw_relative_deg !== undefined || args.target_pitch_deg !== undefined || args.target_roll_deg !== undefined
      const hasVel = args.velocity_yaw_dps !== undefined || args.velocity_pitch_dps !== undefined ||
        args.velocity_roll_dps !== undefined || args.duration_ms !== undefined
      const modeCount = Number(hasRel) + Number(hasAbs) + Number(hasVel)
      if (modeCount === 0) {
        throw new Error('Specify relative deltas (yaw_delta_deg/pitch_delta_deg/roll_delta_deg), absolute targets, or velocity_yaw/pitch/roll_dps + duration_ms.')
      }
      if (modeCount > 1) {
        throw new Error('Choose only one mode per call: relative deltas, absolute targets, or timed velocity.')
      }
      let out: { settled: Stamp; frame: Observation }
      let current: PocketSession
      let epoch: string
      if (hasVel) {
        if (args.speed_deg_per_sec !== undefined || args.speed_preset !== undefined) {
          throw new Error('Timed velocity mode uses velocity_*_dps directly; omit speed_deg_per_sec and speed_preset.')
        }
        const yawDps = args.velocity_yaw_dps ?? 0
        const pitchDps = args.velocity_pitch_dps ?? 0
        const rollDps = args.velocity_roll_dps ?? 0
        if (typeof yawDps !== 'number' || typeof pitchDps !== 'number' || typeof rollDps !== 'number') {
          throw new Error('Expected numeric velocity_*_dps values.')
        }
        validateVelocityCommand(yawDps, pitchDps, rollDps, true)
        const durationMs = args.duration_ms
        if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) ||
            durationMs < motionLimits.minVelocityDurationMs || durationMs > motionLimits.maxVelocityDurationMs) {
          throw new Error(`Expected duration_ms in [${motionLimits.minVelocityDurationMs}, ${motionLimits.maxVelocityDurationMs}].`)
        }
        current = active(signal, agent?.id)
        if (!current.moveVelocity) throw new Error('Timed velocity sweep unavailable on this session.')
        epoch = current.epoch
        out = await current.moveVelocity({ yawDps, pitchDps, rollDps, durationMs }, signal)
      } else if (hasAbs) {
        const speedDegPerSec = resolveRotationSpeedInput(args.speed_deg_per_sec, args.speed_preset, 'speed_deg_per_sec', 'speed_preset')
        const target: AbsoluteGimbalTarget = {
          ...(speedDegPerSec !== undefined ? { speedDegPerSec } : {}),
        }
        if (args.target_yaw_relative_deg !== undefined) {
          const v = args.target_yaw_relative_deg
          if (typeof v !== 'number' || !Number.isFinite(v) || v < motionLimits.minTargetYawDeg || v > motionLimits.maxTargetYawDeg) {
            throw new Error(`Expected finite target_yaw_relative_deg in [${motionLimits.minTargetYawDeg}, ${motionLimits.maxTargetYawDeg}].`)
          }
          target.yawRelativeDeg = v
        }
        if (args.target_pitch_deg !== undefined) {
          const v = args.target_pitch_deg
          if (typeof v !== 'number' || !Number.isFinite(v) || v < motionLimits.minTargetPitchDeg || v > motionLimits.maxTargetPitchDeg) {
            throw new Error(`Expected finite target_pitch_deg in [${motionLimits.minTargetPitchDeg}, ${motionLimits.maxTargetPitchDeg}].`)
          }
          target.pitchDeg = v
        }
        if (args.target_roll_deg !== undefined) {
          const v = args.target_roll_deg
          if (typeof v !== 'number' || !Number.isFinite(v) || v < -motionLimits.maxTargetRollDeg || v > motionLimits.maxTargetRollDeg) {
            throw new Error(`Expected finite target_roll_deg in [-${motionLimits.maxTargetRollDeg}, ${motionLimits.maxTargetRollDeg}].`)
          }
          target.rollDeg = v
        }
        current = active(signal, agent?.id)
        if (!current.moveAbsolute) throw new Error('Absolute gimbal targeting unavailable on this session.')
        epoch = current.epoch
        out = await current.moveAbsolute(target, signal)
      } else {
        const yaw = args.yaw_delta_deg ?? 0
        const pitch = args.pitch_delta_deg ?? 0
        const roll = args.roll_delta_deg ?? 0
        if (typeof yaw !== 'number' || typeof pitch !== 'number' || typeof roll !== 'number' ||
            !Number.isFinite(yaw) || !Number.isFinite(pitch) || !Number.isFinite(roll)) {
          throw new Error('Expected finite yaw_delta_deg, pitch_delta_deg, and roll_delta_deg.')
        }
        if (Math.abs(yaw) > motionLimits.maxToolYawDeltaDeg ||
            Math.abs(pitch) > motionLimits.maxToolPitchDeltaDeg ||
            Math.abs(roll) > motionLimits.maxToolRollDeltaDeg) {
          throw new Error(`Relative gimbal delta exceeds envelope (max ±${motionLimits.maxToolYawDeltaDeg}° yaw, ±${motionLimits.maxToolPitchDeltaDeg}° pitch, ±${motionLimits.maxToolRollDeltaDeg}° roll).`)
        }
        const speedDegPerSec = resolveRotationSpeedInput(args.speed_deg_per_sec, args.speed_preset, 'speed_deg_per_sec', 'speed_preset')
        current = active(signal, agent?.id)
        epoch = current.epoch
        if (roll !== 0) {
          out = await current.move(yaw, pitch, signal, speedDegPerSec, { rollDeltaDeg: roll })
        } else {
          out = speedDegPerSec !== undefined
            ? await current.move(yaw, pitch, signal, speedDegPerSec)
            : await current.move(yaw, pitch, signal)
        }
      }
      signal.throwIfAborted()
      const { settled, frame } = out
      const capture = frame.captureEarliestMs
      if (frame.epoch !== epoch || settled.epoch !== epoch || current.epoch !== epoch ||
          capture === null || !Number.isFinite(capture) || !Number.isFinite(settled.atMs) ||
          !Number.isFinite(frame.receivedAtMs) || capture <= settled.atMs || capture > frame.receivedAtMs) {
        throw new Error('No confirmed post-settle frame from this stream.')
      }
      return frame
    },
  })
  ctx.tools.register({
    name: 'pocket_recenter',
    description: 'Reset Pocket 3 gimbal orientation via 04/4C: "center" (full reset), "selfie" (180° toggle between forward yawRelative≈0° and selfie ≈-180°), "pitch_and_yaw", or single-axis ("pitch_only", "yaw_only", "roll_only"). Returns updated status ONLY (no image — call pocket_look if you need a frame). Subject to 1 s throttle.',
    parameters: parameters({
      mode: { type: 'string', enum: Object.keys(recenterModeCodeMap), description: 'center, selfie, pitch_and_yaw, pitch_only, yaw_only, or roll_only.' },
    }, ['mode']), output,
    async execute({ mode }, { signal, agent }) {
      if (typeof mode !== 'string' || !Object.hasOwn(recenterModeCodeMap, mode)) {
        throw new Error('Expected recenter mode: center, selfie, pitch_and_yaw, pitch_only, roll_only, or yaw_only.')
      }
      return active(signal, agent?.id).recenter(mode as RecenterMode, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_gimbal_settings',
    description: 'Configure Pocket 3 gimbal work mode, handheld handle follow speed, remote rotation speed (5–120 deg/s), steer curve, or A/B/C presets. Presets store handle-relative absolute {yawRelativeDeg, pitchDeg, rollDeg} in session memory only (cleared on disconnect); verify exact saved poses in status.presetPoses. preset.goto settles within ±1.5° without returning an image. Note: tilt_locked sends follow+tiltLock=on so hardware status.gimbalMode still reports "follow".',
    parameters: parameters({
      mode: {
        type: 'string', enum: ['follow', 'tilt_locked', 'fpv', 'lock'],
        description: 'Gimbal work mode when moving the handle: follow (pan+tilt follow, roll level), tilt_locked (pan follows, tilt+roll locked; hardware telemetry still reports gimbalMode="follow"), fpv (all 3 axes follow), lock (lens stays fixed in world direction).',
      },
      speed: { type: 'string', enum: ['slow', 'default', 'fast'], description: 'Handheld handle follow responsiveness (hardware 04/50 setting; independent of remote rotation_speed_deg_per_sec).' },
      rotation_speed_deg_per_sec: {
        type: 'number',
        minimum: motionLimits.minDegreesPerSecond,
        maximum: motionLimits.maxDegreesPerSecond,
        description: `Set default gimbal command rotation speed in deg/s (hard bounds: ${motionLimits.minDegreesPerSecond}–${motionLimits.maxDegreesPerSecond} deg/s) for moves, manual nudges, long-press steering, and preset recalls.`,
      },
      rotation_speed_preset: {
        type: 'string',
        enum: ['slow', 'normal', 'fast', 'turbo'],
        description: 'Set default gimbal rotation speed preset: slow (30°/s), normal (60°/s), fast (90°/s), turbo (120°/s). Mutually exclusive with rotation_speed_deg_per_sec.',
      },
      steer_curve: {
        type: 'string',
        enum: ['linear', 'progressive'],
        description: 'Joystick / long-press steering response curve: progressive (gentle fine-control ramp) or linear (constant rate).',
      },
      preset: {
        type: 'object',
        description: 'Save current handle-relative absolute pose into session memory, move to a saved slot (±1.5°, no image attached), or clear a slot. Verify saved coordinates in status.presetPoses.',
        properties: {
          action: { type: 'string', enum: ['save', 'goto', 'clear'] },
          slot: { type: 'string', enum: ['A', 'B', 'C'] },
        },
        required: ['action', 'slot'],
        additionalProperties: false,
      },
    }),
    output,
    async execute(args, { signal, agent }) {
      const input: GimbalSettingsInput = {}
      if (args.mode !== undefined) {
        if (!['follow', 'tilt_locked', 'fpv', 'lock'].includes(String(args.mode))) throw new Error('Invalid gimbal mode.')
        input.mode = args.mode as GimbalWorkModeRequest
      }
      if (args.speed !== undefined) {
        if (!['slow', 'default', 'fast'].includes(String(args.speed))) throw new Error('Invalid gimbal speed.')
        input.speed = args.speed as GimbalSpeed
      }
      const rotSpeed = resolveRotationSpeedInput(
        args.rotation_speed_deg_per_sec, args.rotation_speed_preset,
        'rotation_speed_deg_per_sec', 'rotation_speed_preset',
      )
      if (rotSpeed !== undefined) input.rotationSpeedDegPerSec = rotSpeed
      if (args.steer_curve !== undefined) {
        if (args.steer_curve !== 'linear' && args.steer_curve !== 'progressive') {
          throw new Error('Expected steer_curve linear or progressive.')
        }
        input.steerCurve = args.steer_curve
      }
      if (args.preset !== undefined) {
        const p = args.preset as Record<string, unknown>
        if (!p || typeof p !== 'object' || !['save', 'goto', 'clear'].includes(String(p.action)) ||
            !['A', 'B', 'C'].includes(String(p.slot))) {
          throw new Error('Expected preset with action (save|goto|clear) and slot (A|B|C).')
        }
        input.preset = { action: p.action as 'save' | 'goto' | 'clear', slot: p.slot as PresetSlot }
      }
      if (!input.mode && !input.speed && input.rotationSpeedDegPerSec === undefined && !input.steerCurve && !input.preset) {
        throw new Error('Specify at least one of mode, speed, rotation_speed_deg_per_sec, rotation_speed_preset, steer_curve, or preset.')
      }
      const current = active(signal, agent?.id)
      if (!current.gimbalSettings) throw new Error('Gimbal settings unavailable on this session.')
      return current.gimbalSettings(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_camera_control',
    description: 'Adjust or read back Pocket 3 camera parameters. (1) Live-verified working in plain RTMP livestream (ActiveTrack OFF): zoom (1.0–4.0x, 20–80mm eq.), focus_mode (continuous/single), product_showcase, exposure_mode (auto/manual), shutter_speed, ev (-3..+3), iso, iso_max, ae_lock, anti_flicker, white_balance, sync_params=true, and action="record_start"/"record_stop". (2) Mutually exclusive while ActiveTrack 6.0 is locked (firmware rejects with 0xe3; call pocket_track_subject(action="stop") first to use in livestream): exposure_mode="manual" (and manual shutter/ISO), focus_mode="single", product_showcase=true. (3) Rejected in RTMP livestream mode itself (non-livestream photo/video modes only): action="photo" (0xd9), med_tele (0xe3), color (hlg/dlog_m, 0xe3), photo_countdown (0xdf), photo_ratio. Verification contract: sync_params=true hardware-queries ONLY shutterSpeed, iso, aeLock, isoMax, productShowcase, audioParamHex (confirmed keys in status.cameraParams.hardwareSyncedKeys); zoom/ev/whiteBalance/exposureMode/focusMode/antiFlicker have NO hardware readback (ACK 0x00 is cached in status.cameraParams — verify live visual change via pocket_look); action="record_start"/"record_stop" confirms ACK and updates status.camera.recording asynchronously (~1s, verify via pocket_status); action="photo" (non-livestream) confirms shutter ACK only with no SD filename/path callback.',
    parameters: parameters({
      zoom: { type: 'number', description: 'Hardware digital zoom 1.0–4.0x (20–80 mm eq.; works in livestream; no hardware readback — confirm framing via pocket_look).' },
      med_tele: { type: 'boolean', description: 'Enable/disable 2x Med-Tele crop mode (non-livestream modes only; firmware rejects with 0xe3 during RTMP livestream).' },
      focus_mode: { type: 'string', enum: ['single', 'continuous'], description: 'Focus mode: continuous (AF-C) or single (AF-S; works in plain livestream, rejected with 0xe3 while ActiveTrack 6.0 is locked).' },
      product_showcase: { type: 'boolean', description: 'Product Showcase mode (prioritizes close-up objects; works in plain livestream and readable via sync_params; mutually exclusive with ActiveTrack 6.0 -> 0xe3 while locked).' },
      exposure_mode: { type: 'string', enum: ['auto', 'manual'], description: 'auto (AE; use ev/iso_max/ae_lock) or manual (M; works in plain livestream, rejected with 0xe3 while ActiveTrack 6.0 is locked). Cached on ACK; no hardware readback.' },
      shutter_speed: { type: 'string', enum: Object.keys(shutterSpeedValueMap), description: 'Manual shutter speed (e.g. "1/60", "1/100", "1/1000", "1s"; works in manual exposure_mode when ActiveTrack is off; readable via sync_params).' },
      ev: { type: 'number', description: 'Exposure compensation in EV from -3.0 to +3.0 (1/3 EV steps; works in livestream; no hardware readback — confirm brightness via pocket_look).' },
      iso: { description: 'ISO sensitivity: "auto" or 50, 100, 200, 400, 800, 1600, 3200, 6400 (works in plain livestream; readable via sync_params).' },
      iso_max: { type: 'number', enum: [100, 200, 400, 800, 1600, 3200, 6400], description: 'Auto-exposure ISO ceiling (works in livestream; readable via sync_params).' },
      ae_lock: { type: 'boolean', description: 'Lock/unlock auto exposure (works in livestream; readable via sync_params).' },
      anti_flicker: { type: 'string', enum: ['auto', '50hz', '60hz'], description: 'Indoor lighting anti-flicker (works in livestream): 50hz for China/Europe, 60hz for North America.' },
      photo_countdown: { type: 'number', enum: [0, 3, 5, 7], description: 'Photo self-timer countdown in seconds (photo mode only; rejected with 0xdf during livestream).' },
      photo_ratio: { type: 'string', enum: ['16:9', '1:1'], description: 'Photo aspect ratio (non-livestream photo mode only).' },
      white_balance: { description: '"auto" or custom Kelvin integer 2000–10000 K (rounded to 100 K; works in livestream; no hardware readback — confirm color shift via pocket_look).' },
      color: { type: 'string', enum: ['normal', 'hlg', 'dlog_m'], description: 'Color profile: normal (works everywhere); hlg and dlog_m only work outside RTMP livestream.' },
      capture_mode: { type: 'string', enum: Object.keys(captureModeCodeMap), description: 'Switch camera shooting mode. Leaving livestream interrupts RTMP and requires allow_stream_interrupt=true.' },
      allow_stream_interrupt: { type: 'boolean', description: 'Explicit confirmation required to switch capture_mode away from livestream while RTMP is active.' },
      sync_params: { type: 'boolean', description: 'Issue read-only hardware queries for shutterSpeed, iso, aeLock, isoMax, productShowcase, and audioParamHex (confirmed keys listed in status.cameraParams.hardwareSyncedKeys; does NOT query zoom/ev/whiteBalance/exposureMode).' },
      action: { type: 'string', enum: ['photo', 'record_start', 'record_stop'], description: 'record_start/record_stop: microSD recording (works in livestream; confirm status.camera.recording ~1s later). photo: rejected with 0xd9 during RTMP livestream (non-livestream photo ACK only, no SD path callback).' },
    }),
    output,
    async execute(args, { signal, agent }) {
      const input: CameraControlInput = {}
      if (args.zoom !== undefined) {
        if (typeof args.zoom !== 'number' || !Number.isFinite(args.zoom) || args.zoom < 1 || args.zoom > 4) {
          throw new Error('Expected zoom in [1.0, 4.0].')
        }
        input.zoom = args.zoom
      }
      if (args.med_tele !== undefined) {
        if (typeof args.med_tele !== 'boolean') throw new Error('Expected boolean med_tele.')
        input.medTele = args.med_tele
      }
      if (args.focus_mode !== undefined) {
        if (!Object.hasOwn(focusModeCodeMap, String(args.focus_mode))) throw new Error('Expected focus_mode single or continuous.')
        input.focusMode = args.focus_mode as CameraFocusMode
      }
      if (args.product_showcase !== undefined) {
        if (typeof args.product_showcase !== 'boolean') throw new Error('Expected boolean product_showcase.')
        input.productShowcase = args.product_showcase
      }
      if (args.exposure_mode !== undefined) {
        if (args.exposure_mode !== 'auto' && args.exposure_mode !== 'manual') throw new Error('Expected exposure_mode auto or manual.')
        input.exposureMode = args.exposure_mode
      }
      if (args.shutter_speed !== undefined) {
        if (typeof args.shutter_speed !== 'string' || !Object.hasOwn(shutterSpeedValueMap, args.shutter_speed)) {
          throw new Error('Unsupported shutter_speed value.')
        }
        input.shutterSpeed = args.shutter_speed as CameraShutterSpeed
      }
      if (args.ev !== undefined) {
        if (typeof args.ev !== 'number' || !Number.isFinite(args.ev) || args.ev < -3 || args.ev > 3) {
          throw new Error('Expected ev in [-3.0, +3.0].')
        }
        input.ev = args.ev
      }
      if (args.iso !== undefined) {
        const allowedIso = ['auto', 50, 100, 200, 400, 800, 1600, 3200, 6400]
        if (!allowedIso.includes(args.iso as CameraIso)) throw new Error('Expected iso auto or 50..6400.')
        input.iso = args.iso as CameraIso
      }
      if (args.iso_max !== undefined) {
        if (typeof args.iso_max !== 'number' || !Object.hasOwn(isoMaxCodeMap, args.iso_max)) {
          throw new Error('Expected iso_max in 100..6400.')
        }
        input.isoMax = args.iso_max as CameraIsoMax
      }
      if (args.ae_lock !== undefined) {
        if (typeof args.ae_lock !== 'boolean') throw new Error('Expected boolean ae_lock.')
        input.aeLock = args.ae_lock
      }
      if (args.anti_flicker !== undefined) {
        if (!Object.hasOwn(antiFlickerCodeMap, String(args.anti_flicker))) {
          throw new Error('Expected anti_flicker auto, 50hz, or 60hz.')
        }
        input.antiFlicker = args.anti_flicker as CameraAntiFlicker
      }
      if (args.photo_countdown !== undefined) {
        if (typeof args.photo_countdown !== 'number' || !photoCountdownValues.includes(args.photo_countdown as CameraPhotoCountdown)) {
          throw new Error('Expected photo_countdown 0, 3, 5, or 7.')
        }
        input.photoCountdown = args.photo_countdown as CameraPhotoCountdown
      }
      if (args.photo_ratio !== undefined) {
        if (!Object.hasOwn(photoRatioCodeMap, String(args.photo_ratio))) {
          throw new Error('Expected photo_ratio 16:9 or 1:1.')
        }
        input.photoRatio = args.photo_ratio as CameraPhotoRatio
      }
      if (args.white_balance !== undefined) {
        if (args.white_balance === 'auto') {
          input.whiteBalance = 'auto'
        } else if (typeof args.white_balance === 'number' && Number.isFinite(args.white_balance) &&
                   args.white_balance >= 2000 && args.white_balance <= 10000) {
          input.whiteBalance = args.white_balance
        } else {
          throw new Error('Expected white_balance "auto" or 2000–10000 K.')
        }
      }
      if (args.color !== undefined) {
        if (!['normal', 'hlg', 'dlog_m'].includes(String(args.color))) throw new Error('Expected color normal, hlg, or dlog_m.')
        input.color = args.color as CameraColorProfile
      }
      if (args.capture_mode !== undefined) {
        if (typeof args.capture_mode !== 'string' || !Object.hasOwn(captureModeCodeMap, args.capture_mode)) {
          throw new Error('Unsupported capture_mode.')
        }
        input.captureMode = args.capture_mode as CameraCaptureMode
      }
      if (args.allow_stream_interrupt !== undefined) {
        if (typeof args.allow_stream_interrupt !== 'boolean') throw new Error('Expected boolean allow_stream_interrupt.')
        input.allowStreamInterrupt = args.allow_stream_interrupt
      }
      if (args.sync_params !== undefined) {
        if (typeof args.sync_params !== 'boolean') throw new Error('Expected boolean sync_params.')
        input.syncParams = args.sync_params
      }
      if (args.action !== undefined) {
        if (!['photo', 'record_start', 'record_stop'].includes(String(args.action))) throw new Error('Invalid camera action.')
        input.action = args.action as 'photo' | 'record_start' | 'record_stop'
      }
      const actionKeys = Object.keys(input).filter(k => k !== 'allowStreamInterrupt')
      if (actionKeys.length === 0) throw new Error('Specify at least one camera control parameter or sync_params=true.')
      const current = active(signal, agent?.id)
      if (!current.cameraControl) throw new Error('Camera controls unavailable on this session.')
      return current.cameraControl(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_track_subject',
    description: 'Control Pocket 3 native ActiveTrack 6.0 subject tracking. For continuous centering/following, estimate a coarse normalized TOP-LEFT box (x, y, width, height; for a person, cover head-to-torso or full body) directly from a pocket_look frame and call action="start" yourself. ActiveTrack automatically tightens onto the face/subject and continuously pushes live box telemetry into status.tracking as a tightened CENTER box (centerX, centerY, width, height — usually smaller than your input box; read via pocket_status or action="status"). States in applied: start -> tracking=locked (active=true) | tracking=sent (active=false; poll action="status" after ~0.5–1 s); stop -> tracking=stopped (ACKed & reset, idempotent); status -> tracking=locked | tracking=idle (unlocked/lost lock: active=false with zeroed box — re-look and call start) | tracking=unknown. Calling start again while locked replaces the target without error; no 1 s throttle. Hardware drives the gimbal directly (unaffected by rotationSpeedDegPerSec/steerCurve); while locked, Pocket 3 firmware rejects exposure_mode="manual", focus_mode="single", and product_showcase=true with 0xe3 (stop tracking first if you need those). pocket_privacy_pause does NOT cancel hardware tracking, while switching capture_mode or losing the stream may clear it. Does not return an image.',
    parameters: parameters({
      action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start: lock/re-lock onto coarse box; stop: cancel tracking (idempotent); status: poll lock state and read latest tightened box in status.tracking.' },
      x: { type: 'number', description: 'Required for start: coarse box left edge in [0, 1) (origin is image top-left).' },
      y: { type: 'number', description: 'Required for start: coarse box top edge in [0, 1) (origin is image top-left).' },
      width: { type: 'number', description: 'Required for start: coarse box width in [0.02, 1] (camera auto-tightens onto face/subject).' },
      height: { type: 'number', description: 'Required for start: coarse box height in [0.02, 1] (camera auto-tightens onto face/subject).' },
    }, ['action']),
    output,
    async execute(args, { signal, agent }) {
      const action = args.action
      if (action !== 'start' && action !== 'stop' && action !== 'status') {
        throw new Error('Expected action start, stop, or status.')
      }
      let input: TrackSubjectInput
      if (action === 'start') {
        const { x, y, width, height } = args
        if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
            ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 ||
            width < 0.02 || height < 0.02 || width > 1 || height > 1 ||
            x + width > 1.001 || y + height > 1.001) {
          throw new Error('Expected normalized tracking box: x,y in [0,1), width,height in [0.02,1], x+width<=1, y+height<=1.')
        }
        const centerX = Math.min(1, Math.max(0, x + width / 2))
        const centerY = Math.min(1, Math.max(0, y + height / 2))
        input = { action: 'start', centerX, centerY, width: Math.min(1, width), height: Math.min(1, height) }
      } else {
        input = { action }
      }
      const current = active(signal, agent?.id)
      if (!current.trackSubject) throw new Error('Native ActiveTrack control unavailable on this session.')
      return current.trackSubject(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_compare_frames',
    description: 'Low-token visual watch check for REPEATED monitoring of a static scene (do NOT call first when the user directly asks to look or find someone — call pocket_look directly). Compares current frame against stored session baseline using exposure-compensated 16×9 luma deltas (pure JSON, zero image tokens). First compare auto-initializes baseline (changed=false); privacy pause clears baseline; returned hotspot ROI can be passed directly to pocket_zoom.',
    parameters: parameters({
      action: { type: 'string', enum: ['snapshot', 'compare'], description: 'snapshot: capture current frame as reference baseline; compare: diff current frame against baseline (auto-initializes baseline if none exists).' },
      threshold: { type: 'number', minimum: 0.01, maximum: 1, description: 'Optional local motion sensitivity threshold in (0, 1] (default 0.08; lower = more sensitive).' },
      update_baseline: { type: 'boolean', description: 'Optional for action="compare": when true, advance baseline to current frame after comparing (rolling watch); default false keeps initial baseline.' },
    }, ['action']),
    output,
    async execute(args, { signal, agent }) {
      const action = args.action
      if (action !== 'snapshot' && action !== 'compare') throw new Error('Expected action snapshot or compare.')
      const input: FrameCompareInput = { action }
      if (args.threshold !== undefined) {
        if (typeof args.threshold !== 'number' || !Number.isFinite(args.threshold) || args.threshold <= 0 || args.threshold > 1) {
          throw new Error('Expected threshold in (0, 1].')
        }
        input.threshold = args.threshold
      }
      if (args.update_baseline !== undefined) {
        if (typeof args.update_baseline !== 'boolean') throw new Error('Expected boolean update_baseline.')
        input.updateBaseline = args.update_baseline
      }
      const current = active(signal, agent?.id)
      if (!current.compareFrames) throw new Error('Frame comparison unavailable on this session.')
      return current.compareFrames(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_privacy_pause',
    description: 'Host-side soft pause/resume of Pocket 3 video, audio, and local streams without disconnecting BLE/RTMP/STA (zero reconnect delay). While paused: clears pocket_compare_frames baseline and blocks pocket_look/pocket_zoom/pocket_compare_frames, while BLE/STA status & non-image controls stay connected and camera hardware screen/stream remain physically on.',
    parameters: parameters({
      paused: { type: 'boolean', description: 'true to enter privacy pause (drop frames & camera audio); false to resume a pause requested by this same session. Operator pauses must be resumed from the control panel.' },
    }, ['paused']),
    output,
    async execute(args, { signal, agent }) {
      if (typeof args.paused !== 'boolean') throw new Error('Expected boolean paused.')
      const current = active(signal, agent?.id)
      if (!current.setPrivacyPause) throw new Error('Privacy pause unavailable on this session.')
      return current.setPrivacyPause(args.paused, signal, agent?.id)
    },
  })
  ctx.tools.register({
    name: 'pocket_stop_gimbal',
    description: 'Immediately cancel active software gimbal steering/motion (and optionally stop ActiveTrack) without dropping the live RTMP/STA video stream. Reports local cancellation and brake command acknowledgement separately. An acknowledgement does not prove the motors are stationary.',
    parameters: parameters({
      stop_tracking: { type: 'boolean', description: 'Optional: when true, also send 02/A6 clear to cancel native ActiveTrack subject tracking.' },
    }),
    output,
    async execute(args, { signal, agent }) {
      if (args.stop_tracking !== undefined && typeof args.stop_tracking !== 'boolean') {
        throw new Error('Expected boolean stop_tracking.')
      }
      const current = active(signal, agent?.id)
      if (!current.stopGimbal) throw new Error('Explicit gimbal stop unavailable on this session.')
      return current.stopGimbal({ ...(args.stop_tracking !== undefined ? { stopTracking: args.stop_tracking } : {}) }, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_gimbal_path',
    description: 'Execute a synchronous blocking multi-waypoint gimbal patrol or continuous gesture across saved A/B/C presets or explicit handle-relative waypoints. Set dwell_ms=0 for seamless continuous motion (blends segments without pauses); speed_deg_per_sec/speed_preset overrides speed for this call only (check effectiveRateDegPerSec in the result; does not alter status.rotationSpeedDegPerSec). Tip: end expressive gestures on a level pose (roll_deg=0, facing the subject). Returns final status ONLY — does NOT capture or return images at intermediate waypoints (use sequential pocket_move_gimbal calls if you need frames along the path). Can be cancelled concurrently via pocket_stop_gimbal.',
    parameters: parameters({
      presets: {
        type: 'array',
        items: { type: 'string', enum: ['A', 'B', 'C'] },
        minItems: 2,
        maxItems: 6,
        description: 'Ordered list of saved preset slots to visit (e.g. ["A", "B", "C"]). Mutually exclusive with waypoints.',
      },
      waypoints: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        description: 'Explicit yaw/pitch waypoint sequence. Mutually exclusive with presets.',
        items: {
          type: 'object',
          properties: {
            yaw_relative_deg: { type: 'number', minimum: motionLimits.minTargetYawDeg, maximum: motionLimits.maxTargetYawDeg, description: 'Handle-relative absolute yaw [-235°, +58°] (0°=front, -180°=selfie).' },
            pitch_deg: { type: 'number', minimum: motionLimits.minTargetPitchDeg, maximum: motionLimits.maxTargetPitchDeg, description: 'Level-referenced absolute pitch [-70°, +120°] (0°=level, +up, -down).' },
            roll_deg: { type: 'number', minimum: -motionLimits.maxTargetRollDeg, maximum: motionLimits.maxTargetRollDeg, description: 'Optional absolute roll [-45°, +45°] (0°=level).' },
            dwell_ms: { type: 'number', minimum: 0, maximum: 10000, description: 'Per-waypoint pause ms (0=continuous blend; overrides top-level dwell_ms).' },
          },
          required: ['yaw_relative_deg', 'pitch_deg'],
          additionalProperties: false,
        },
      },
      speed_deg_per_sec: { type: 'number', minimum: motionLimits.minDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond },
      speed_preset: { type: 'string', enum: ['slow', 'normal', 'fast', 'turbo'] },
      dwell_ms: { type: 'number', minimum: 0, maximum: 10000, description: 'Default pause duration at each waypoint in ms (default 600).' },
      loops: { type: 'integer', minimum: 1, maximum: 5, description: 'Number of patrol passes (1–5, default 1).' },
    }),
    output,
    async execute(args, { signal, agent }) {
      if ((args.presets !== undefined) === (args.waypoints !== undefined)) {
        throw new Error('Specify either presets or waypoints, not both.')
      }
      const speedDegPerSec = resolveRotationSpeedInput(args.speed_deg_per_sec, args.speed_preset)
      let dwellMs: number | undefined
      if (args.dwell_ms !== undefined) {
        if (typeof args.dwell_ms !== 'number' || !Number.isFinite(args.dwell_ms) || args.dwell_ms < 0 || args.dwell_ms > 10000) {
          throw new Error('Expected dwell_ms in [0, 10000].')
        }
        dwellMs = Math.round(args.dwell_ms)
      }
      let loops: number | undefined
      if (args.loops !== undefined) {
        if (typeof args.loops !== 'number' || !Number.isInteger(args.loops) || args.loops < 1 || args.loops > 5) {
          throw new Error('Expected integer loops in [1, 5].')
        }
        loops = args.loops
      }
      const input: GimbalPathInput = {
        ...(speedDegPerSec !== undefined ? { speedDegPerSec } : {}),
        ...(dwellMs !== undefined ? { dwellMs } : {}),
        ...(loops !== undefined ? { loops } : {}),
      }
      if (args.presets !== undefined) {
        if (!Array.isArray(args.presets) || args.presets.length < 2 || args.presets.length > 6 ||
            args.presets.some(s => !['A', 'B', 'C'].includes(String(s)))) {
          throw new Error('Expected presets array of 2–6 slots (A|B|C).')
        }
        input.presets = args.presets as PresetSlot[]
      } else {
        if (!Array.isArray(args.waypoints) || args.waypoints.length < 1 || args.waypoints.length > 8) {
          throw new Error('Expected 1–8 waypoints.')
        }
        const parsed: GimbalWaypoint[] = []
        for (const wp of args.waypoints as Record<string, unknown>[]) {
          if (!wp || typeof wp !== 'object' ||
              typeof wp.yaw_relative_deg !== 'number' || !Number.isFinite(wp.yaw_relative_deg) ||
              wp.yaw_relative_deg < motionLimits.minTargetYawDeg || wp.yaw_relative_deg > motionLimits.maxTargetYawDeg ||
              typeof wp.pitch_deg !== 'number' || !Number.isFinite(wp.pitch_deg) ||
              wp.pitch_deg < motionLimits.minTargetPitchDeg || wp.pitch_deg > motionLimits.maxTargetPitchDeg) {
            throw new Error(`Invalid waypoint coordinates (yaw in [${motionLimits.minTargetYawDeg},${motionLimits.maxTargetYawDeg}], pitch in [${motionLimits.minTargetPitchDeg},${motionLimits.maxTargetPitchDeg}]).`)
          }
          let rollDeg: number | undefined
          if (wp.roll_deg !== undefined) {
            if (typeof wp.roll_deg !== 'number' || !Number.isFinite(wp.roll_deg) ||
                wp.roll_deg < -motionLimits.maxTargetRollDeg || wp.roll_deg > motionLimits.maxTargetRollDeg) {
              throw new Error(`Invalid waypoint roll_deg (expected [-${motionLimits.maxTargetRollDeg},${motionLimits.maxTargetRollDeg}]).`)
            }
            rollDeg = wp.roll_deg
          }
          let wpDwell: number | undefined
          if (wp.dwell_ms !== undefined) {
            if (typeof wp.dwell_ms !== 'number' || !Number.isFinite(wp.dwell_ms) || wp.dwell_ms < 0 || wp.dwell_ms > 10000) {
              throw new Error('Expected waypoint dwell_ms in [0, 10000].')
            }
            wpDwell = Math.round(wp.dwell_ms)
          }
          parsed.push({
            yawRelativeDeg: wp.yaw_relative_deg,
            pitchDeg: wp.pitch_deg,
            ...(rollDeg !== undefined ? { rollDeg } : {}),
            ...(wpDwell !== undefined ? { dwellMs: wpDwell } : {}),
          })
        }
        input.waypoints = parsed
      }
      const current = active(signal, agent?.id)
      if (!current.runGimbalPath) throw new Error('Gimbal waypoint path unavailable on this session.')
      return current.runGimbalPath(input, signal)
    },
  })
}

/** Static on purpose: never embed live-jittering pose angles into the system prompt
 *  (otherwise every 0.1° gimbal movement invalidates prompt cache and appends duplicate system blocks).
 *  Live pose is returned directly by pocket_status, pocket_look, pocket_zoom, and pocket_move_gimbal. */
const OPENPOCKET_STATIC_SYSTEM_PROMPT = [
  '[OpenPocket / DJI Osmo Pocket 3 具身形态与操作规范]',
  '设备形态：DJI Osmo Pocket 3 是手掌大小的一体式手持三轴云台相机——顶部是唯一一颗 1 英寸广角镜头（等效 20mm，1× 视角约水平 80° × 垂直 48°），下方是固定手柄与 2 英寸小屏，内置 3 麦与 microSD 卡槽。相机只能原地三轴转动，无法移动位置；「自拍位（yawRelative=-180°）」是这同一颗镜头水平转 180° 朝向手柄屏幕侧，实时画面永不做水平镜像。机身小屏不支持显示文字或表情，可用点头（pitch）、歪头（roll）、摇头（yaw）与慢速航迹做具身表达；语音转写偶把 Pocket 误写为近似英文、把 roll 轴误写为「肉轴」，按上下文理解。',
  '第一视角追目标法则（任意朝向均成立，因画面不镜像）：',
  '- 目标在画面左 → yaw_delta_deg < 0（左追）；在画面右 → yaw_delta_deg > 0（右追）；在画面上 → pitch_delta_deg > 0（上仰）；在画面下 → pitch_delta_deg < 0（下俯）。按 1× 约 80°H × 48°V 估算角度（偏离中心 1/4 屏宽 ≈ 20° yaw、1/4 屏高 ≈ 12° pitch），减少反复试探。',
  '物理行程与参考系（非 360° 无限旋转）：',
  '- 绝对目标与限位一律以相对手柄角 yawRelativeDeg 为准（非 attitude.yawDeg 世界角）：yawRelativeDeg [-235°, +58°]（0°=正前，-180°=自拍位，+58°=左限位，-235°=右限位；+yaw_delta_deg 向右转且 yawRelativeDeg 减小）；pitch [-70°, +120°]（-70°=最低下俯，0°=水平，+120°=最高上仰）；roll [-45°, +45°]。',
  '12 工具分工与铁律（各工具详细验证契约见对应 tool description）：',
  '- 若 pocket_status.canConfirmPostMotionFrame 为 false，先提示标定接收延迟再执行移动取景。制动未获确认时应重试 pocket_stop_gimbal，收到制动应答也需等待姿态稳定。',
  '- 看画面/找人直接调 pocket_look（pocket_compare_frames 仅用于周期盯守静止场景省 Token）；读远处小字用 pocket_zoom（软件裁剪）或先 pocket_camera_control(zoom)。',
  '- 持续居中或跟人时，直接从 pocket_look 画面目测人物归一化左上角框 (x, y, width, height) 调 pocket_track_subject(action="start") 启动机身 ActiveTrack 6.0，不要反复小步手动追或让用户报坐标。',
  '- 云台运动用 pocket_move_gimbal（单轴传单参、多轴同时传会斜线联动，返回实拍图与落稳姿态；回已知方位如自拍位优先用 target_yaw_relative_deg 而非心算增量）、pocket_recenter（6 模式，仅返 status）、pocket_gimbal_path（同步巡航/连续表演，dwell_ms=0 可无停顿连贯摆动，结尾建议 roll_deg=0 回到正位，不返途经图）、pocket_gimbal_settings（4 模式与会话内存 A/B/C 机位，坐标见 status.presetPoses）、pocket_stop_gimbal（不断流刹停）；相机参数与拍录用 pocket_camera_control；软停画面用 pocket_privacy_pause；查状态用 pocket_status。',
  '- 实时预览保留在内存中，取图与主动观察可由宿主保存附件，严禁用 bash 找图片；设备未连接时不会后台自动重连，严禁用 bash sleep 轮询等待，直接提示用户在 Pocket 3 面板重连；模型不支持图像输入时提示切换视觉模型；触限时按报错退出方向移动或调 pocket_recenter。',
].join('\n')

export function buildOpenPocketSystemPrompt(_status?: Status): string {
  return OPENPOCKET_STATIC_SYSTEM_PROMPT
}

function registerSystemPrompt(ctx: Context): void {
  const bind = (scope: Context, prompt: SystemPromptService) => {
    const spec = {
      name: 'dsh-openpocket',
      order: 490,
      interpolate: false,
      text: () => OPENPOCKET_STATIC_SYSTEM_PROMPT,
    }
    if (scope.effect) scope.effect(() => prompt.section(spec), 'dsh-openpocket.systemPrompt')
    else prompt.section(spec)
  }
  if (ctx.inject) {
    ctx.inject(['systemPrompt'], scope => {
      const prompt = scope.get ? scope.get('systemPrompt') as SystemPromptService | undefined : scope.systemPrompt
      if (prompt) bind(scope, prompt)
    })
  } else {
    const prompt = ctx.get ? ctx.get('systemPrompt') as SystemPromptService | undefined : ctx.systemPrompt
    if (prompt) bind(ctx, prompt)
  }
}

/** Register tools and the desktop operator command. Device operations begin in the GUI. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  // Cordis 4 throws on direct access to optional services absent from `inject`.
  function optional<K extends keyof HostContext | 'openpocket'>(key: K): Context[K] {
    return ctx.get ? ctx.get(key) as Context[K] : ctx[key]
  }
  if (optional('openpocket')) {
    const resolve = (id?: string) => optional('openpocket')?.session(id)
    registerTools(ctx, resolve)
    registerSystemPrompt(ctx)
    return
  }
  const host = createPocketHost({
    get agents() { return optional('agents') },
    get typert() { return optional('typert') },
    get attachments() { return optional('attachments') },
    get openpocketPlatform() { return optional('openpocketPlatform') },
    ...(ctx.effect && ctx.on ? {onAgentDisposed: (fn:(event:{agent:{id:string}})=>void) =>
      ctx.on!('agent/disposed', fn)} : {}),
    emit: (event, payload) => ctx.emit?.(event, payload),
  }, config)
  registerTools(ctx, id => host.session(id))
  registerSystemPrompt(ctx)
  const rawLogger = optional('logger' as keyof HostContext) as Context['logger'] | undefined
  const logger = typeof rawLogger === 'function' ? rawLogger(name) : rawLogger
  const offLog = logger ? host.diagnostics.onRecord(entry => {
    if (!entry) return
    const line = formatEntryLine(entry)
    if (entry.level === 'error') logger.error?.(line)
    else if (entry.level === 'warn') logger.warn?.(line)
    else logger.info?.(line)
  }) : undefined
  const consoleBinding = bindPocketCommands(ctx, host, platformConfig(config))
  ctx.provide?.('openpocket', host)
  const dispose = async () => {
    offLog?.()
    try { await consoleBinding.dispose() }
    finally { await host.dispose() }
  }
  if (ctx.effect) ctx.effect(() => dispose, 'openpocket.close()')
  else ctx.on?.('dispose', dispose)
}

export { createPocketHost, validatePluginConfig } from './host.js'
export type { PlatformConfig, WindowsPaths } from './platform-config.js'
export type { PanelCapabilities } from './capabilities.js'
export { createPocketConsole } from './console.js'
export { version, buildId } from './release.js'
export { createCordisConversation } from './cordis-session.js'
export { createOpenAICompatibleSpeech, createOpenAICompatibleCaption } from './providers/openai-compat.js'
export { createLivestream, validateStreamConfig } from './livestream.js'
export { openDatalink } from './datalink.js'
export { createPocketPanel, listenPocketPanel } from './ui-server.js'
export type { PluginConfig, HostPlatform, StartOptions } from './host.js'
export type { ProviderTransport, OpenAICompatibleSpeechConfig } from './providers/openai-compat.js'
export type { StreamConfig } from './livestream.js'

export { ObservationGate, compareLumaGrids } from './observation.js'
export type { FrameDiffHotspot, FrameDiffMetrics } from './observation.js'
export { EchoGuard, VoicePipeline, configuredSpeech, cordisSpeechHooks } from './speech.js'
export { mockBridge } from './mock.js'

export { mountPocket } from './runtime.js'

export { selectVisionFrames, prepareVisionInput } from './vision.js'
export type { VisionEndpoint, CaptionFrames, VisionInput } from './vision.js'
export type { SpeechConfig, SpeechHooks, SpeechProvider } from './speech.js'
export type { HardwareBridge } from './bridge.js'
export type { Services } from './runtime.js'
export {createDesktopBridge, connectEmbeddedBridge, launchDesktopBridge, launchWindowsBridge, createWindowsHostBridge, listWindowsPocketCameras} from './desktop-bridge.js'
export type {NativePort, NativeMethod, NativeEvent, BridgeSelection, WindowsHostBindings} from './desktop-bridge.js'
export {connectBridgeWire, connectRemoteBridge} from './remote-bridge.js'
export type {Edge, Wire} from './remote-bridge.js'
export {mountRemoteBridge, mountRemoteBridge as RemoteBridgeServer, connectRemoteBridge as RemoteBridgeClient, edgeFromNativePort} from './remote-bridge.js'
