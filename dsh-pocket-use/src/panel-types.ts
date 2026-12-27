// Contract types shared between the workbench server (ui-server.ts), capability gating
// (capabilities.ts), operator console (console.ts), and platform adapters (platform.ts).
import type {
  GimbalLimitAxis, GimbalMode, GimbalSteerCurve,
} from './commands.js'
import type { DiagnosticLog } from './diagnostic-log.js'
import type {
  CameraControlInput, CameraParamsSnapshot, ControlCommandResult, GimbalPathInput, GimbalSettingsInput,
  PresetPose, PresetSlot, TrackingState, TrackSubjectInput,
} from './types.js'
import type { PanelWifiNetwork, PanelWifiPicker } from './wifi-networks.js'

export type { PanelWifiNetwork, PanelWifiPicker } from './wifi-networks.js'

/** The local adapter supplies capabilities. Requests never get to grant them. */
export interface PanelCapabilities {
  readonly bridgeReady: boolean
  readonly cameraAp: boolean
  readonly wifiPicker: boolean
  readonly wifiAutoSwitch: boolean
  readonly wifiLookup: boolean
  readonly wifiStore: boolean
  readonly debugAccess: boolean
  readonly sdReadOnly: boolean
  readonly usbRndis: boolean
  readonly usbWebcam: boolean
  readonly webcamTelemetry: boolean
  /** Fixed instructions for a missing local bridge. Never include local paths or identifiers. */
  readonly setupHint?: string
}

export interface PanelImage {
  bytes: Uint8Array
  type: 'image/jpeg' | 'image/png' | 'image/webp'
}

export interface PanelOptions {
  /** Resolve only a host-managed expression or card that is currently displayed. */
  readImage?(ref: string, signal: AbortSignal): Promise<PanelImage | null>
  diagnostics?: DiagnosticLog
}

export interface PanelConnectInput {
  deviceId: string
  localAddress: string
  networkMode?: import('./stream-config.js').NetworkMode
  /** Server-supplied only. A browser cannot grant a reader to its own connection. */
  sdReadOnly?: boolean
  paired?: boolean
  autoSwitchWifi?: boolean
  restoreSsid?: string
  ssid: string
  password: string
  useKeychainPassword?: boolean
  useSavedWifi?: boolean
  rememberWifi?: boolean
  resolution: '480p' | '720p' | '1080p' | '4k'
  bitrateKbps?: number
  fps?: 24 | 25 | 30
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  controlRoute: 'ble' | 'sta' | 'uvc'
  webcamAudio?: boolean
  /** Explicitly selected for passive notifications in this USB session only. */
  webcamDeviceId?: string
  publisher?: string
  requireNewPairing: boolean
  maximumDelayMs?: number
}

export interface LocalStreamStatus {
  enabled: boolean
  port: number
  mjpegUrl: string | null
  snapshotUrl: string | null
  wavUrl: string | null
  pcmUrl: string | null
  videoClients: number
  audioClients: number
  hasVideo: boolean
  paused?: boolean
  audioRateHz: number | null
  audioChannels: number | null
}

export interface SavedWifiMeta {
  ssid: string
  hasPassword: boolean
  savedAt: string
  legacy?: boolean
}

/** Single-record STA reconnect metadata stored locally without Wi-Fi SSID/password or raw BLE MAC. */
export interface ReconnectProfile {
  deviceKey: string
  deviceName: string
  ssidHash: string
  localAddress?: string
  resolution: '480p' | '720p' | '1080p'
  bitrateKbps?: number
  fps?: 25 | 30
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  controlRoute: 'ble' | 'sta'
  publisher?: string
  maximumDelayMs?: number
  savedAt: string
}

/** Safe local-panel summary of the single saved STA reconnect target (never includes deviceKey or SSID hash). */
export interface ReconnectProfileSummary {
  deviceName: string
  resolution: '480p' | '720p' | '1080p'
  controlRoute: 'ble' | 'sta'
  savedAt: string
}

export interface DebugAccessStatus {
  enabled: boolean
  expiresAt: string | null
  ttlMinutes: number
  leaseFile: string | null
}

export interface PanelRecovery {
  stage: 'sta_control' | 'sta_reconnect'
  attempt: number
  maxAttempts: number
  nextRetryAtMs?: number
}

export interface PanelRecoveryState {
  recovery?: PanelRecovery | null
  autoRecover?: boolean
}

export interface PanelConnectionController {
  readonly capabilities?: PanelCapabilities
  interfaces(): Promise<readonly { name: string; address: string }[]>
  /** Further restrict the immutable adapter grant to currently attached wired interfaces. */
  usbInterfaces?(): readonly {name:string;address:string}[]
  wifiNetworks?(): Promise<readonly PanelWifiNetwork[] | PanelWifiPicker>
  scan(): Promise<readonly { id: string; name: string; rssi: number | null }[]>
  connect(input: PanelConnectInput): Promise<void>
  reconnect?(options?: { source?: 'panel' | 'agent' | 'auto'; signal?: AbortSignal }): Promise<void>
  stop(): Promise<void>
  getAutoRecover?(): boolean
  setAutoRecover?(enabled: boolean): void
  getLocalStream?(): LocalStreamStatus
  setLocalStream?(options: { enabled: boolean; port?: number }): Promise<LocalStreamStatus>
  getDebugAccess?(): DebugAccessStatus
  setDebugAccess?(options: { enabled: boolean; ttlMinutes?: number }): Promise<DebugAccessStatus>
  getSavedWifi?(): SavedWifiMeta | null
  clearSavedWifi?(): Promise<void>
  getReconnectProfile?(): ReconnectProfileSummary | null
}

export type PanelProgress =
  | 'idle' | 'scanning' | 'connecting' | 'keychain' | 'ap-prepare' | 'wifi-switch'
  | 'arming' | 'pair-request' | 'pairing' | 'entering' | 'wifi' | 'rtmp'
  | 'starting' | 'waiting' | 'connected' | 'stopping' | 'error'

export interface PanelAttitude {
  yawDeg: number
  pitchDeg: number
  rollDeg: number
  blocked: boolean
  limit: boolean
}

export interface PanelDeviceTelemetry {
  batteryPercent: number | null
  batteryCharging?: boolean | null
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
  sdFreeMb?: number | null
  sdTotalMb?: number | null
  presets: readonly PresetSlot[]
  presetPoses?: Partial<Record<PresetSlot, PresetPose>>
  tracking?: TrackingState | null
  rotationSpeedDegPerSec?: number
  steerCurve?: GimbalSteerCurve
  privacyPaused?: boolean
}

export interface PanelTelemetry {
  dbfs?: number | null
  attitude?: PanelAttitude | null
  device?: PanelDeviceTelemetry | null
}

export type PanelDeviceControlRequest =
  | { scope: 'webcam'; input: import('./webcam.js').WebcamRequest }
  | { scope: 'gimbal'; input: GimbalSettingsInput }
  | { scope: 'gimbal'; action: 'stop_gimbal'; stopTracking?: boolean }
  | { scope: 'gimbal'; path: GimbalPathInput }
  | { scope: 'gimbal'; joystick: { x: number; y: number } }
  | { scope: 'camera'; input: CameraControlInput }
  | { scope: 'tracking'; input: TrackSubjectInput }
  | { scope: 'privacy'; paused: boolean }

export type PanelDeviceControlHandler = (req: PanelDeviceControlRequest, signal: AbortSignal) => Promise<ControlCommandResult>
