import {
  antiFlickerCodeMap, captureModeCodeMap, defaultSteerCurve, focusModeCodeMap, gimbalRotationPresets,
  isoMaxCodeMap, motionLimits, photoCountdownValues, resolveRotationSpeedInput, shutterSpeedValueMap,
} from './commands.js'
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraExposureMode, CameraFocusMode,
  CameraIso, CameraIsoMax, CameraPhotoCountdown, CameraShutterSpeed, GimbalMode, GimbalRotationPreset,
  GimbalSpeed, GimbalSteerCurve, GimbalWorkModeRequest,
} from './commands.js'
import type { FrameDiffHotspot } from './observation.js'
import { createPocketHost } from './host.js'
import type { HostContext, PluginConfig } from './host.js'
import { formatEntryLine } from './diagnostic-log.js'
import type { CropRegion, Source, Stamp } from './bridge.js'
import { bindMacCommands } from './mac-bootstrap.js'
import type { MacContext } from './mac-bootstrap.js'

export const name = 'dsh-openpocket'
export const inject = ['tools']

export type PresetSlot = 'A' | 'B' | 'C'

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
  focusMode?: CameraFocusMode | null
  productShowcase?: boolean | null
  shutterSpeed?: CameraShutterSpeed | null
  iso?: CameraIso | null
  isoMax?: CameraIsoMax | null
  aeLock?: boolean | null
  antiFlicker?: CameraAntiFlicker | null
  photoCountdown?: CameraPhotoCountdown | null
  audioParamHex?: string | null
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
  dwellMs?: number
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
  status: Status
}

