import { gimbalRotationPresets, motionLimits, resolveRotationSpeedInput } from './commands.js'
import type {
  CameraColorProfile, CameraExposureMode, CameraIso, GimbalMode, GimbalRotationPreset,
  GimbalSpeed, GimbalWorkModeRequest,
} from './commands.js'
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
  preset?: { action: 'save' | 'goto' | 'clear'; slot: PresetSlot }
}

export interface CameraControlInput {
  zoom?: number
  medTele?: boolean
  exposureMode?: CameraExposureMode
  ev?: number
  iso?: CameraIso
  whiteBalance?: 'auto' | number
  color?: CameraColorProfile
  action?: 'photo' | 'record_start' | 'record_stop'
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
  sdPresent?: boolean | null
  sdFreeMb?: number | null
  sdTotalMb?: number | null
  presets?: readonly PresetSlot[]
  tracking?: TrackingState | null
  rotationSpeedDegPerSec?: number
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
}

type Result = Status | Observation | ControlCommandResult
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
    name: 'pocket_status', description: 'Read Pocket 3 link state, active audio inputs, gimbal attitude, battery and temperature.',
    parameters: noArgs, output,
    async execute(_args, exec) { return resolve(exec?.agent?.id)?.status() ?? idleStatus() },
  })
  ctx.tools.register({
    name: 'pocket_look', description: 'Return the latest clear Pocket 3 frame ("stable") or a timestamped storyboard of recent changes ("recent"). Follow up with pocket_zoom to inspect fine details or text.',
    parameters: parameters({ view: { type: 'string', enum: ['stable', 'recent'] } }), output,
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
    description: 'Turn the gimbal by relative yaw and pitch degrees at an optional bounded speed (5–90 deg/s or slow/normal/fast/turbo preset), then return the newly captured stable image.',
    parameters: parameters({
      yaw_delta_deg: { type: 'number', description: 'Horizontal turn in degrees: positive turns right, negative turns left (clamped to ±15° per step).' },
      pitch_delta_deg: { type: 'number', description: 'Vertical tilt in degrees: positive tilts up, negative tilts down (clamped to ±10° per step).' },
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
    description: 'Configure Pocket 3 gimbal mode (follow, tilt_locked, fpv, lock), follow speed (slow, default, fast), active rotation speed (5–90 deg/s or slow/normal/fast/turbo preset), or save/recall/clear A/B/C angle presets.',
    parameters: parameters({
      mode: { type: 'string', enum: ['follow', 'tilt_locked', 'fpv', 'lock'], description: 'Gimbal follow work mode.' },
      speed: { type: 'string', enum: ['slow', 'default', 'fast'], description: 'Gimbal follow responsiveness (hardware 04/50 setting).' },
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
      if (args.preset !== undefined) {
        const p = args.preset as Record<string, unknown>
        if (!p || typeof p !== 'object' || !['save', 'goto', 'clear'].includes(String(p.action)) ||
            !['A', 'B', 'C'].includes(String(p.slot))) {
          throw new Error('Expected preset with action (save|goto|clear) and slot (A|B|C).')
        }
        input.preset = { action: p.action as 'save' | 'goto' | 'clear', slot: p.slot as PresetSlot }
      }
      if (!input.mode && !input.speed && input.rotationSpeedDegPerSec === undefined && !input.preset) {
        throw new Error('Specify at least one of mode, speed, rotation_speed_deg_per_sec, rotation_speed_preset, or preset.')
      }
      const current = active(signal, agent?.id)
      if (!current.gimbalSettings) throw new Error('Gimbal settings unavailable on this session.')
      return current.gimbalSettings(input, signal)
    },
  })
  ctx.tools.register({
    name: 'pocket_camera_control',
    description: 'Adjust Pocket 3 camera parameters over DUML: digital zoom (1.0–4.0x), Med-Tele 2x, exposure mode, EV (-3.0..+3.0), ISO, white balance (auto or 2000–10000K), color profile (normal/hlg/dlog_m), or trigger photo/record.',
    parameters: parameters({
      zoom: { type: 'number', description: 'Camera digital zoom factor from 1.0 to 4.0.' },
      med_tele: { type: 'boolean', description: 'Enable or disable Pocket 3 2x Med-Tele crop mode.' },
      exposure_mode: { type: 'string', enum: ['auto', 'manual'] },
      ev: { type: 'number', description: 'Exposure compensation in EV from -3.0 to +3.0 (1/3 EV steps).' },
      iso: { description: 'ISO setting: "auto" or 50, 100, 200, 400, 800, 1600, 3200, 6400.' },
      white_balance: { description: '"auto" or custom Kelvin integer from 2000 to 10000.' },
      color: { type: 'string', enum: ['normal', 'hlg', 'dlog_m'], description: 'Color profile: normal, hlg, or dlog_m.' },
      action: { type: 'string', enum: ['photo', 'record_start', 'record_stop'], description: 'Trigger photo capture or microSD recording.' },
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
      if (args.exposure_mode !== undefined) {
        if (args.exposure_mode !== 'auto' && args.exposure_mode !== 'manual') throw new Error('Expected exposure_mode auto or manual.')
        input.exposureMode = args.exposure_mode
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
      if (args.action !== undefined) {
        if (!['photo', 'record_start', 'record_stop'].includes(String(args.action))) throw new Error('Invalid camera action.')
        input.action = args.action as 'photo' | 'record_start' | 'record_stop'
      }
      if (Object.keys(input).length === 0) throw new Error('Specify at least one camera control parameter.')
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

export { ObservationGate } from './observation.js'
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
