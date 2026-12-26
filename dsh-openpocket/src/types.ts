// Domain contract shared by the host, device session, agent tools, MCP server and workbench.
// Type-only module: it has no runtime code and no value imports.
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraExposureMode, CameraFocusMode,
  CameraIso, CameraIsoMax, CameraPhotoCountdown, CameraPhotoRatio, CameraShutterSpeed, GimbalLimitAxis,
  GimbalMode, GimbalRotationPreset, GimbalSpeed, GimbalSteerCurve, GimbalWorkModeRequest, RecenterMode,
  gimbalControlLimits,
} from './commands.js'
import type { FrameDiffHotspot } from './observation.js'
import type { CropRegion, Source, Stamp } from './bridge.js'

export type PresetSlot = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'

export interface PresetPose {
  label?: string
  savedAt?: string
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
  preset?: { action: 'save'; slot: PresetSlot; label?: string }
    | ({ action: 'goto' | 'clear' } & ({ slot: PresetSlot; label?: string } | { slot?: PresetSlot; label: string }))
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
  presets?: readonly string[]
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
  webcamMatch?: boolean
  status: Status
}

export interface Status {
  webcam?: import('./webcam.js').WebcamInfo
  webcamState?: import('./webcam.js').WebcamState
  networkMode?: import('./stream-config.js').NetworkMode
  sdReadOnly?: boolean
  deviceProfile?: import('./device-profiles.js').DeviceProfile
  /** Whether this receiver can prove a frame was captured after settling. */
  canConfirmPostMotionFrame?: boolean
  ble: 'disconnected' | 'connected'
  rtmp: 'stopped' | 'streaming'
  control: 'none' | 'ble' | 'sta' | 'uvc'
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
  /** Read-only indicator of whether host proactive visual watch is currently enabled. */
  watching?: boolean
  /** Workbench / console lifecycle stage (e.g. idle, scanning, connecting, pairing, connected, error). */
  connectionStage?: string
  /** Whether the local operator panel is currently open for this host. */
  panelOpen?: boolean
  /** Whether controlled STA reconnect has a valid saved single-device/Wi-Fi profile ready. */
  reconnectAvailable?: boolean
  /** Last sanitized public startup/connection error, if any. */
  lastError?: { stage: string; code: string; message: string } | null
  rotationSpeedBounds?: {
    readonly minDegPerSec: number
    readonly maxDegPerSec: number
    readonly presets: Readonly<Record<GimbalRotationPreset, number>>
  }
  gimbalLimits?: typeof gimbalControlLimits
}

export interface ReconnectResult {
  connected: boolean
  alreadyConnected?: boolean
  stage: string
  code?: string
  message: string
  status: Status
}

export interface DiagnosticSummaryEntry {
  seq: number
  at: string
  level: 'info' | 'warn' | 'error'
  category: string
  event: string
  fields?: Readonly<Record<string, string | number | boolean>>
}

export interface DiagnosticsResult {
  version: string
  buildTag: string
  startedAt: string
  helperReady?: boolean
  totalCount: number
  returnedCount: number
  entries: readonly DiagnosticSummaryEntry[]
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
  fetchMedia?(input: import('./sd-media.js').MediaInput, signal: AbortSignal): Promise<import('./sd-media.js').MediaResult>
  zoom?(region: CropRegion, signal: AbortSignal): Promise<Observation>
  move(yawDeltaDeg: number, pitchDeltaDeg: number, signal: AbortSignal, speedDegPerSec?: number, options?: MoveGimbalOptions):
    Promise<{ settled: Stamp; frame: Observation }>
  moveAbsolute?(target: AbsoluteGimbalTarget, signal: AbortSignal):
    Promise<{ settled: Stamp; frame: Observation }>
  moveVelocity?(input: VelocityGimbalInput, signal: AbortSignal):
    Promise<{ settled: Stamp; frame: Observation }>
  recenter(mode: RecenterMode, signal: AbortSignal): Promise<Status>
  webcamControl?(input:import('./webcam.js').WebcamRequest, signal:AbortSignal): Promise<ControlCommandResult>
  gimbalSettings?(input: GimbalSettingsInput, signal: AbortSignal): Promise<ControlCommandResult>
  cameraControl?(input: CameraControlInput, signal: AbortSignal): Promise<ControlCommandResult>
  trackSubject?(input: TrackSubjectInput, signal: AbortSignal): Promise<ControlCommandResult>
  compareFrames?(input: FrameCompareInput, signal: AbortSignal): Promise<FrameCompareResult>
  setPrivacyPause?(paused: boolean, signal: AbortSignal, requester?: string): Promise<PrivacyPauseResult>
  stopGimbal?(input: StopGimbalInput, signal: AbortSignal): Promise<StopGimbalResult>
  runGimbalPath?(input: GimbalPathInput, signal: AbortSignal): Promise<GimbalPathResult>
}
