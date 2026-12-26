// The fifteen pocket_* agent tools, their output renderer and the static system prompt.
// Shared by the DSH plugin entry (index.ts) and the stand-alone MCP server (mcp.ts);
// it depends only on the domain types and pure command tables, never on the host.
import {
  antiFlickerCodeMap, captureModeCodeMap, defaultSteerCurve, focusModeCodeMap, gimbalControlLimits,
  isoMaxCodeMap, motionLimits, photoCountdownValues, photoRatioCodeMap, recenterModeCodeMap,
  resolveRotationSpeedInput, rotationSpeedBounds, shutterSpeedValueMap, validateVelocityCommand,
} from './commands.js'
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraFocusMode, CameraIso, CameraIsoMax,
  CameraPhotoCountdown, CameraPhotoRatio, CameraShutterSpeed, GimbalSpeed, GimbalWorkModeRequest, RecenterMode,
} from './commands.js'
import { hasLiveVideo, validWebcamRequest } from './webcam.js'
import { mediaInput } from './sd-media.js'
import type { MediaResult } from './sd-media.js'
import { parsePreset, parsePresetPath, presetSlots } from './presets.js'
import { GimbalFault } from './gimbal.js'
import type { MotionReceipt } from './gimbal.js'
import type { Stamp } from './bridge.js'
import type {
  AbsoluteGimbalTarget, CameraControlInput, ControlCommandResult, DiagnosticsResult, FrameCompareInput,
  FrameCompareResult, GimbalPathInput, GimbalPathResult, GimbalSettingsInput, GimbalWaypoint, Observation,
  PocketSession, PrivacyPauseResult, ReconnectResult, Status, StopGimbalResult, TrackSubjectInput,
} from './types.js'

type Result =
  | Status | Observation | MediaResult | MotionReceipt | ControlCommandResult | FrameCompareResult | PrivacyPauseResult
  | StopGimbalResult | GimbalPathResult | ReconnectResult | DiagnosticsResult
type Args = Record<string, unknown>

export interface ToolHostHooks {
  connectionStatus?(): {
    stage: string
    panelOpen: boolean
    reconnectAvailable?: boolean
    lastError: { stage: string; code: string; message: string } | null
  }
  diagnostics?(options: { limit: number; level?: 'info' | 'warn' | 'error'; category?: string }): DiagnosticsResult
  reconnect?(agentId: string | undefined, signal: AbortSignal): Promise<Omit<ReconnectResult, 'status'>>
}
export interface Tool {
  name: string
  description: string
  parameters: object
  output: {
    schema: object
    render(args: unknown, result: Result): object[]
  }
  execute(args: Args, exec: { signal: AbortSignal; agent?: {id: string} }): Promise<Result>
}
/** Minimal tool registry: the DSH `tools` service or the MCP server's in-memory map. */
export interface ToolRegistry {
  tools: { register(tool: Tool): unknown }
}
export interface SystemPromptService {
  section(spec: { name: string; order: number; interpolate?: boolean; text: (input: { agent?: { id: string } }) => string }): (() => void) | void
}
/** The Cordis context subset needed to bind the system prompt section. */
export interface PromptContext {
  get?(service: string): unknown
  inject?(deps: readonly string[], callback: (scope: PromptContext) => unknown): unknown
  effect?(setup:()=>((() => void) | (() => Promise<void>) | void), label:string): unknown
  systemPrompt?: SystemPromptService
}