export interface Status {
  ble: 'disconnected' | 'connected'
  rtmp: 'stopped' | 'streaming'
  control: 'none' | 'ble' | 'sta'
  activeInputs: readonly Source[]
  dsh: 'registered'
  modelLink: 'unknown' | 'online' | 'offline'
  model: 'unknown' | 'image' | 'text' | 'vl-fallback'
  attitude: { yawDeg: number; pitchDeg: number; rollDeg: number; blocked: boolean; limit: boolean } | null
  batteryPercent: number | null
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
  tracking?: TrackingState | null
  rotationSpeedDegPerSec?: number
  steerCurve?: GimbalSteerCurve
  privacyPaused?: boolean
  rotationSpeedBounds?: {
    readonly minDegPerSec: number
    readonly maxDegPerSec: number
    readonly presets: Readonly<Record<GimbalRotationPreset, number>>
  }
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
  move(yawDeltaDeg: number, pitchDeltaDeg: number, signal: AbortSignal, speedDegPerSec?: number):
    Promise<{ settled: Stamp; frame: Observation }>
  recenter(mode: 'center' | 'selfie', signal: AbortSignal): Promise<Status>
  gimbalSettings?(input: GimbalSettingsInput, signal: AbortSignal): Promise<ControlCommandResult>
  cameraControl?(input: CameraControlInput, signal: AbortSignal): Promise<ControlCommandResult>
  trackSubject?(input: TrackSubjectInput, signal: AbortSignal): Promise<ControlCommandResult>
  compareFrames?(input: FrameCompareInput, signal: AbortSignal): Promise<FrameCompareResult>
  setPrivacyPause?(paused: boolean, signal: AbortSignal): Promise<PrivacyPauseResult>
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
interface Context extends HostContext, MacContext {
  provide?(name:string, value:unknown): unknown
  effect?(setup:()=>()=>Promise<void>, label:string): unknown
  logger?: PluginLogger | ((name: string) => PluginLogger)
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
    dsh: 'registered', modelLink: 'unknown', model: 'unknown', attitude: null,
    batteryPercent: null, temperatureC: null, overheat: null,
    rotationSpeedDegPerSec: motionLimits.defaultRotationSpeedDegPerSec,
    steerCurve: defaultSteerCurve,
    privacyPaused: false,
    rotationSpeedBounds,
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
    name: 'pocket_status', description: 'Read Pocket 3 link state (ble/rtmp/sta), active audio inputs, gimbal attitude & mode, battery, temperature, microSD free space, saved A/B/C presets, ActiveTrack state, privacy pause state, rotation speed, and steer curve. Call this first to inspect device readiness.',
    parameters: noArgs, output,
    async execute(_args, exec) { return resolve(exec?.agent?.id)?.status() ?? idleStatus() },
  })
  ctx.tools.register({
    name: 'pocket_look', description: 'Return the latest clear Pocket 3 JPEG frame ("stable") or a timestamped storyboard of recent changes ("recent"). For periodic watch/monitoring, call pocket_compare_frames first to avoid spending image tokens on unchanged scenes; follow up with pocket_zoom to read small text or details.',
    parameters: parameters({ view: { type: 'string', enum: ['stable', 'recent'], description: '"stable": newest clear frame; "recent": sequence of recent frames with PTS timestamps.' } }), output,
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
    name: 'pocket_zoom', description: 'Crop and zoom into a normalized [0..1] region of the latest Pocket 3 frame to inspect fine details, distant signs, labels, or text.',
    parameters: parameters({
      x: { type: 'number', description: 'Left edge in [0, 1).' },
      y: { type: 'number', description: 'Top edge in [0, 1).' },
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
    description: 'Turn the gimbal by relative yaw and pitch degrees at an optional bounded speed (5–90 deg/s or slow/normal/fast/turbo preset), wait for physical settling via 04/05 telemetry, then return the newly captured post-settle JPEG image. Signs are normalized automatically across all 4 gimbal modes (follow, tilt_locked, fpv, lock).',
    parameters: parameters({
      yaw_delta_deg: { type: 'number', description: 'Horizontal pan in degrees from camera perspective: positive turns RIGHT, negative turns LEFT (clamped to ±15° per step; call repeatedly for larger turns).' },
      pitch_delta_deg: { type: 'number', description: 'Vertical tilt in degrees from camera perspective: positive tilts UP, negative tilts DOWN (clamped to ±10° per step).' },
      speed_deg_per_sec: {
        type: 'number',
        minimum: motionLimits.minDegreesPerSecond,
        maximum: motionLimits.maxDegreesPerSecond,
        description: `Optional angular rotation speed in deg/s (hard bounds: ${motionLimits.minDegreesPerSecond}–${motionLimits.maxDegreesPerSecond} deg/s). Defaults to the session's current rotationSpeedDegPerSec.`,
      },
      speed_preset: {
        type: 'string',
        enum: ['slow', 'normal', 'fast', 'turbo'],
        description: 'Optional rotation speed preset: slow (10°/s), normal (30°/s), fast (60°/s), turbo (90°/s). Mutually exclusive with speed_deg_per_sec.',
      },
    }, ['yaw_delta_deg', 'pitch_delta_deg']), output,
    async execute({ yaw_delta_deg: yaw, pitch_delta_deg: pitch, speed_deg_per_sec: speedDps, speed_preset: speedPreset }, { signal, agent }) {
      if (typeof yaw !== 'number' || typeof pitch !== 'number' || !Number.isFinite(yaw) || !Number.isFinite(pitch)) {
        throw new Error('Expected finite yaw_delta_deg and pitch_delta_deg.')
      }
      const speedDegPerSec = resolveRotationSpeedInput(speedDps, speedPreset, 'speed_deg_per_sec', 'speed_preset')
      const current = active(signal, agent?.id)
      const epoch = current.epoch
      const { settled, frame } = speedDegPerSec !== undefined
        ? await current.move(yaw, pitch, signal, speedDegPerSec)
        : await current.move(yaw, pitch, signal)
      signal.throwIfAborted()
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
    name: 'pocket_recenter', description: 'Return the gimbal to front center ("center") or toggle a 180° flip between forward and selfie views ("selfie").',
    parameters: parameters({ mode: { type: 'string', enum: ['center', 'selfie'] } }, ['mode']), output,
    async execute({ mode }, { signal, agent }) {
      if (mode !== 'center' && mode !== 'selfie') throw new Error('Expected center or selfie.')
      return active(signal, agent?.id).recenter(mode, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_gimbal_settings',
    description: 'Configure Pocket 3 gimbal work mode, handheld handle follow speed, remote command rotation speed (5–90 deg/s), joystick steering curve, or save/recall/clear A/B/C angle presets.',
    parameters: parameters({
      mode: {
        type: 'string', enum: ['follow', 'tilt_locked', 'fpv', 'lock'],
        description: 'Gimbal work mode when moving the handle: follow (pan+tilt follow, roll level), tilt_locked (pan follows, tilt+roll locked), fpv (all 3 axes follow), lock (lens stays fixed in world direction regardless of handle rotation).',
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
        description: 'Set default gimbal rotation speed preset: slow (10°/s), normal (30°/s), fast (60°/s), turbo (90°/s). Mutually exclusive with rotation_speed_deg_per_sec.',
      },
      steer_curve: {
        type: 'string',
        enum: ['linear', 'progressive'],
        description: 'Joystick / long-press steering response curve: progressive (gentle fine-control ramp) or linear (constant rate).',
      },
      preset: {
        type: 'object',
        description: 'Save current angle, smoothly move back to a saved slot, or clear a slot.',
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
    description: 'Adjust or read back Pocket 3 camera parameters over DUML. Live-verified in RTMP livestream mode: zoom (1.0–4.0x, 20–80mm eq.), focus_mode (AF-C/AF-S), product_showcase, exposure_mode (auto/manual), shutter_speed, ev (-3..+3), iso, iso_max, ae_lock, anti_flicker (auto/50hz/60hz), white_balance, sync_params=true, and action (photo/record). Note: med_tele, color (hlg/dlog_m), and photo_countdown are rejected by Pocket 3 firmware while in livestream mode and only apply in non-livestream modes.',
    parameters: parameters({
      zoom: { type: 'number', description: 'Hardware digital zoom factor from 1.0 to 4.0 (20–80 mm equivalent focal length on Pocket 3; works in livestream).' },
      med_tele: { type: 'boolean', description: 'Enable/disable 2x Med-Tele crop mode (non-livestream modes only; firmware rejects with 0xe3 during RTMP livestream).' },
      focus_mode: { type: 'string', enum: ['single', 'continuous'], description: 'Focus mode: continuous (AF-C, tracks moving subjects) or single (AF-S, locks focus until re-triggered).' },
      product_showcase: { type: 'boolean', description: 'Product Showcase mode (02/8E PID 003B): prioritizes close-up objects held in front of the lens.' },
      exposure_mode: { type: 'string', enum: ['auto', 'manual'], description: 'auto (AE, camera controls brightness; use ev/iso_max) or manual (M, use explicit shutter_speed and iso).' },
      shutter_speed: { type: 'string', enum: Object.keys(shutterSpeedValueMap), description: 'Manual shutter speed (e.g. "1/60", "1/100", "1/1000", "1s"; takes effect in manual exposure_mode).' },
      ev: { type: 'number', description: 'Exposure compensation in EV from -3.0 to +3.0 (1/3 EV steps; brightens/darkens auto exposure).' },
      iso: { description: 'ISO sensitivity: "auto" or 50, 100, 200, 400, 800, 1600, 3200, 6400.' },
      iso_max: { type: 'number', enum: [100, 200, 400, 800, 1600, 3200, 6400], description: 'Auto-exposure ISO ceiling (02/8E PID 000F); lowering reduces low-light noise.' },
      ae_lock: { type: 'boolean', description: 'Lock/unlock auto exposure (02/68) to prevent brightness pumping.' },
      anti_flicker: { type: 'string', enum: ['auto', '50hz', '60hz'], description: 'Indoor lighting anti-flicker (02/46): 50hz for China/Europe, 60hz for North America.' },
      photo_countdown: { type: 'number', enum: [0, 3, 5, 7], description: 'Photo self-timer countdown in seconds (02/4A; photo mode only, rejected with 0xdf during livestream).' },
      white_balance: { description: '"auto" or custom Kelvin integer from 2000 (cool) to 10000 (warm).' },
      color: { type: 'string', enum: ['normal', 'hlg', 'dlog_m'], description: 'Color profile: normal (works everywhere); hlg and dlog_m only work outside RTMP livestream.' },
      capture_mode: { type: 'string', enum: Object.keys(captureModeCodeMap), description: 'Switch camera shooting mode (02/E1). Leaving livestream interrupts RTMP and requires allow_stream_interrupt=true.' },
      allow_stream_interrupt: { type: 'boolean', description: 'Explicit confirmation required to switch capture_mode away from livestream while RTMP is active.' },
      sync_params: { type: 'boolean', description: 'When true, issue read-only DUML queries (02/2B, 02/69, 02/8E GET, 02/A0) to read back live hardware parameters into status().cameraParams.' },
      action: { type: 'string', enum: ['photo', 'record_start', 'record_stop'], description: 'Trigger microSD photo capture or video recording.' },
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
    description: 'Control Pocket 3 native ActiveTrack 6.0 subject tracking over DUML (02/A6 box select/clear, 02/A5 status poll, 02/89 live box feedback). Pass normalized top-left ROI (x, y, width, height) to lock onto any object in frame.',
    parameters: parameters({
      action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start: lock onto subject box; stop: cancel tracking; status: poll camera ActiveTrack lock state.' },
      x: { type: 'number', description: 'Required for action="start": box left edge in [0, 1).' },
      y: { type: 'number', description: 'Required for action="start": box top edge in [0, 1).' },
      width: { type: 'number', description: 'Required for action="start": box width in [0.02, 1].' },
      height: { type: 'number', description: 'Required for action="start": box height in [0.02, 1].' },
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
    description: 'Low-token visual watch check: compares the current Pocket 3 frame against a stored session baseline using exposure-compensated 16×9 luma-grid deltas and returns pure JSON motion metrics + hotspot ROI without emitting JPEG image tokens. Call pocket_look or pocket_zoom only when changed=true.',
    parameters: parameters({
      action: { type: 'string', enum: ['snapshot', 'compare'], description: 'snapshot: capture current frame as reference baseline; compare: diff current frame against baseline (auto-initializes baseline if none exists).' },
      threshold: { type: 'number', minimum: 0.01, maximum: 1, description: 'Optional local motion sensitivity threshold in (0, 1] (default 0.08; lower = more sensitive).' },
      update_baseline: { type: 'boolean', description: 'Optional for action="compare": when true, advance the stored baseline to the current frame after comparing.' },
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
    description: 'Soft-pause or resume Pocket 3 video/audio capture for privacy without disconnecting BLE/RTMP/STA. While paused, preview, local streams, and pocket_look/pocket_zoom are blocked; resuming restores frames immediately with zero reconnect delay.',
    parameters: parameters({
      paused: { type: 'boolean', description: 'true to enter privacy pause (drop frames & camera audio); false to resume live A/V capture.' },
    }, ['paused']),
    output,
    async execute(args, { signal, agent }) {
      if (typeof args.paused !== 'boolean') throw new Error('Expected boolean paused.')
      const current = active(signal, agent?.id)
      if (!current.setPrivacyPause) throw new Error('Privacy pause unavailable on this session.')
      return current.setPrivacyPause(args.paused, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_stop_gimbal',
    description: 'Immediately brake active gimbal steering or in-flight gimbal motion (and optionally stop ActiveTrack) without dropping the live RTMP/STA video stream.',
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
    description: 'Execute a smooth multi-waypoint gimbal patrol across saved A/B/C presets or explicit yaw/pitch waypoints using bounded safety-monitored 04/14 steps. Can be cancelled anytime via pocket_stop_gimbal.',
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
            yaw_relative_deg: { type: 'number', minimum: -180, maximum: 180 },
            pitch_deg: { type: 'number', minimum: -60, maximum: 60 },
            dwell_ms: { type: 'number', minimum: 0, maximum: 10000 },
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
              wp.yaw_relative_deg < -180 || wp.yaw_relative_deg > 180 ||
              typeof wp.pitch_deg !== 'number' || !Number.isFinite(wp.pitch_deg) ||
              wp.pitch_deg < -60 || wp.pitch_deg > 60) {
            throw new Error('Invalid waypoint coordinates (yaw in [-180,180], pitch in [-60,60]).')
          }
          let wpDwell: number | undefined
          if (wp.dwell_ms !== undefined) {
            if (typeof wp.dwell_ms !== 'number' || !Number.isFinite(wp.dwell_ms) || wp.dwell_ms < 0 || wp.dwell_ms > 10000) {
              throw new Error('Expected waypoint dwell_ms in [0, 10000].')
            }
            wpDwell = Math.round(wp.dwell_ms)
          }
          parsed.push({ yawRelativeDeg: wp.yaw_relative_deg, pitchDeg: wp.pitch_deg, ...(wpDwell !== undefined ? { dwellMs: wpDwell } : {}) })
        }
        input.waypoints = parsed
      }
      const current = active(signal, agent?.id)
      if (!current.runGimbalPath) throw new Error('Gimbal waypoint path unavailable on this session.')
      return current.runGimbalPath(input, signal)
    },
  })
}

/** Register tools and the Mac operator command. Device operations begin in the GUI. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  // Cordis 4 throws on direct access to optional services absent from `inject`.
  function optional<K extends keyof HostContext | 'openpocket'>(key: K): Context[K] {
    return ctx.get ? ctx.get(key) as Context[K] : ctx[key]
  }
  if (optional('openpocket')) {
    registerTools(ctx, id => optional('openpocket')?.session(id))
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
  const rawLogger = optional('logger' as keyof HostContext) as Context['logger'] | undefined
  const logger = typeof rawLogger === 'function' ? rawLogger(name) : rawLogger
  const offLog = logger ? host.diagnostics.onRecord(entry => {
    if (!entry) return
    const line = formatEntryLine(entry)
    if (entry.level === 'error') logger.error?.(line)
    else if (entry.level === 'warn') logger.warn?.(line)
    else logger.info?.(line)
  }) : undefined
  const mac = bindMacCommands(ctx, host, config.helperPath)
  ctx.provide?.('openpocket', host)
  const dispose = async () => {
    offLog?.()
    try { await mac.dispose() }
    finally { await host.dispose() }
  }
  if (ctx.effect) ctx.effect(() => dispose, 'openpocket.close()')
  else ctx.on?.('dispose', dispose)
}

export { createPocketHost, validatePluginConfig } from './host.js'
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