/** Reported by pocket_status when no device session is active for the conversation. */
function idleStatus(): Status {
  return {
    ble: 'disconnected', rtmp: 'stopped', control: 'none', activeInputs: [],
    dsh: 'registered', modelLink: 'unknown', model: 'unknown', attitude: null, limitAxes: [],
    batteryPercent: null, batteryCharging: null, temperatureC: null, overheat: null,
    rotationSpeedDegPerSec: motionLimits.defaultRotationSpeedDegPerSec,
    steerCurve: defaultSteerCurve,
    privacyPaused: false,
    watching: false,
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
      if ('source' in result) {
        const {attachment, ...reference} = result
        return [{type:'text',text:JSON.stringify(reference)}, {type:'image',attachment}]
      }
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
export function registerTools(
  ctx: ToolRegistry,
  session?: PocketSession | ((id?:string) => PocketSession | undefined),
  hooks?: ToolHostHooks,
): void {
  const resolve = (id?:string) => typeof session === 'function' ? session(id) : session
  function active(signal: AbortSignal, id?:string): PocketSession {
    signal.throwIfAborted()
    const selected = resolve(id)
    if (!selected) throw new Error('Pocket 3 session unavailable (device not active for this conversation).')
    return selected
  }
  function currentStatus(id?: string): Status {
    const base = resolve(id)?.status() ?? idleStatus()
    const conn = hooks?.connectionStatus?.()
    if (!conn) return base
    return {
      ...base,
      connectionStage: conn.stage,
      panelOpen: conn.panelOpen,
      ...(conn.reconnectAvailable !== undefined ? { reconnectAvailable: conn.reconnectAvailable } : {}),
      ...(conn.lastError ? { lastError: conn.lastError } : {}),
    }
  }

  ctx.tools.register({
    name: 'pocket_status',
    description: 'Read camera deviceProfile (unverified models are experimental), networkMode (usb_rndis provides wired control without live AV, usb_webcam provides live video and optional camera audio with webcam.controls, readback support in webcam.readback, and last sampled degree/percent values in webcamState.position), link/workbench state (ble/rtmp/sta, connectionStage, panelOpen, reconnectAvailable, lastError), battery, temp, SD space, gimbal attitude/mode/presetPoses, ActiveTrack, privacyPaused, read-only watching, and cameraParams (hardwareSyncedKeys = live hardware reads). Attitude is null if telemetry >500 ms old. If canConfirmPostMotionFrame is false, use manual control. Frame-confirmed movement needs live video and a calibrated delay.',
    parameters: noArgs, output,
    async execute(_args, exec) { return currentStatus(exec?.agent?.id) },
  })
  ctx.tools.register({
    name: 'pocket_look',
    description: 'Capture latest clear Pocket 3 JPEG ("stable") or cached recent-change frames ("recent", not a new recording) with current attitude. Use directly when asked to see/find something. Fails while moving or privacy-paused.',
    parameters: parameters({ view: { type: 'string', enum: ['stable', 'recent'], description: 'stable (newest clear frame, default) or recent (cached change frames with PTS).' } }), output,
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
    name: 'pocket_fetch_media',
    description: 'On explicit request only, read camera microSD media over the verified private link. list returns up to 30 recent DCIM items with temporary file_id, format, bytes and time. fetch_latest_photo or fetch_file returns one JPEG image attachment for detailed reading. Choose file_id from the latest list, or supply an exact /DCIM/... photo path. JPEG and supported DNG only, MP4 listing only. No recording or changes. Unavailable during privacy pause.',
    parameters: parameters({
      action: {type:'string',enum:['list','fetch_latest_photo','fetch_file']},
      limit: {type:'integer',minimum:1,maximum:30,description:'Maximum entries, list only.'},
      file_id: {type:'string',description:'Temporary photo identifier from the most recent list.'},
      path: {type:'string',maxLength:256,description:'Explicit /DCIM/... JPEG or DNG path instead of file_id.'},
    },['action']), output,
    async execute(args,{signal,agent}) {
      const input = mediaInput(args)
      const current = active(signal,agent?.id)
      if (current.status().privacyPaused) throw Error('隐私暂停期间无法读取相机媒体。')
      if (!current.fetchMedia || current.status().sdReadOnly !== true) throw Error('当前会话不支持只读媒体访问。')
      const result = await current.fetchMedia(input,signal)
      signal.throwIfAborted()
      if (current.status().privacyPaused || current.epoch !== resolve(agent?.id)?.epoch) throw Error('媒体请求已取消。')
      return result
    },
  })
  ctx.tools.register({
    name: 'pocket_zoom',
    description: 'Software crop-zoom a normalized top-left [0..1] ROI of the live frame (returns JPEG + attitude) for reading small details; accepts pocket_compare_frames hotspot ROI. Not camera zoom. Fails while moving or privacy-paused.',
    parameters: parameters({
      x: { type: 'number', description: 'Left edge [0, 1).' },
      y: { type: 'number', description: 'Top edge [0, 1).' },
      width: { type: 'number', description: 'Width [0.05, 1] (x+width<=1).' },
      height: { type: 'number', description: 'Height [0.05, 1] (y+height<=1).' },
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
    description: 'Move Pocket 3 gimbal in ONE mutually exclusive mode, settle, and return post-settle JPEG + attitude: (1) relative *_delta_deg (auto-segmented >45° yaw / >30° pitch or roll), (2) handle-relative absolute target_* (prefer over deltas for known poses like -180° selfie; throws if within 1°), or (3) one-way timed velocity_*_dps + duration_ms (calibrated physical deg/s, norm <=120; use pocket_gimbal_path dwell_ms=0 for back-and-forth). Multi-axis moves diagonally; single axis moves purely H/V. Prefer pocket_track_subject to center an off-center person/subject; for manual framing scale FOV by status.cameraParams.zoom (80°/zoom × 48°/zoom). 1 s throttle; does not cancel ActiveTrack; limit hits stop safely. If outcome=partial, no image was verified. movementApplied=true means motion was observed, not that the final pose held. Never replay motion to obtain an image. Check pocket_status and use pocket_look once stable.',
    parameters: parameters({
      yaw_delta_deg: { type: 'number', minimum: -motionLimits.maxToolYawDeltaDeg, maximum: motionLimits.maxToolYawDeltaDeg, description: 'Mode 1 relative pan deg: -left, +right (do not mix modes).' },
      pitch_delta_deg: { type: 'number', minimum: -motionLimits.maxToolPitchDeltaDeg, maximum: motionLimits.maxToolPitchDeltaDeg, description: 'Mode 1 relative tilt deg: +up, -down.' },
      roll_delta_deg: { type: 'number', minimum: -motionLimits.maxToolRollDeltaDeg, maximum: motionLimits.maxToolRollDeltaDeg, description: 'Mode 1 relative roll deg.' },
      target_yaw_relative_deg: { type: 'number', minimum: motionLimits.minTargetYawDeg, maximum: motionLimits.maxTargetYawDeg, description: 'Mode 2 absolute handle-relative yaw (0°=front, -180°=selfie; do not mix modes).' },
      target_pitch_deg: { type: 'number', minimum: motionLimits.minTargetPitchDeg, maximum: motionLimits.maxTargetPitchDeg, description: 'Mode 2 absolute pitch (0°=level, +up, -down).' },
      target_roll_deg: { type: 'number', minimum: -motionLimits.maxTargetRollDeg, maximum: motionLimits.maxTargetRollDeg, description: 'Mode 2 absolute roll (0°=level).' },
      velocity_yaw_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: 'Mode 3 velocity one-way yaw deg/s (-left, +right; requires duration_ms, do not mix modes).' },
      velocity_pitch_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: 'Mode 3 velocity pitch deg/s (+up, -down).' },
      velocity_roll_dps: { type: 'number', minimum: -motionLimits.maxDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond, description: 'Mode 3 velocity roll deg/s.' },
      duration_ms: { type: 'integer', minimum: motionLimits.minVelocityDurationMs, maximum: motionLimits.maxVelocityDurationMs, description: 'Mode 3 velocity sweep duration ms (auto-brakes after).' },
      speed_deg_per_sec: {
        type: 'number',
        minimum: motionLimits.minDegreesPerSecond,
        maximum: motionLimits.maxDegreesPerSecond,
        description: 'Mode 1/2 call-only speed deg/s (exclusive with speed_preset).',
      },
      speed_preset: {
        type: 'string',
        enum: ['slow', 'normal', 'fast', 'turbo'],
        description: 'Mode 1/2 call-only speed preset: slow=30, normal=60, fast=90, turbo=120 deg/s.',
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
      type Completed = { settled: Stamp; frame: Observation }
      let out: Completed | MotionReceipt
      let current: PocketSession
      let epoch: string
      const observed = async (move: Promise<Completed>) => {
        try { return await move }
        catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof GimbalFault) || error.code !== 'drift' || !error.motionReceipt) throw error
          const live = resolve(agent?.id)
          if (!live || live.epoch !== epoch || current.epoch !== epoch) throw error
          const status = live.status()
          if (status.privacyPaused || status.rtmp !== 'streaming' || status.control === 'none') throw error
          return error.motionReceipt
        }
      }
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
        out = await observed(current.moveVelocity({ yawDps, pitchDps, rollDps, durationMs }, signal))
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
        out = await observed(current.moveAbsolute(target, signal))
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
          out = await observed(current.move(yaw, pitch, signal, speedDegPerSec, { rollDeltaDeg: roll }))
        } else {
          out = await observed(speedDegPerSec !== undefined
            ? current.move(yaw, pitch, signal, speedDegPerSec)
            : current.move(yaw, pitch, signal))
        }
      }
      signal.throwIfAborted()
      if ('outcome' in out) return out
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
    description: 'USB Webcam center or pitch_and_yaw requests pan and tilt 0° only. roll_only can also affect tilt. Other modes support center (full), selfie, pitch_and_yaw or a single axis. Returns status only. Check the preview before further movement.',
    parameters: parameters({
      mode: { type: 'string', enum: Object.keys(recenterModeCodeMap), description: 'Recenter mode (selfie toggles 0° / -180°).' },
    }, ['mode']), output,
    async execute(args, { signal, agent }) {
      const {mode}=args
      if (Object.keys(args).length!==1 || typeof mode !== 'string' || !Object.hasOwn(recenterModeCodeMap, mode)) {
        throw new Error('Expected recenter mode: center, selfie, pitch_and_yaw, pitch_only, roll_only, or yaw_only.')
      }
      return active(signal, agent?.id).recenter(mode as RecenterMode, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_gimbal_settings',
    description: 'USB Webcam accepts only webcam. See webcam.controls and webcam.readback. Readings in status.webcamState.position are sampled, not a settling guarantee. Roll can also change tilt. Never retry a motion automatically. Other modes support work mode, handheld follow speed, remote rotation speed, steer curve or named A–F presets saved locally when available. See status.presetPoses. preset.goto settles ±1.5°. tilt_locked still reports hardware gimbalMode="follow".',
    parameters: parameters({
      webcam: {
        type:'object',required:['axis'],additionalProperties:false,
        description:'panTilt takes absolute pan and tilt in UVC degrees. roll takes value -30..30 degrees, zoom takes 100..400 percent. With readback use read alone, step with both integer deltas -5..5 degrees, or preset with action and slot for pan and tilt in this connection only. Steps round current angles to whole degrees.',
        properties:{
          axis:{type:'string',enum:['panTilt','roll','zoom','read','step','preset']},
          action:{type:'string',enum:['save','goto','clear']},slot:{type:'string',enum:presetSlots},
          pan:{type:'integer',minimum:-35,maximum:215},tilt:{type:'integer',minimum:-90,maximum:90},
          value:{type:'integer',minimum:-30,maximum:400},
        },
      },
      mode: {
        type: 'string', enum: ['follow', 'tilt_locked', 'fpv', 'lock'],
        description: 'Handle follow mode: follow (pan+tilt), tilt_locked (pan only), fpv (3-axis), lock (world-fixed).',
      },
      speed: { type: 'string', enum: ['slow', 'default', 'fast'], description: 'Handheld handle follow responsiveness (independent of remote rotation speed).' },
      rotation_speed_deg_per_sec: {
        type: 'number',
        minimum: motionLimits.minDegreesPerSecond,
        maximum: motionLimits.maxDegreesPerSecond,
        description: 'Default remote command speed deg/s (exclusive with rotation_speed_preset).',
      },
      rotation_speed_preset: {
        type: 'string',
        enum: ['slow', 'normal', 'fast', 'turbo'],
        description: 'Default speed preset: slow=30, normal=60, fast=90, turbo=120 deg/s.',
      },
      steer_curve: {
        type: 'string',
        enum: ['linear', 'progressive'],
        description: 'Manual steering curve: progressive (fine ramp) or linear.',
      },
      preset: {
        type: 'object',
        description: 'Save to a slot with an optional unique label (up to 32 characters). For goto/clear specify slot or exact label. If both are given they must match.',
        properties: {
          action: { type: 'string', enum: ['save', 'goto', 'clear'] },
          slot: { type: 'string', enum: presetSlots },
          label: { type: 'string', minLength: 1, maxLength: 32 },
        },
        required: ['action'],
        anyOf: [{ required: ['slot'] }, { properties: { action: { enum: ['goto', 'clear'] } }, required: ['label'] }],
        additionalProperties: false,
      },
    }),
    output,
    async execute(args, { signal, agent }) {
      if (Object.hasOwn(args,'webcam')) {
        if (Object.keys(args).length!==1 || !validWebcamRequest(args.webcam)) throw Error('Invalid Webcam target.')
        const current=active(signal,agent?.id)
        if (!current.webcamControl) throw Error('Webcam control unavailable.')
        return current.webcamControl(args.webcam,signal)
      }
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
        input.preset = parsePreset(args.preset)
        if (!input.preset) throw Error('Expected a valid preset slot A–F or a unique name of up to 32 characters. Saving requires a slot.')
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
    description: 'USB Webcam supports only zoom or sync_params=true alone. Check status.webcamState.position for UVC readings. Other connections can adjust or sync camera settings. Livestream-ready (ActiveTrack OFF): zoom, focus_mode, product_showcase, exposure_mode, shutter_speed, ev, iso, iso_max, ae_lock, anti_flicker, white_balance, sync_params, action="record_start"/"record_stop". Mutually exclusive while ActiveTrack 6.0 is locked (0xe3 — stop tracking first): exposure_mode="manual" (and manual shutter/ISO), focus_mode="single", product_showcase=true. Non-livestream modes only: action="photo" (0xd9), med_tele (0xe3), color="hlg"/"dlog_m" (0xe3), photo_countdown (0xdf), photo_ratio. Readback: sync_params queries hardware for shutterSpeed/iso/aeLock/isoMax/productShowcase/audioParamHex (see status.cameraParams.hardwareSyncedKeys); other settings cache ACK only (verify via pocket_look); record_start/stop updates status.camera.recording ~1 s later; photo ACK returns no SD path.',
    parameters: parameters({
      zoom: { type: 'number', description: 'Digital zoom 1.0–4.0x (20–80 mm eq.).' },
      med_tele: { type: 'boolean', description: '2x Med-Tele crop (non-livestream only).' },
      focus_mode: { type: 'string', enum: ['single', 'continuous'], description: 'continuous (AF-C) or single (AF-S).' },
      product_showcase: { type: 'boolean', description: 'Prioritize close-up objects.' },
      exposure_mode: { type: 'string', enum: ['auto', 'manual'], description: 'auto (use ev/iso_max/ae_lock) or manual.' },
      shutter_speed: { type: 'string', enum: Object.keys(shutterSpeedValueMap), description: 'Manual shutter speed (e.g. "1/60", "1/1000").' },
      ev: { type: 'number', description: 'Exposure bias -3.0..+3.0 EV (1/3 steps).' },
      iso: { description: '"auto" or 50/100/200/400/800/1600/3200/6400.' },
      iso_max: { type: 'number', enum: [100, 200, 400, 800, 1600, 3200, 6400], description: 'Auto-exposure ISO ceiling.' },
      ae_lock: { type: 'boolean', description: 'Lock/unlock auto exposure.' },
      anti_flicker: { type: 'string', enum: ['auto', '50hz', '60hz'], description: 'Indoor lighting anti-flicker (50hz CN/EU, 60hz NA).' },
      photo_countdown: { type: 'number', enum: [0, 3, 5, 7], description: 'Photo timer seconds (photo mode only).' },
      photo_ratio: { type: 'string', enum: ['16:9', '1:1'], description: 'Photo aspect ratio (photo mode only).' },
      white_balance: { description: '"auto" or Kelvin 2000–10000 (100 K steps).' },
      color: { type: 'string', enum: ['normal', 'hlg', 'dlog_m'], description: 'Color profile (hlg/dlog_m non-livestream only).' },
      capture_mode: { type: 'string', enum: Object.keys(captureModeCodeMap), description: 'Switch mode (leaving livestream needs allow_stream_interrupt=true).' },
      allow_stream_interrupt: { type: 'boolean', description: 'Confirm interrupting RTMP when switching capture_mode.' },
      sync_params: { type: 'boolean', description: 'Query hardware values for supported cameraParams keys.' },
      action: { type: 'string', enum: ['photo', 'record_start', 'record_stop'], description: 'microSD record_start/record_stop, or photo (non-livestream only).' },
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
      // Every accepted camera argument maps to exactly one typed field. Reject
      // extra data before a mixed request can turn into a partial hardware write.
      if (Object.keys(args).length!==Object.keys(input).length) throw Error('Unexpected camera control parameter.')
      return current.cameraControl(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_track_subject',
    description: 'Control Pocket 3 native ActiveTrack 6.0 (preferred for centering or following an off-center person/subject). Estimate a coarse normalized TOP-LEFT box (x, y, width, height; head-to-torso/full body for a person) from pocket_look and call action="start". ActiveTrack auto-tightens onto the face/subject and reports a tightened CENTER box in status.tracking (centerX, centerY, width, height). States in applied: start -> tracking=locked (active=true) | tracking=sent (poll action="status" after ~0.5–1 s); stop -> tracking=stopped (idempotent); status -> tracking=locked | tracking=idle (lost lock -> re-look and start) | tracking=unknown. Re-calling start replaces the target; no 1 s throttle; returns no image. Hardware drives the gimbal directly; while locked, exposure_mode="manual", focus_mode="single", and product_showcase=true fail with 0xe3. Privacy pause does not cancel tracking; mode change or stream loss may clear it.',
    parameters: parameters({
      action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start (lock/re-lock box), stop (cancel, idempotent), or status (poll state/box).' },
      x: { type: 'number', description: 'Start only: top-left box left edge [0, 1).' },
      y: { type: 'number', description: 'Start only: top-left box top edge [0, 1).' },
      width: { type: 'number', description: 'Start only: box width [0.02, 1].' },
      height: { type: 'number', description: 'Start only: box height [0.02, 1].' },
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
    description: 'Low-token static-scene change detector (exposure-compensated 16×9 luma diff, JSON only, zero image tokens). Use for repeated watching, NOT initial look/search. First compare initializes baseline (changed=false); privacy pause clears baseline; hotspot ROI feeds directly into pocket_zoom.',
    parameters: parameters({
      action: { type: 'string', enum: ['snapshot', 'compare'], description: 'snapshot (set baseline) or compare (diff vs baseline; auto-inits if unset).' },
      threshold: { type: 'number', minimum: 0.01, maximum: 1, description: 'Local motion sensitivity (default 0.08; lower = more sensitive).' },
      update_baseline: { type: 'boolean', description: 'For compare: advance baseline to current frame (default false).' },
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
    description: 'Host-side soft pause/resume of video, audio, and local streams without dropping BLE/RTMP/STA. While paused: clears compare baseline and blocks image tools; Webcam blocks motion until resumed. For other modes non-image controls remain live. Pause may leave camera hardware active.',
    parameters: parameters({
      paused: { type: 'boolean', description: 'true to drop frames/audio; false to resume a pause started by this session (operator pauses require panel resume).' },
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
    description: 'Immediately cancel active gimbal motion (and optionally ActiveTrack) without dropping live stream. Reports local cancel and brake ACK separately (ACK alone does not prove motors stopped).',
    parameters: parameters({
      stop_tracking: { type: 'boolean', description: 'Also cancel native ActiveTrack subject tracking.' },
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
    description: 'Blocking multi-waypoint gimbal patrol or continuous gesture over saved A–F slots or preset names or explicit handle-relative waypoints. Use dwell_ms=0 to blend seamlessly without pauses (end gestures level, roll_deg=0). speed_* overrides this call only (see effectiveRateDegPerSec). Returns final status ONLY (no intermediate images). Cancellable via pocket_stop_gimbal.',
    parameters: parameters({
      presets: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 32 },
        minItems: 2,
        maxItems: 6,
        description: '2–6 saved slots or exact names (exclusive with waypoints).',
      },
      waypoints: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        description: '1–8 explicit handle-relative poses (exclusive with presets).',
        items: {
          type: 'object',
          properties: {
            yaw_relative_deg: { type: 'number', minimum: motionLimits.minTargetYawDeg, maximum: motionLimits.maxTargetYawDeg, description: 'Handle-relative yaw (0°=front, -180°=selfie).' },
            pitch_deg: { type: 'number', minimum: motionLimits.minTargetPitchDeg, maximum: motionLimits.maxTargetPitchDeg, description: 'Level-referenced pitch (0°=level, +up, -down).' },
            roll_deg: { type: 'number', minimum: -motionLimits.maxTargetRollDeg, maximum: motionLimits.maxTargetRollDeg, description: 'Optional roll (0°=level).' },
            dwell_ms: { type: 'number', minimum: 0, maximum: 10000, description: 'Per-waypoint pause ms (0=continuous blend).' },
          },
          required: ['yaw_relative_deg', 'pitch_deg'],
          additionalProperties: false,
        },
      },
      speed_deg_per_sec: { type: 'number', minimum: motionLimits.minDegreesPerSecond, maximum: motionLimits.maxDegreesPerSecond },
      speed_preset: { type: 'string', enum: ['slow', 'normal', 'fast', 'turbo'] },
      dwell_ms: { type: 'number', minimum: 0, maximum: 10000, description: 'Default waypoint pause ms (default 600; 0=continuous).' },
      loops: { type: 'integer', minimum: 1, maximum: 5, description: 'Patrol pass count (default 1).' },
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
        input.presets = parsePresetPath(args.presets)
        if (!input.presets) throw Error('Expected 2–6 preset slots or names.')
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
  ctx.tools.register({
    name: 'pocket_reconnect',
    description: 'Controlled STA-only reconnect to the single previously bound Pocket 3 using OS-vault saved Wi-Fi credentials (no arguments). Never switches host Wi-Fi (AP/auto-switch forbidden), strictly matches the single saved opaque device key, and surfaces the local panel (never returns URL). If preconditions fail (first setup, new device/Wi-Fi, prior AP), returns connected=false — guide user to OpenPocket panel (/pocket or sidebar card) and note only the single latest STA record is retained for security.',
    parameters: noArgs, output,
    async execute(_args, { signal, agent }) {
      signal.throwIfAborted()
      const live = resolve(agent?.id)
      const state = live?.status()
      if (state && (hasLiveVideo(state) || state.networkMode === 'usb_rndis' && state.control === 'sta')) {
        return {
          connected: true,
          alreadyConnected: true,
          stage: 'connected',
          message: state.networkMode === 'usb_rndis' ? 'USB 有线控制已连接。' : 'Pocket 3 已处于连接状态，无需重连。',
          status: currentStatus(agent?.id),
        }
      }
      if (!hooks?.reconnect) {
        return {
          connected: false,
          stage: 'reconnect',
          code: 'RECONNECT_UNAVAILABLE',
          message: '当前运行环境未绑定受控重连控制器。连接新设备或切换新 Wi-Fi 请在 OpenPocket 面板（输入 /pocket 或点击右侧栏 OpenPocket 卡片）重新输入信息；出于安全考虑，插件仅保留最近一次成功连接的单条记录，不会保存所有历史设备或 Wi-Fi 凭据。',
          status: currentStatus(agent?.id),
        }
      }
      const outcome = await hooks.reconnect(agent?.id, signal)
      return { ...outcome, status: currentStatus(agent?.id) }
    },
  })
  const diagnosticCategories = ['runtime', 'wifi', 'keychain', 'ble', 'duml', 'rtmp', 'media', 'sta', 'gimbal', 'session', 'telemetry', 'lifecycle'] as const
  ctx.tools.register({
    name: 'pocket_diagnostics',
    description: 'Read sanitized zero-secret runtime diagnostic log tail (timestamps, level, category, event, error codes, timings) for troubleshooting even when disconnected. Never contains credentials, IPs, paths, PIDs, or URLs.',
    parameters: parameters({
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Recent entries to return (default 25).' },
      level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Filter by severity.' },
      category: { type: 'string', enum: [...diagnosticCategories], description: 'Filter by subsystem.' },
    }),
    output,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      let limit = 25
      if (args.limit !== undefined) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) {
          throw new Error('Expected integer limit in [1, 100].')
        }
        limit = args.limit
      }
      let level: 'info' | 'warn' | 'error' | undefined
      if (args.level !== undefined) {
        if (args.level !== 'info' && args.level !== 'warn' && args.level !== 'error') {
          throw new Error('Expected level info, warn, or error.')
        }
        level = args.level
      }
      let category: string | undefined
      if (args.category !== undefined) {
        if (typeof args.category !== 'string' || !(diagnosticCategories as readonly string[]).includes(args.category)) {
          throw new Error('Unsupported diagnostic category.')
        }
        category = args.category
      }
      if (!hooks?.diagnostics) {
        return { version: 'unknown', buildTag: 'unknown', startedAt: '', totalCount: 0, returnedCount: 0, entries: [] }
      }
      return hooks.diagnostics({ limit, ...(level ? { level } : {}), ...(category ? { category } : {}) })
    },
  })
}

/** Static on purpose: never embed live-jittering pose angles into the system prompt
 *  (otherwise every 0.1° gimbal movement invalidates prompt cache and appends duplicate system blocks).
 *  Live pose is returned directly by pocket_status, pocket_look, pocket_zoom, and pocket_move_gimbal. */
const OPENPOCKET_STATIC_SYSTEM_PROMPT = [
  '[OpenPocket / DJI Osmo Pocket 3 操作规范]',
  '设备与成像约束：',
  '- DJI Osmo Pocket 3 为固定手柄一体式三轴云台相机，仅支持原地三轴旋转，无法位移。',
  '- 单颗广角镜头在 1× 下视场角约为 80°（水平）× 48°（垂直），实际视场角随数码变焦缩小为 80°/zoom × 48°/zoom（zoom 取 pocket_status.cameraParams.zoom）。',
  '- 自拍位（yawRelativeDeg = -180°）由同一镜头水平旋转 180° 形成，所有朝向的实时画面均不做水平镜像。',
  '- 机身屏幕不支持显示文字或表情。语音转写中的「肉轴」指 roll 轴，Pocket 的近似误写按上下文识别。',
  '坐标系、方向与限位：',
  '- 追目标方向（任意朝向一致）：目标偏左用 yaw_delta_deg < 0，偏右用 yaw_delta_deg > 0；偏上用 pitch_delta_deg > 0，偏下用 pitch_delta_deg < 0。',
  '- 估算移动角度须依据最新画面与当前 zoom（1× 下偏离 1/4 屏宽约 20° yaw、1/4 屏高约 12° pitch），不得沿用历史帧坐标。',
  '- 绝对目标与机械限位均以相对手柄角 yawRelativeDeg 为准（非世界角 attitude.yawDeg）：yawRelativeDeg 范围 [-235°, +58°]（0° 为正前，-180° 为自拍位；+yaw_delta_deg 向右转且 yawRelativeDeg 减小），pitch 范围 [-70°, +120°]，roll 范围 [-45°, +45°]。',
  '- 触发机械限位后，按报错指示向反方向退出或调用 pocket_recenter。',
  '工具职责与规则：',
  '- 仅在用户明确请求查看相机卡内媒体时使用 pocket_fetch_media。list 只列最近的脱敏信息，按 file_id 获取单张照片，或用 fetch_latest_photo 查看最新照片。旧照片不代表当前取景。',
  '- USB 有线模式（networkMode="usb_rndis"）仅支持设备控制和按需读卡，无实时音视频。不要发起取景、跟踪或需要移动后取景的操作。',
  '- USB Webcam 用 pocket_gimbal_settings 的 webcam 参数发送 webcam.controls 列出的绝对目标。webcam.readback 为 true 时可用 axis=read 刷新 webcamState.position，也可用 step 步进和 preset 操作本次连接的 A–F 水平俯仰机位。可单独用 pocket_camera_control.zoom 调变焦，pocket_recenter.center 只归零水平和俯仰。横滚可能改变俯仰。读回不证明停稳，勿自动重发。Webcam 无 DUML、ActiveTrack、制动或读卡。以下运动和相机设置建议仅适用于支持这些能力的连接。',
  '- 视觉与追踪：查看画面或寻找目标直接调用 pocket_look；放大细节用 pocket_zoom（远距细节不足时先用 pocket_camera_control 调整 zoom）；pocket_compare_frames 仅用于静态场景周期性变化检测。人物或主体偏心且需居中/持续跟随时，直接从最新画面估算归一化左上角框调用 pocket_track_subject(action="start") 启动 ActiveTrack 6.0；静物构图或需手动曝光/单次对焦时使用 pocket_move_gimbal。',
  '- 云台运动：单次取景移动用 pocket_move_gimbal（返回已知方位优先使用 target_yaw_relative_deg；若返回 outcome="partial"，表示动作可能已执行但取帧期间姿态变化，禁止为补图重复移动，应先查 pocket_status 并在稳定后调用 pocket_look）；复位或切换正/自拍用 pocket_recenter；多点巡航或连续轨迹用 pocket_gimbal_path；工作模式、转速与 A–F 命名机位用 pocket_gimbal_settings；紧急刹停用 pocket_stop_gimbal（制动未确认时须重试并等待稳定）。当 pocket_status.canConfirmPostMotionFrame 为 false 时，须先提示用户标定接收延迟再执行移动取景。',
  '- 相机、隐私与诊断：相机参数与录影用 pocket_camera_control；暂停或恢复音视频流用 pocket_privacy_pause；读取连接、电量、姿态与配置状态用 pocket_status；排查连接或运行异常用 pocket_diagnostics。',
  '- 连接边界：仅在操作者开启自动恢复且已验证的 STA 会话意外中断时才尝试后台重连，禁止通过 shell 查找图像文件或使用 bash sleep 轮询等待。用户要求连接且 pocket_status.reconnectAvailable 不为 false 时，可调用 pocket_reconnect 执行受控 STA 重连（仅匹配上次单台设备与已存 Wi-Fi，严禁切换本机网络）；首次连接、更换设备/Wi-Fi 或上次为 AP 模式时，提示用户输入 `/pocket` 或点击右侧栏 OpenPocket 卡片重新填写，并说明插件出于安全仅保留最近一次单条记录。当前模型不支持图像输入时，提示切换视觉模型。',
].join('\n')

export function buildOpenPocketSystemPrompt(): string {
  return OPENPOCKET_STATIC_SYSTEM_PROMPT
}

export function registerSystemPrompt(ctx: PromptContext): void {
  const bind = (scope: PromptContext, prompt: SystemPromptService) => {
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
