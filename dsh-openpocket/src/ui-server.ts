import { allowsConnection, controllerCapabilities, panelCapabilities } from './capabilities.js'
import type { PanelCapabilities } from './capabilities.js'
import { version, buildId } from './release.js'
import type { HardwareBridge, UiAction, ViewState } from './bridge.js'
import {
  antiFlickerCodeMap, captureModeCodeMap, focusModeCodeMap, isoMaxCodeMap, motionLimits,
  photoCountdownValues, shutterSpeedValueMap,
} from './commands.js'
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraExposureMode, CameraFocusMode,
  CameraIso, CameraIsoMax, CameraPhotoCountdown, CameraShutterSpeed, GimbalLimitAxis, GimbalMode,
  GimbalSpeed, GimbalSteerCurve, GimbalWorkModeRequest,
} from './commands.js'
import type {
  CameraControlInput, CameraParamsSnapshot, ControlCommandResult, GimbalPathInput, GimbalSettingsInput,
  PresetSlot, TrackingState, TrackSubjectInput,
} from './types.js'
import { createDiagnosticLog } from './diagnostic-log.js'
import type { DiagnosticLog } from './diagnostic-log.js'
import { validBitrateKbps, validateStreamConfig } from './stream-config.js'
import { publicDiagnostic, startupFailure } from './startup-diagnostics.js'
import type { DiagnosticCode, PublicDiagnostic, StartupError } from './startup-diagnostics.js'
import { pickerNetworks, validWifiSsid } from './wifi-networks.js'
import type { PanelWifiNetwork, PanelWifiPicker } from './wifi-networks.js'
export type { PanelWifiNetwork } from './wifi-networks.js'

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
  networkMode?: 'sta' | 'ap'
  autoSwitchWifi?: boolean
  restoreSsid?: string
  ssid: string
  password: string
  useKeychainPassword?: boolean
  useSavedWifi?: boolean
  rememberWifi?: boolean
  resolution: '480p'|'720p'|'1080p'
  bitrateKbps?: number
  fps?: 25 | 30
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  controlRoute: 'ble'|'sta'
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
export interface DebugAccessStatus {
  enabled: boolean
  expiresAt: string | null
  ttlMinutes: number
  leaseFile: string | null
}
export interface PanelConnectionController {
  readonly capabilities?: PanelCapabilities
  interfaces(): Promise<readonly {name:string; address:string}[]>
  wifiNetworks?(): Promise<readonly PanelWifiNetwork[] | PanelWifiPicker>
  scan(): Promise<readonly {id:string; name:string; rssi:number|null}[]>
  connect(input: PanelConnectInput): Promise<void>
  stop(): Promise<void>
  getLocalStream?(): LocalStreamStatus
  setLocalStream?(options: { enabled: boolean; port?: number }): Promise<LocalStreamStatus>
  getDebugAccess?(): DebugAccessStatus
  setDebugAccess?(options: { enabled: boolean; ttlMinutes?: number }): Promise<DebugAccessStatus>
  getSavedWifi?(): SavedWifiMeta | null
  clearSavedWifi?(): Promise<void>
}
export type PanelProgress = 'idle'|'scanning'|'connecting'|'keychain'|'ap-prepare'|'wifi-switch'|'arming'|'pair-request'|'pairing'|'entering'|'wifi'|'rtmp'|'starting'|'waiting'|'connected'|'stopping'|'error'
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
  tracking?: TrackingState | null
  rotationSpeedDegPerSec?: number
  steerCurve?: GimbalSteerCurve
  privacyPaused?: boolean
}
export interface PanelTelemetry { dbfs?: number | null; attitude?: PanelAttitude | null; device?: PanelDeviceTelemetry | null }
export type PanelDeviceControlRequest =
  | { scope: 'gimbal'; input: GimbalSettingsInput }
  | { scope: 'gimbal'; action: 'stop_gimbal'; stopTracking?: boolean }
  | { scope: 'gimbal'; path: GimbalPathInput }
  | { scope: 'gimbal'; joystick: { x: number; y: number } }
  | { scope: 'camera'; input: CameraControlInput }
  | { scope: 'tracking'; input: TrackSubjectInput }
  | { scope: 'privacy'; paused: boolean }
export type PanelDeviceControlHandler = (req: PanelDeviceControlRequest, signal: AbortSignal) => Promise<ControlCommandResult>

const startingStages: readonly PanelProgress[] = ['connecting','keychain','ap-prepare','wifi-switch','arming','pair-request','pairing','entering','wifi','rtmp','starting','waiting']
const cameraId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const connectionPaths = new Set(['/api/interfaces','/api/wifi-networks','/api/scan','/api/connect','/api/stop','/api/diagnostics','/api/diagnostics/clear','/api/local-stream','/api/debug-access','/api/saved-wifi','/api/device-control'])
type Audience = 'public' | 'main' | 'debug' | 'paired'
const debugPaths = new Set(['/api/device-control','/api/stop','/api/diagnostics'])
const pairedPaths = new Set(['/api/interfaces','/api/scan','/api/connect','/api/stop','/api/device-control'])
const debugActions = new Set<UiAction>([
  'emergencyStop', 'stopWatch', 'center', 'interrupt', 'toggleLayout', 'togglePreview',
  'nudgeLeft', 'nudgeRight', 'nudgeUp', 'nudgeDown',
  'steerLeft', 'steerRight', 'steerUp', 'steerDown', 'steerStop', 'selfie',
])

function debugSummary({enabled, expiresAt, ttlMinutes}: DebugAccessStatus) {
  return {enabled, expiresAt, ttlMinutes}
}
function savedWifiSummary(saved?:SavedWifiMeta|null) {
  if (!saved) return null
  if (saved.legacy) return {ssid:'', hasPassword:false, savedAt:'', legacy:true}
  return {ssid:saved.ssid, hasPassword:saved.hasPassword, savedAt:saved.savedAt}
}

const allowedIsoValues: readonly CameraIso[] = ['auto', 50, 100, 200, 400, 800, 1600, 3200, 6400]
// Project only values rendered by the panel. Never forward raw parameter bytes or host extensions.
function panelCameraParams(raw: CameraParamsSnapshot): CameraParamsSnapshot {
  const out: CameraParamsSnapshot = {}
  if (typeof raw.zoom === 'number' && raw.zoom >= 1 && raw.zoom <= 4) out.zoom = raw.zoom
  if (raw.exposureMode === 'auto' || raw.exposureMode === 'manual') out.exposureMode = raw.exposureMode
  if (typeof raw.ev === 'number' && raw.ev >= -3 && raw.ev <= 3) out.ev = raw.ev
  if (raw.whiteBalance === 'auto' || (typeof raw.whiteBalance === 'number' && raw.whiteBalance >= 2000 && raw.whiteBalance <= 10000)) out.whiteBalance = raw.whiteBalance
  if (raw.focusMode === 'single' || raw.focusMode === 'continuous') out.focusMode = raw.focusMode
  if (typeof raw.productShowcase === 'boolean') out.productShowcase = raw.productShowcase
  if (typeof raw.aeLock === 'boolean') out.aeLock = raw.aeLock
  if (typeof raw.shutterSpeed === 'string' && Object.hasOwn(shutterSpeedValueMap, raw.shutterSpeed)) out.shutterSpeed = raw.shutterSpeed
  if (raw.iso != null && allowedIsoValues.includes(raw.iso)) out.iso = raw.iso
  if (typeof raw.isoMax === 'number' && Object.hasOwn(isoMaxCodeMap, raw.isoMax)) out.isoMax = raw.isoMax
  if (typeof raw.antiFlicker === 'string' && Object.hasOwn(antiFlickerCodeMap, raw.antiFlicker)) out.antiFlicker = raw.antiFlicker
  if (Array.isArray(raw.hardwareSyncedKeys)) {
    out.hardwareSyncedKeys = Object.keys(out).filter(key => raw.hardwareSyncedKeys!.includes(key))
  }
  return out
}

function panelSettings(raw: Pick<PanelDeviceTelemetry, 'cameraParams'|'steerCurve'|'rotationSpeedDegPerSec'|'privacyPaused'>) {
  return {
    ...(raw.cameraParams ? {cameraParams: panelCameraParams(raw.cameraParams)} : {}),
    ...(raw.steerCurve === 'linear' || raw.steerCurve === 'progressive' ? {steerCurve: raw.steerCurve} : {}),
    ...(typeof raw.rotationSpeedDegPerSec === 'number' && Number.isFinite(raw.rotationSpeedDegPerSec)
      ? { rotationSpeedDegPerSec: Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond, raw.rotationSpeedDegPerSec)) }
      : {}),
    ...(typeof raw.privacyPaused === 'boolean' ? {privacyPaused: raw.privacyPaused} : {}),
  }
}
function parseDeviceControlPayload(data: Record<string, unknown>): PanelDeviceControlRequest | null {
  const scope = data.scope
  if (scope === 'gimbal') {
    const keys = Object.keys(data)
    if (data.action === 'stop_gimbal') {
      if (keys.some(k => !['epoch', 'scope', 'action', 'stopTracking', 'steerOrder'].includes(k))) return null
      if (data.stopTracking !== undefined && typeof data.stopTracking !== 'boolean') return null
      return { scope: 'gimbal', action: 'stop_gimbal', ...(data.stopTracking !== undefined ? { stopTracking: data.stopTracking } : {}) }
    }
    if (data.path !== undefined) {
      if (keys.some(k => !['epoch', 'scope', 'path'].includes(k))) return null
      const p = data.path as Record<string, unknown>
      if (!p || typeof p !== 'object' || Array.isArray(p)) return null
      if (Object.keys(p).some(k => !['presets', 'dwellMs', 'loops', 'speedDegPerSec'].includes(k))) return null
      if (!Array.isArray(p.presets) || p.presets.length < 2 || p.presets.length > 6 ||
          p.presets.some(s => !['A', 'B', 'C'].includes(String(s)))) return null
      const out: GimbalPathInput = { presets: p.presets as PresetSlot[] }
      if (p.dwellMs !== undefined) {
        if (typeof p.dwellMs !== 'number' || !Number.isFinite(p.dwellMs) || p.dwellMs < 0 || p.dwellMs > 10000) return null
        out.dwellMs = Math.round(p.dwellMs)
      }
      if (p.loops !== undefined) {
        if (typeof p.loops !== 'number' || !Number.isInteger(p.loops) || p.loops < 1 || p.loops > 5) return null
        out.loops = p.loops
      }
      if (p.speedDegPerSec !== undefined) {
        if (typeof p.speedDegPerSec !== 'number' || !Number.isFinite(p.speedDegPerSec) ||
            p.speedDegPerSec < motionLimits.minDegreesPerSecond || p.speedDegPerSec > motionLimits.maxDegreesPerSecond) return null
        out.speedDegPerSec = Math.round(p.speedDegPerSec * 10) / 10
      }
      return { scope: 'gimbal', path: out }
    }
    if (data.joystick !== undefined) {
      if (keys.some(k => !['epoch', 'scope', 'joystick', 'steerOrder'].includes(k))) return null
      const j = data.joystick as Record<string, unknown>
      if (!j || typeof j !== 'object' || Array.isArray(j)) return null
      if (Object.keys(j).some(k => k !== 'x' && k !== 'y')) return null
      if (typeof j.x !== 'number' || typeof j.y !== 'number' || !Number.isFinite(j.x) || !Number.isFinite(j.y) ||
          j.x < -1 || j.x > 1 || j.y < -1 || j.y > 1) return null
      return { scope: 'gimbal', joystick: { x: j.x, y: j.y } }
    }
    if (keys.some(k => !['epoch', 'scope', 'mode', 'speed', 'preset', 'rotationSpeedDegPerSec', 'steerCurve'].includes(k))) return null
    const input: GimbalSettingsInput = {}
    if (data.mode !== undefined) {
      if (!['follow', 'tilt_locked', 'fpv', 'lock'].includes(String(data.mode))) return null
      input.mode = data.mode as GimbalWorkModeRequest
    }
    if (data.speed !== undefined) {
      if (!['slow', 'default', 'fast'].includes(String(data.speed))) return null
      input.speed = data.speed as GimbalSpeed
    }
    if (data.rotationSpeedDegPerSec !== undefined) {
      if (typeof data.rotationSpeedDegPerSec !== 'number' || !Number.isFinite(data.rotationSpeedDegPerSec) ||
          data.rotationSpeedDegPerSec < motionLimits.minDegreesPerSecond ||
          data.rotationSpeedDegPerSec > motionLimits.maxDegreesPerSecond) return null
      input.rotationSpeedDegPerSec = Math.round(data.rotationSpeedDegPerSec * 10) / 10
    }
    if (data.steerCurve !== undefined) {
      if (data.steerCurve !== 'linear' && data.steerCurve !== 'progressive') return null
      input.steerCurve = data.steerCurve
    }
    if (data.preset !== undefined) {
      const p = data.preset as Record<string, unknown>
      if (!p || typeof p !== 'object' || Array.isArray(p)) return null
      if (Object.keys(p).some(k => k !== 'action' && k !== 'slot')) return null
      if (!['save', 'goto', 'clear'].includes(String(p.action)) || !['A', 'B', 'C'].includes(String(p.slot))) return null
      input.preset = { action: p.action as 'save' | 'goto' | 'clear', slot: p.slot as PresetSlot }
    }
    return input.mode || input.speed || input.rotationSpeedDegPerSec !== undefined || input.steerCurve || input.preset
      ? { scope: 'gimbal', input } : null
  }
  if (scope === 'privacy') {
    const keys = Object.keys(data)
    if (keys.some(k => !['epoch', 'scope', 'paused'].includes(k)) || typeof data.paused !== 'boolean') return null
    return { scope: 'privacy', paused: data.paused }
  }
  if (scope === 'camera') {
    const keys = Object.keys(data)
    const allowed = [
      'epoch', 'scope', 'zoom', 'medTele', 'exposureMode', 'shutterSpeed', 'ev', 'iso', 'isoMax',
      'focusMode', 'productShowcase', 'aeLock', 'antiFlicker', 'photoCountdown', 'whiteBalance',
      'color', 'captureMode', 'allowStreamInterrupt', 'syncParams', 'action',
    ]
    if (keys.some(k => !allowed.includes(k))) return null
    const input: CameraControlInput = {}
    if (data.zoom !== undefined) {
      if (typeof data.zoom !== 'number' || !Number.isFinite(data.zoom) || data.zoom < 1 || data.zoom > 4) return null
      input.zoom = data.zoom
    }
    if (data.medTele !== undefined) {
      if (typeof data.medTele !== 'boolean') return null
      input.medTele = data.medTele
    }
    if (data.focusMode !== undefined) {
      if (!Object.hasOwn(focusModeCodeMap, String(data.focusMode))) return null
      input.focusMode = data.focusMode as CameraFocusMode
    }
    if (data.productShowcase !== undefined) {
      if (typeof data.productShowcase !== 'boolean') return null
      input.productShowcase = data.productShowcase
    }
    if (data.exposureMode !== undefined) {
      if (data.exposureMode !== 'auto' && data.exposureMode !== 'manual') return null
      input.exposureMode = data.exposureMode as CameraExposureMode
    }
    if (data.shutterSpeed !== undefined) {
      if (typeof data.shutterSpeed !== 'string' || !Object.hasOwn(shutterSpeedValueMap, data.shutterSpeed)) return null
      input.shutterSpeed = data.shutterSpeed as CameraShutterSpeed
    }
    if (data.ev !== undefined) {
      if (typeof data.ev !== 'number' || !Number.isFinite(data.ev) || data.ev < -3 || data.ev > 3) return null
      input.ev = data.ev
    }
    if (data.iso !== undefined) {
      if (!allowedIsoValues.includes(data.iso as CameraIso)) return null
      input.iso = data.iso as CameraIso
    }
    if (data.isoMax !== undefined) {
      if (typeof data.isoMax !== 'number' || !Object.hasOwn(isoMaxCodeMap, data.isoMax)) return null
      input.isoMax = data.isoMax as CameraIsoMax
    }
    if (data.aeLock !== undefined) {
      if (typeof data.aeLock !== 'boolean') return null
      input.aeLock = data.aeLock
    }
    if (data.antiFlicker !== undefined) {
      if (!Object.hasOwn(antiFlickerCodeMap, String(data.antiFlicker))) return null
      input.antiFlicker = data.antiFlicker as CameraAntiFlicker
    }
    if (data.photoCountdown !== undefined) {
      if (typeof data.photoCountdown !== 'number' || !photoCountdownValues.includes(data.photoCountdown as CameraPhotoCountdown)) return null
      input.photoCountdown = data.photoCountdown as CameraPhotoCountdown
    }
    if (data.whiteBalance !== undefined) {
      if (data.whiteBalance === 'auto') input.whiteBalance = 'auto'
      else if (typeof data.whiteBalance === 'number' && Number.isFinite(data.whiteBalance) &&
               data.whiteBalance >= 2000 && data.whiteBalance <= 10000) input.whiteBalance = data.whiteBalance
      else return null
    }
    if (data.color !== undefined) {
      if (!['normal', 'hlg', 'dlog_m'].includes(String(data.color))) return null
      input.color = data.color as CameraColorProfile
    }
    if (data.captureMode !== undefined) {
      if (typeof data.captureMode !== 'string' || !Object.hasOwn(captureModeCodeMap, data.captureMode)) return null
      input.captureMode = data.captureMode as CameraCaptureMode
    }
    if (data.allowStreamInterrupt !== undefined) {
      if (typeof data.allowStreamInterrupt !== 'boolean') return null
      input.allowStreamInterrupt = data.allowStreamInterrupt
    }
    if (data.syncParams !== undefined) {
      if (typeof data.syncParams !== 'boolean') return null
      input.syncParams = data.syncParams
    }
    if (data.action !== undefined) {
      if (!['photo', 'record_start', 'record_stop'].includes(String(data.action))) return null
      input.action = data.action as 'photo' | 'record_start' | 'record_stop'
    }
    const actionKeys = Object.keys(input).filter(k => k !== 'allowStreamInterrupt')
    return actionKeys.length ? { scope: 'camera', input } : null
  }
  if (scope === 'tracking') {
    const keys = Object.keys(data)
    if (keys.some(k => !['epoch', 'scope', 'action', 'centerX', 'centerY', 'width', 'height'].includes(k))) return null
    if (data.action === 'stop' || data.action === 'status') {
      return { scope: 'tracking', input: { action: data.action } }
    }
    if (data.action === 'start') {
      const { centerX, centerY, width, height } = data
      if (typeof centerX !== 'number' || typeof centerY !== 'number' ||
          typeof width !== 'number' || typeof height !== 'number' ||
          ![centerX, centerY, width, height].every(Number.isFinite) ||
          centerX < 0 || centerX > 1 || centerY < 0 || centerY > 1 ||
          width < 0.02 || width > 1 || height < 0.02 || height > 1) return null
      return { scope: 'tracking', input: { action: 'start', centerX, centerY, width, height } }
    }
    return null
  }
  return null
}

function privateAddress(value:unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    validateStreamConfig({receiver:value, ssid:'_', password:'', resolution:'480p'})
    return true
  } catch { return false }
}

function validConnection(data:Record<string,unknown>, candidates:Set<string>): PanelConnectInput|null {
  const keys = ['generation','scanGeneration','deviceId','localAddress','networkMode','autoSwitchWifi','restoreSsid','ssid','password','useKeychainPassword','useSavedWifi','rememberWifi','resolution','bitrateKbps','fps','bitrateAdaptive','copy2Sd','controlRoute','publisher','requireNewPairing','maximumDelayMs']
  const {deviceId,localAddress,networkMode,autoSwitchWifi,restoreSsid,ssid,password,useKeychainPassword,useSavedWifi,rememberWifi,resolution,bitrateKbps,fps,bitrateAdaptive,copy2Sd,controlRoute,publisher,requireNewPairing,maximumDelayMs} = data
  const mode = networkMode === undefined ? 'sta' : networkMode
  const autoSwitch = autoSwitchWifi === true
  if (Object.keys(data).some(k=>!keys.includes(k)) || typeof deviceId!=='string' || !candidates.has(deviceId) ||
      typeof localAddress!=='string' || (mode !== 'sta' && mode !== 'ap') ||
      (autoSwitchWifi!==undefined && typeof autoSwitchWifi!=='boolean') ||
      (restoreSsid!==undefined && (typeof restoreSsid!=='string' || (restoreSsid!=='' && !validWifiSsid(restoreSsid)))) ||
      (autoSwitch && mode !== 'ap') ||
      typeof ssid!=='string' || typeof password!=='string' ||
      (useKeychainPassword!==undefined && typeof useKeychainPassword!=='boolean') ||
      (useSavedWifi!==undefined && typeof useSavedWifi!=='boolean') ||
      (rememberWifi!==undefined && typeof rememberWifi!=='boolean') ||
      (bitrateAdaptive!==undefined && typeof bitrateAdaptive!=='boolean') ||
      (copy2Sd!==undefined && typeof copy2Sd!=='boolean') ||
      (mode === 'ap' && (useKeychainPassword===true || useSavedWifi===true || rememberWifi===true || bitrateAdaptive===true || copy2Sd===true || ssid!=='' || password!=='')) ||
      (mode === 'sta' && useKeychainPassword===true && useSavedWifi===true) ||
      (mode === 'sta' && useKeychainPassword===true && (password!=='' || !validWifiSsid(ssid))) ||
      (mode === 'sta' && useSavedWifi===true && (password!=='' || !validWifiSsid(ssid))) ||
      (resolution!=='480p' && resolution!=='720p' && resolution!=='1080p') ||
      (bitrateKbps!==undefined && !validBitrateKbps(bitrateKbps)) ||
      (fps!==undefined && fps!==25 && fps!==30) ||
      (controlRoute!=='ble' && controlRoute!=='sta') ||
      (publisher!==undefined && (!privateAddress(publisher) || (localAddress !== '' && publisher === localAddress))) || typeof requireNewPairing!=='boolean' ||
      (maximumDelayMs!==undefined && (typeof maximumDelayMs!=='number' || !Number.isFinite(maximumDelayMs) || maximumDelayMs<1 || maximumDelayMs>60000))) return null
  const receiverToCheck = autoSwitch && localAddress === '' ? '192.168.2.2' : localAddress
  try { validateStreamConfig({receiver:receiverToCheck,networkMode:mode,ssid,password,resolution,
    ...(bitrateKbps===undefined?{}:{bitrateKbps}), ...(fps===undefined?{}:{fps}),
    ...(bitrateAdaptive===undefined?{}:{bitrateAdaptive}), ...(copy2Sd===undefined?{}:{copy2Sd})}) } catch { return null }
  return {deviceId,localAddress,ssid,password,resolution,controlRoute,requireNewPairing,
    ...(bitrateKbps===undefined?{}:{bitrateKbps}),
    ...(fps===undefined?{}:{fps}),
    ...(bitrateAdaptive===undefined?{}:{bitrateAdaptive}),
    ...(copy2Sd===undefined?{}:{copy2Sd}),
    ...(networkMode===undefined?{}:{networkMode:mode}),
    ...(autoSwitchWifi===undefined?{}:{autoSwitchWifi}),
    ...(restoreSsid===undefined?{}:{restoreSsid}),
    ...(useKeychainPassword===undefined?{}:{useKeychainPassword}),
    ...(useSavedWifi===undefined?{}:{useSavedWifi}),
    ...(rememberWifi===undefined?{}:{rememberWifi}),
    ...(publisher===undefined?{}:{publisher}), ...(maximumDelayMs===undefined?{}:{maximumDelayMs})}
}

async function readPost(req:Request, limit:number):Promise<Record<string,unknown>|Response> {
  if (req.method !== 'POST') return response(405)
  if (req.headers.get('X-OpenPocket-Action') !== '1' || req.headers.get('Content-Type')?.split(';')[0] !== 'application/json') return response(415)
  const reader=req.body?.getReader()
  if (!reader) return response(400)
  const bytes=new Uint8Array(limit)
  let size=0
  try {
    while (true) {
      const {value,done}=await reader.read()
      if (done) break
      if (value.length > limit-size) {
        void reader.cancel().catch(()=>{})
        return response(413)
      }
      bytes.set(value,size)
      size+=value.length
    }
    if (req.signal.aborted) return response(403)
    const obj:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)))
    return obj && typeof obj==='object' && !Array.isArray(obj) ? obj as Record<string,unknown> : response(400)
  } catch { return response(400) }
  finally { bytes.fill(0); reader.releaseLock() }
}

const actions: ReadonlySet<UiAction> = new Set([
  'emergencyStop', 'mute', 'startWatch', 'stopWatch', 'center', 'interrupt', 'toggleLayout', 'togglePreview', 'togglePrivacy',
  'nudgeLeft', 'nudgeRight', 'nudgeUp', 'nudgeDown',
  'steerLeft', 'steerRight', 'steerUp', 'steerDown', 'steerStop', 'selfie',
  'profile480', 'profile720',
])
const assetFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']], ['/panel.css', ['panel.css', 'text/css; charset=utf-8']],
  ['/panel.mjs', ['panel.mjs', 'text/javascript; charset=utf-8']],
])
const baseHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' dsh-app://app http://127.0.0.1:* http://localhost:*",
}

function response(status: number, body: BodyInit | null = null, type = 'text/plain; charset=utf-8') {
  return new Response(body, { status, headers: { ...baseHeaders, 'Content-Type': type } })
}

function json(value: unknown, status=200) {
  return response(status, JSON.stringify(value), 'application/json')
}

function initialView(): ViewState {
  return { muted: false, watching: false, layout: 'embodied', previewVisible: true, privacyPaused: false, subtitle: '',
    expressionImage: null, cardImage: null, previewId: null, ble: 'disconnected', sta: 'disconnected',
    rtmp: 'stopped', dsh: 'disconnected', model: 'unknown', activeInputs: [], inputMode: 'camera_mic', profile: '480p' }
}

/** One display for one mounted conversation. Creating it opens no listener or device. */
export function createPocketPanel(options: PanelOptions = {}) {
  const diagnostics = options.diagnostics ?? createDiagnosticLog()
  let view = initialView()
  let epoch = 0, revision = 0, artVersion = 0, previewVersion = 0, previewGeneration = 0
  let closed = false, halted = false
  let sessionScope: 'bound'|'shared' = 'bound', handedOff = false
  let preview: Uint8Array | undefined
  let queuedPreview: Uint8Array | undefined
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  // A live preview is a latest-frame mailbox, independent of the meter refresh rate.
  const previewInterval = 1000 / 30
  let nextPreviewAt = -Infinity
  const input = new Set<(action: UiAction) => void>()
  const viewers = new Set<{ push(): void; end(): void }>()
  const previewStreams = new Set<{ push(jpeg: Uint8Array): void; end(): void }>()
  const assets = new Map<string, string>()
  const encoder = new TextEncoder()
  let connection:PanelConnectionController|undefined
  let generation=0, scanGeneration=0, stage:PanelProgress='idle', connecting=false
  // Closing a runtime also revokes media access. Keep the outcome distinct from
  // that privacy barrier, including for viewers which join after shutdown.
  let streamOutcome: 'stopped' | 'interrupted' | 'unconfirmed' | undefined
  let directPreview = false
  const steerOrders = new Map<string,number>()
  // Optional for older clients. These numbers order concurrent POSTs from one
  // page only. They carry no authority and never delay or suppress a brake.
  function acceptSteerOrder(raw: unknown, audience: Audience, stop: boolean) {
    if (raw === undefined) return true
    if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== 'string' ||
        !/^[a-z0-9]{1,12}$/.test(raw[0]) || !Number.isSafeInteger(raw[1]) || raw[1] < 1) return false
    const page = audience + '/' + raw[0]
    if ((steerOrders.get(page) ?? 0) >= raw[1]) return stop
    steerOrders.delete(page)
    steerOrders.set(page,raw[1])
    if (steerOrders.size > 32) steerOrders.delete(steerOrders.keys().next().value!)
    return true
  }
  let connectionError:StartupError|undefined
  type ConnectionListener=(stage:PanelProgress,error?:PublicDiagnostic)=>void
  const connectionListeners=new Set<ConnectionListener>()
  let stopping:Promise<void>|undefined
  let publisherSelection:{receiver:string; detected?:string}|undefined
  const candidates=new Set<string>()
  let liveCandidates:{id:string;name:string;rssi:number|null}[]=[]
  let dbfs:number|null=null, attitude:PanelAttitude|null=null, device:PanelDeviceTelemetry|null=null
  let deviceControl:PanelDeviceControlHandler|undefined
  let localStream:LocalStreamStatus|undefined
  let debugAccess:DebugAccessStatus|undefined
  let savedWifi:SavedWifiMeta|null|undefined
  let wifiSaveWarning = false, wifiRestoreWarning = false
  let capabilities: PanelCapabilities | undefined
  let telemetryTimer:ReturnType<typeof setTimeout>|undefined
  let diagTimer:ReturnType<typeof setTimeout>|undefined
  const offDiagnostics = diagnostics.onRecord(() => {
    if (closed || diagTimer) return
    diagTimer = setTimeout(() => { diagTimer = undefined; if (!closed) changed() }, 120)
  })

  function resetTelemetry() {
    clearTimeout(telemetryTimer)
    telemetryTimer=undefined
    dbfs=null; attitude=null; device=null
  }
  function progress(next:PanelProgress) {
    if (closed || stage===next) return
    stage=next
    if (next==='idle' || next==='stopping' || next==='error') {
      publisherSelection=undefined
      resetTelemetry()
    }
    connectionChanged()
  }
  function connectionChanged() {
    for (const listener of connectionListeners) {
      try { listener(stage,connectionError && publicDiagnostic(connectionError,'START_FAILED')) }
      catch { /* Diagnostic observers cannot interrupt the operation. */ }
    }
    changed()
  }
  function invalidate() {
    generation++
    connectionError=undefined
    connecting=false
    publisherSelection=undefined
  }
  function clearScan() {
    scanGeneration=generation
    candidates.clear()
    liveCandidates=[]
  }
  function stopController():Promise<void> {
    if (stopping) return stopping
    const owner=connection
    if (!owner) return Promise.resolve()
    const hadStream = stage === 'connected' || view.rtmp === 'streaming'
    invalidate()
    const current=generation
    progress('stopping')
    const work=(async()=>{await owner.stop()})().then(()=>{
      if (generation!==current) return
      if (hadStream) streamOutcome = 'stopped'
      progress('idle')
    },error=>{
      const failure=startupFailure(error,'STREAM_STOP')
      if (generation===current) {
        if (hadStream) streamOutcome = 'unconfirmed'
        showConnectionFailure(failure)
      }
      throw failure
    })
    stopping=work.finally(()=>{stopping=undefined})
    return stopping
  }

  function snapshot(): ViewState {
    return { ...view, activeInputs: [...view.activeInputs] }
  }

  function clientState(audience:Audience) {
    // Platform resource IDs and host-only extension properties never enter the browser.
    const local = audience === 'main', configure = local || audience === 'paired'
    const stream = local ? (localStream ?? connection?.getLocalStream?.()) : undefined
    const features = configure && capabilities ? panelCapabilities(capabilities,local) : undefined
    const debug = features?.debugAccess ? (debugAccess ?? connection?.getDebugAccess?.()) : undefined
    const savedWifiSupported = features?.wifiStore
    const saved = savedWifiSupported ? (savedWifi !== undefined ? savedWifi : connection?.getSavedWifi?.() ?? null) : undefined
    const conversation = local || audience === 'public'
    return { epoch, revision, ...(conversation ? {artVersion} : {}), previewVersion, previewGeneration,
      hasPreview: !!preview, interactive: input.size > 0 && !halted,
      audience, sessionScope, handedOff,
      ...(local || audience === 'debug' ? {release:{version,buildId}} : {}),
      ...(local || audience === 'debug' ? { diagnostics: diagnostics.meta() } : {}),
      ...(stream ? { localStream: stream } : {}),
      ...(debug ? { debugAccess: debugSummary(debug) } : {}),
      ...(savedWifiSupported ? { savedWifi:savedWifiSummary(saved) } : {}),
      ...(local && wifiSaveWarning ? {wifiSaveWarning:true} : {}),
      ...(features?.wifiAutoSwitch && wifiRestoreWarning ? {wifiRestoreWarning:true} : {}),
      connection:{available:!!features?.bridgeReady,stage,generation,scanGeneration,
        ...(features ? {capabilities:features} : {}),
        ...(configure && stage === 'scanning' && liveCandidates.length ? {candidates: liveCandidates} : {}),
        ...(configure && connectionError ? {error:publicDiagnostic(connectionError,'START_FAILED')} : {}),
        ...(configure && publisherSelection?.detected ? {detectedPublisher:publisherSelection.detected} : {})},
      telemetry:{dbfs,attitude,...(device ? {device} : {})},
      view: { layout: view.layout, muted: view.muted, watching: view.watching, previewVisible: view.previewVisible,
        privacyPaused: view.privacyPaused === true,
        ...(streamOutcome ? {streamOutcome} : {}),
        ...(directPreview ? {directPreview:true} : {}),
        gimbalNotice:view.gimbalNotice,
        ...(conversation ? {subtitle:view.subtitle, hasExpression:!!view.expressionImage, hasCard:!!view.cardImage} : {}),
        ble: view.ble, sta: view.sta ?? 'disconnected', rtmp: view.rtmp, dsh: view.dsh, model: view.model,
        activeInputs: [...view.activeInputs], inputMode: view.inputMode ??
          (view.activeInputs.length === 2 ? 'both' : view.activeInputs[0] ?? 'camera_mic'), profile: view.profile ?? '480p' } }
  }

  function changed() {
    revision++
    for (const viewer of [...viewers]) viewer.push()
  }
  function resetPreview() {
    clearTimeout(previewTimer)
    previewTimer = queuedPreview = undefined
    preview = undefined
    previewVersion++
    // Privacy can be paused and resumed between two coalesced SSE snapshots.
    // Invalidate earlier image requests without rotating the control epoch.
    previewGeneration++
    nextPreviewAt = -Infinity
    for (const consumer of [...previewStreams]) consumer.end()
  }
  function publishPreview() {
    clearTimeout(previewTimer)
    previewTimer = undefined
    if (closed || !queuedPreview || view.privacyPaused || view.rtmp !== 'streaming') {
      queuedPreview = undefined
      return
    }
    preview = queuedPreview
    queuedPreview = undefined
    // Preserve phase on coarse timers. After a longer gap, start a fresh period
    // so paired arrivals do not alternate between 17 ms and 50 ms on screen.
    const now = performance.now()
    if (now - nextPreviewAt > previewInterval / 2) nextPreviewAt = now
    nextPreviewAt += previewInterval
    previewVersion++
    // A frame notification carries current telemetry as well.
    clearTimeout(telemetryTimer)
    telemetryTimer = undefined
    changed()
  }
  const display: HardwareBridge['display'] = {
    update(next) {
      if (closed) return
      if (next.rtmp === 'streaming') streamOutcome = undefined
      else if (next.rtmp === 'stopped' && view.rtmp === 'streaming' && stage !== 'stopping') {
        streamOutcome = connection ? 'interrupted' : 'stopped'
      }
      if (next.privacyPaused && !view.privacyPaused) resetPreview()
      if (next.previewId !== view.previewId || next.rtmp === 'stopped' && view.rtmp !== 'stopped') {
        resetPreview()
        epoch++
      }
      if (next.expressionImage !== view.expressionImage || next.cardImage !== view.cardImage) artVersion++
      view = { ...next, activeInputs: [...next.activeInputs] }
      changed()
    },
    onAction(fn) {
      if (closed) throw new Error('Panel closed.')
      if (!input.size) { epoch++; halted = false }
      input.add(fn)
      changed()
      return () => { if (input.delete(fn)) { if (!input.size) epoch++; changed() } }
    },
  }

  function dispatch(action: UiAction, expectedEpoch = epoch) {
    if (closed || !actions.has(action)) throw new Error('Unknown or closed panel action.')
    const presentation = action === 'toggleLayout' || action === 'togglePreview'
    if (presentation && (!input.size || halted)) {
      if (action === 'toggleLayout') view.layout = view.layout === 'embodied' ? 'viewfinder' : 'embodied'
      else view.previewVisible = !view.previewVisible
      changed()
      return
    }
    if (action === 'emergencyStop') {
      // Synchronous delivery bypasses in-flight ordinary requests. Invalidate their generation first.
      halted = true
      epoch++
      changed()
    } else if (halted || !input.size || expectedEpoch !== epoch) {
      throw new Error('Inactive or superseded control session.')
    }
    for (const fn of [...input]) fn(action)
  }

  function previewStream(signal: AbortSignal) {
    if (previewStreams.size >= 16) return response(429)
    let cleanup = () => {}
    let requestFrame = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let pending: Uint8Array | undefined = preview
        let ended = false
        // Only hand off a frame to a waiting reader. close() drains an internal
        // stream queue, so keep the sole pending frame here where pause can drop it.
        let waiting = false
        const flush = () => {
          if (ended || !pending || !waiting) return
          waiting = false
          const frame = pending
          pending = undefined
          const head = encoder.encode(
            `--openpocket-preview\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.byteLength}\r\n\r\n`,
          )
          const chunk = new Uint8Array(head.byteLength + frame.byteLength + 2)
          chunk.set(head, 0)
          chunk.set(frame, head.byteLength)
          chunk[head.byteLength + frame.byteLength] = 13
          chunk[head.byteLength + frame.byteLength + 1] = 10
          try { controller.enqueue(chunk) } catch { cleanup() }
        }
        requestFrame = () => { waiting = true; flush() }
        const consumer = {
          push(jpeg: Uint8Array) {
            if (ended) return
            pending = jpeg
            flush()
          },
          end() {
            if (ended) return
            cleanup()
            try { controller.close() } catch {}
          },
        }
        cleanup = () => {
          ended = true
          pending = undefined
          previewStreams.delete(consumer)
          signal.removeEventListener('abort', consumer.end)
        }
        previewStreams.add(consumer)
        if (signal.aborted) consumer.end()
        else signal.addEventListener('abort', consumer.end, { once: true })
      },
      pull() { requestFrame() },
      cancel() { cleanup() },
    }, { highWaterMark: 0 })
    const res = response(200, stream, 'multipart/x-mixed-replace; boundary=openpocket-preview')
    res.headers.set('X-OpenPocket-Preview-Epoch', String(epoch))
    res.headers.set('X-OpenPocket-Preview-Generation', String(previewGeneration))
    return res
  }

  function events(signal: AbortSignal, audience:Audience) {
    if (viewers.size >= 16) return response(429)
    let cleanup = () => {}
    let flush = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let pending = true, ended = false
        flush = () => {
          if (!ended && pending && (controller.desiredSize ?? 0) > 0) {
            pending = false
            try { controller.enqueue(encoder.encode('event: view\ndata: ' + JSON.stringify(clientState(audience)) + '\n\n')) }
            catch { cleanup() }
          }
        }
        const viewer = {
          push() { pending = true; flush() },
          end() { if (!ended) { cleanup(); try { controller.close() } catch {} } },
        }
        cleanup = () => { ended = true; viewers.delete(viewer); signal.removeEventListener('abort', viewer.end) }
        viewers.add(viewer)
        if (signal.aborted) viewer.end()
        else { signal.addEventListener('abort', viewer.end, { once: true }); flush() }
      },
      pull() { flush() },
      cancel() { cleanup() },
    })
    return response(200, stream, 'text/event-stream; charset=utf-8')
  }

  async function routeConnection(path:string, req:Request, audience:Audience) {
    const features=capabilities
    if ((path==='/api/debug-access' && !features?.debugAccess) ||
        (path==='/api/saved-wifi' && !features?.wifiStore) ||
        (path==='/api/wifi-networks' && !features?.wifiPicker)) return response(404)
    if (path==='/api/diagnostics') {
      if (req.method!=='GET') return response(405)
      return json(diagnostics.snapshot())
    }
    if (path==='/api/diagnostics/clear') {
      const data=await readPost(req,64)
      if (data instanceof Response) return data
      if (Object.keys(data).length) return response(400)
      try { await diagnostics.clear() } catch { return response(500) }
      return response(204)
    }
    if (path==='/api/device-control') {
      const data=await readPost(req,512)
      if (data instanceof Response) return data
      const handler = deviceControl
      if (halted || !handler || !Number.isSafeInteger(data.epoch) || data.epoch !== epoch) {
        return json({ message: '控制会话未就绪或已切换。' }, 409)
      }
      const parsed = parseDeviceControlPayload(data)
      if (!parsed) return json({ message: '设备控制参数无效。' }, 400)
      if (parsed.scope === 'gimbal' && ('joystick' in parsed || 'action' in parsed)) {
        const stop = 'action' in parsed || (parsed.joystick.x === 0 && parsed.joystick.y === 0)
        if (!acceptSteerOrder(data.steerOrder,audience,stop)) return response(409)
      }
      if (audience === 'debug' && (
        parsed.scope === 'privacy' && !parsed.paused ||
        parsed.scope === 'camera' && (parsed.input.action || parsed.input.allowStreamInterrupt || parsed.input.captureMode)
      )) return response(403)
      try {
        const result = await handler(parsed, req.signal)
        return json({ ok: true, applied: result.applied, status: panelSettings(result.status) })
      } catch (error) {
        return json({ message: audience === 'main' && error instanceof Error ? error.message : '设备控制未获相机确认。' }, 503)
      }
    }
    const owner=connection, before=generation
    if (!owner) return response(503)
    if (path==='/api/local-stream') {
      if (req.method==='GET') {
        const current = localStream ?? owner.getLocalStream?.()
        return current ? json(current) : response(404)
      }
      const data=await readPost(req,512)
      if (data instanceof Response) return data
      if (closed || owner !== connection || before !== generation) return response(409)
      if (!owner.setLocalStream) return response(404)
      if (Object.keys(data).some(k => k !== 'enabled' && k !== 'port') || typeof data.enabled !== 'boolean') {
        return json({ message: '本机流参数无效。' }, 400)
      }
      let port: number | undefined
      if (data.port !== undefined) {
        if (typeof data.port !== 'number' || !Number.isInteger(data.port) || (data.port !== 0 && (data.port < 1024 || data.port > 65535))) {
          return json({ message: '端口需为 1024–65535 的整数。' }, 400)
        }
        port = data.port
      }
      try {
        const updated = await owner.setLocalStream({ enabled: data.enabled, ...(port !== undefined ? { port } : {}) })
        if (closed || owner !== connection || before !== generation) return response(409)
        localStream = owner.getLocalStream?.() ?? updated
        changed()
        return json(localStream)
      } catch (error) {
        return json({ message: error instanceof Error ? error.message : '本机音视频流切换失败。' }, 400)
      }
    }
    if (path==='/api/debug-access') {
      if (req.method==='GET') {
        const current = debugAccess ?? owner.getDebugAccess?.()
        return current ? json(debugSummary(current)) : response(404)
      }
      const data=await readPost(req,256)
      if (data instanceof Response) return data
      if (!owner.setDebugAccess) return response(404)
      if (Object.keys(data).some(k => k !== 'enabled' && k !== 'ttlMinutes') || typeof data.enabled !== 'boolean') {
        return json({ message: '本机调试参数无效。' }, 400)
      }
      let ttlMinutes: number | undefined
      if (data.ttlMinutes !== undefined) {
        if (typeof data.ttlMinutes !== 'number' || !Number.isInteger(data.ttlMinutes) || data.ttlMinutes < 1 || data.ttlMinutes > 120) {
          return json({ message: '调试有效时长需为 1–120 分钟的整数。' }, 400)
        }
        ttlMinutes = data.ttlMinutes
      }
      try {
        const updated = await owner.setDebugAccess({ enabled: data.enabled, ...(ttlMinutes !== undefined ? { ttlMinutes } : {}) })
        if (closed || owner !== connection) return response(409)
        debugAccess = owner.getDebugAccess?.() ?? updated
        changed()
        return json(debugSummary(debugAccess))
      } catch {
        return json({ message: '本机调试开关切换失败，请检查本机存储权限。' }, 400)
      }
    }
    if (path==='/api/saved-wifi') {
      if (req.method==='GET') {
        if (savedWifi === undefined && !owner.getSavedWifi) return response(404)
        const current = savedWifi !== undefined ? savedWifi : owner.getSavedWifi?.() ?? null
        return json({ savedWifi: savedWifiSummary(current) })
      }
      const data=await readPost(req,64)
      if (data instanceof Response) return data
      if (!owner.clearSavedWifi) return response(404)
      if (Object.keys(data).length !== 1 || data.action !== 'clear') return json({ message: '已保存 Wi-Fi 操作参数无效。' }, 400)
      try {
        await owner.clearSavedWifi()
        if (closed || owner!==connection) return response(409)
        savedWifi = null
        changed()
        return json({ savedWifi: null })
      } catch {
        return json({ message: '清除已保存 Wi-Fi 失败。' }, 500)
      }
    }
    if (path==='/api/wifi-networks') {
      if (req.method!=='GET') return response(405)
      try {
        const result=await owner.wifiNetworks?.() ?? []
        if (closed || owner!==connection) return response(409)
        const picker: PanelWifiPicker = 'networks' in result ? result : {networks:result,security:'unknown',currentHidden:false}
        const rows=pickerNetworks(picker.networks)
        const res=json(rows)
        res.headers.set('X-OpenPocket-Wifi-Security',picker.security==='wpa2' || picker.security==='wpa3' ? picker.security : 'unknown')
        res.headers.set('X-OpenPocket-Wifi-Current-Hidden',picker.currentHidden===true ? '1' : '0')
        res.headers.set('X-OpenPocket-Keychain-Available',features?.wifiLookup && picker.keychainAvailable!==false ? '1' : '0')
        res.headers.set('X-OpenPocket-Auto-Wifi-Available',features?.wifiAutoSwitch && picker.autoWifiAvailable!==false ? '1' : '0')
        return res
      } catch { return response(503) }
    }
    if (path==='/api/interfaces') {
      if (req.method!=='GET') return response(405)
      try {
        const rows=await owner.interfaces()
        return json(rows.filter(row=>privateAddress(row.address)).slice(0,128)
          .map(row=>({name:audience==='paired'?'本机':String(row.name).slice(0,100),address:row.address})))
      } catch { return response(503) }
    }
    const data=await readPost(req,path==='/api/connect' ? 2048 : 256)
    if (data instanceof Response) return data
    if (closed || owner!==connection) return response(409)
    if (path==='/api/stop') {
      if (Object.keys(data).length) return response(400)
      try { await stopController(); return response(204) }
      catch (error) { return json(publicDiagnostic(error,'STREAM_STOP'),503) }
    }
    if (!features?.bridgeReady) return json(publicDiagnostic(null,'HELPER_START'),503)
    const canConnectWhileScanning = path === '/api/connect' && stage === 'scanning' && candidates.size > 0
    if (stopping || connecting || before!==generation || data.generation!==generation ||
        (!['idle','error'].includes(stage) && !canConnectWhileScanning)) return response(409)
    if (path==='/api/scan') {
      if (Object.keys(data).length!==1) return response(400)
      invalidate()
      clearScan()
      const current=generation
      progress('scanning')
      try {
        const rows=await owner.scan()
        if (generation!==current || closed) return response(409)
        const found=rows.filter(r=>cameraId.test(r.id) && typeof r.name==='string').slice(0,128)
          .map(({id,name,rssi})=>({id,name:name.slice(0,128),rssi:typeof rssi==='number' && Number.isFinite(rssi) ? rssi : null}))
        for (const row of found) candidates.add(row.id)
        progress('idle')
        return json({generation,scanGeneration,candidates:found})
      } catch (error) {
        if (generation!==current || closed) return response(409)
        return connectFailure(error,'BLE_UNAVAILABLE',503)
      }
    }
    if(data.scanGeneration!==undefined && data.scanGeneration!==scanGeneration) return response(409)
    if (audience === 'paired' && (data.autoSwitchWifi || data.restoreSsid || data.useSavedWifi ||
        data.useKeychainPassword || data.rememberWifi)) return response(403)
    const input=validConnection(data,candidates)
    // Only the controller input needs these fields while activation is pending.
    data.ssid='';data.password=''
    if (!input || !allowsConnection(features,input)) return connectFailure(null,'FORM_INVALID',400)
    invalidate()
    const current=generation
    streamOutcome=undefined
    directPreview=input.networkMode==='ap'
    publisherSelection=input.networkMode!=='ap' && !input.publisher ? {receiver:input.localAddress} : undefined
    connecting=true
    progress('connecting')
    try {
      await owner.connect(input)
      if (current!==generation || closed) return response(409)
      progress('connected')
      return response(204)
    } catch (error) {
      if (current!==generation || closed) return response(409)
      return connectFailure(error,'START_FAILED',503)
    } finally {
      input.ssid='';input.password=''
      if (current===generation) connecting=false
    }
  }

  function showConnectionFailure(failure:StartupError) {
    connectionError=failure
    if (stage==='error') connectionChanged()
    else progress('error')
  }
  function connectFailure(error:unknown, fallback:DiagnosticCode, status:number) {
    const failure=startupFailure(error,fallback)
    showConnectionFailure(failure)
    return json(publicDiagnostic(failure,fallback),status)
  }

  async function route(req: Request, audience: Audience): Promise<Response> {
    if (closed) return response(410)
    if (audience === 'debug' && !capabilities?.debugAccess) return response(403)
    const url = new URL(req.url), path = url.pathname
    const local = audience !== 'public'
    const connectionPath = connectionPaths.has(path)
    if (connectionPath || local && path === '/api/action') {
      const originHeader = req.headers.get('Origin')
      const site = req.headers.get('Sec-Fetch-Site')
      const sameOriginPost = req.method !== 'POST' || site === 'same-origin'
      if (!local || url.search || url.hostname!=='127.0.0.1' || url.protocol!=='http:' ||
          (site && site !== 'same-origin' && !(site === 'none' && req.method === 'GET')) ||
          (originHeader ? originHeader !== url.origin : !sameOriginPost)) return response(403)
    }
    if (connectionPath) {
      if (audience === 'debug' && !debugPaths.has(path) || audience === 'paired' && !pairedPaths.has(path)) return response(403)
      return routeConnection(path,req,audience)
    }
    if (path === '/api/action') {
      const event = await readPost(req,256)
      if (event instanceof Response) return event
      if (audience === 'debug' && !debugActions.has(event.action as UiAction)) return response(403)
      const steering = typeof event.action === 'string' && event.action.startsWith('steer')
      if (!actions.has(event.action as UiAction) || !Number.isSafeInteger(event.epoch)
          || Object.keys(event).some(key => key !== 'action' && key !== 'epoch' && !(steering && key === 'steerOrder'))) return response(400)
      if (steering && (event.epoch !== epoch ||
          !acceptSteerOrder(event.steerOrder,audience,event.action === 'steerStop'))) return response(409)
      try {
        dispatch(event.action as UiAction,event.epoch as number)
        if (local && event.action==='emergencyStop' && connection && stage!=='idle') await stopController()
      } catch { return response(409, 'Control session unavailable.') }
      return response(204)
    }
    if (req.method !== 'GET') return response(405)
    if (path === '/api/state') return json(clientState(audience))
    if (path === '/api/events') return events(req.signal,audience)
    if (path === '/api/preview') {
      if (view.privacyPaused || view.rtmp !== 'streaming' || !preview) return response(404)
      // The query is a cache key. An SSE notification can be older than the
      // latest frame by the time this GET reaches the panel.
      const image = response(200, new Uint8Array(preview), 'image/jpeg')
      image.headers.set('X-OpenPocket-Preview-Version', String(previewVersion))
      image.headers.set('X-OpenPocket-Preview-Epoch', String(epoch))
      image.headers.set('X-OpenPocket-Preview-Generation', String(previewGeneration))
      return image
    }
    if (path === '/api/preview-stream') {
      if (view.privacyPaused || view.rtmp !== 'streaming') return response(404)
      const qEpoch = url.searchParams.get('e')
      const qGen = url.searchParams.get('g')
      if ((qEpoch !== null && qEpoch !== String(epoch)) ||
          (qGen !== null && qGen !== String(previewGeneration))) return response(409)
      return previewStream(req.signal)
    }
    if (path === '/api/card' || path === '/api/expression') {
      if (audience === 'debug' || audience === 'paired') return response(403)
      const slot = path === '/api/card' ? 'cardImage' : 'expressionImage'
      const ref = view[slot]
      if (!ref || !options.readImage) return response(404)
      try {
        const image = await options.readImage(ref, req.signal)
        if (closed || req.signal.aborted || view[slot] !== ref || !image || image.bytes.byteLength > 8 * 1024 * 1024
          || !['image/jpeg', 'image/png', 'image/webp'].includes(image.type)) return response(404)
        return response(200, new Uint8Array(image.bytes), image.type)
      } catch { return response(503) }
    }
    const file = assetFiles.get(path)
    if (!file) return response(404)
    const [name, type] = file
    if (!assets.has(name)) {
      const builtin: string = 'node:fs/promises'
      const fs: {readFile(url: URL, encoding: 'utf8'): Promise<string>} = await import(builtin)
      assets.set(name, await fs.readFile(new URL('../web/' + name, import.meta.url), 'utf8'))
    }
    let content = assets.get(name)!
    // Pre-reveal local loopback controls in initial HTML so the page renders in its final layout
    // on first paint without flashing hidden sections after the SSE handshake completes.
    if (path === '/' && audience === 'main' && connection && capabilities?.bridgeReady) {
      const wizardOpen = stage !== 'connected'
      content = content
        .replace('<details id="wizard" class="wizard" open hidden>',
          wizardOpen ? '<details id="wizard" class="wizard" open>' : '<details id="wizard" class="wizard">')
        .replace('<button id="stream-stop" hidden disabled', '<button id="stream-stop" disabled')
        .replace('<details id="diagnostics" class="diagnostics" hidden>', '<details id="diagnostics" class="diagnostics">')
      if (localStream ?? connection.getLocalStream?.()) {
        content = content.replace('<section id="local-stream-card" class="local-stream" aria-label="本机音视频流输出" hidden>',
          '<section id="local-stream-card" class="local-stream" aria-label="本机音视频流输出">')
      }
      if (capabilities.debugAccess && (debugAccess ?? connection.getDebugAccess?.())) {
        content = content.replace('<div id="debug-access-row" class="debug-access-bar" hidden>',
          '<div id="debug-access-row" class="debug-access-bar">')
      }
    }
    return response(200, content, type)
  }
  return {
    display, diagnostics, snapshot, dispatch,
    handle: (request:Request)=>route(request,'public'),
    // Only the adapter holding the random prefix and enforcing Host/Origin may use this entry.
    handleLoopback: (request:Request,debugClient = false)=>route(request,debugClient ? 'debug' : 'main'),
    // The paired transport verifies the external origin before adapting the request.
    handlePaired: (request:Request)=>route(request,'paired'),
    setSessionScope(next:'bound'|'shared') {
      if (!closed && sessionScope !== next) { sessionScope = next; changed() }
    },
    setHandedOff(next:boolean) {
      if (!closed && handedOff !== next) { handedOff = next; changed() }
    },
    setWifiSaveWarning(next:boolean) {
      if (!closed && wifiSaveWarning !== next) { wifiSaveWarning = next; changed() }
    },
    setWifiRestoreWarning(next:boolean) {
      if (!closed && wifiRestoreWarning !== next) { wifiRestoreWarning = next; changed() }
    },
    onConnectionEvent(fn:ConnectionListener) {
      if (!closed) connectionListeners.add(fn)
      return ()=>{connectionListeners.delete(fn)}
    },
    bindConnection(controller:PanelConnectionController) {
      if (closed || connection) throw Error('Connection controller already bound or closed')
      wifiRestoreWarning = wifiSaveWarning = false
      capabilities=controllerCapabilities(controller)
      connection=controller
      changed()
      return () => {
        if (connection!==controller) return
        capabilities = undefined
        connection=undefined;localStream=undefined;debugAccess=undefined;savedWifi=undefined;deviceControl=undefined;invalidate();clearScan();resetTelemetry();stage='idle';changed()
      }
    },
    setLocalStream(next:LocalStreamStatus|undefined) {
      if (closed) return
      localStream = next
      changed()
    },
    setDebugAccess(next:DebugAccessStatus|undefined) {
      if (closed) return
      debugAccess = next
      changed()
    },
    setSavedWifi(next:SavedWifiMeta|null|undefined) {
      if (closed) return
      savedWifi = next
      changed()
    },
    setDetectedPublisher(address:string,signal:AbortSignal):boolean {
      const attempt=publisherSelection
      if (!attempt || !connection || closed || !capabilities?.bridgeReady || signal.aborted || stopping ||
          (!connecting && stage!=='connected') || !privateAddress(address) || address===attempt.receiver) return false
      if (attempt.detected) return attempt.detected===address
      attempt.detected=address
      signal.addEventListener('abort',()=>{
        if (publisherSelection===attempt) {
          publisherSelection=undefined
          changed()
        }
      },{once:true})
      changed()
      return true
    },
    reportScanCandidate(row: { id: string; name: string; rssi: number | null }) {
      if (closed || stage !== 'scanning' || !cameraId.test(row.id) || typeof row.name !== 'string') return
      const clean = {
        id: row.id,
        name: row.name.slice(0, 128),
        rssi: typeof row.rssi === 'number' && Number.isFinite(row.rssi) ? row.rssi : null,
      }
      candidates.add(clean.id)
      const idx = liveCandidates.findIndex(item => item.id === clean.id)
      if (idx >= 0) liveCandidates[idx] = clean
      else if (liveCandidates.length < 128) liveCandidates = [...liveCandidates, clean]
      changed()
    },
    setProgress(next:PanelProgress) {
      // During startup the controller rejects with its precise diagnostic after cleanup.
      if (next==='error' && connecting) return
      if (startingStages.includes(next) || next==='connected') {
        if (!connecting) return
      } else if (next==='idle' || next==='error') {
        if (!connecting && stage!=='stopping') invalidate()
      } else if (next!=='stopping' && next!=='scanning') return
      progress(next)
    },
    bindDeviceControl(handler: PanelDeviceControlHandler) {
      if (closed) return () => {}
      deviceControl = handler
      return () => { if (deviceControl === handler) deviceControl = undefined }
    },
    telemetry(update:PanelTelemetry) {
      if (closed || stage==='stopping' || stage==='error') return
      if (update.dbfs!==undefined) dbfs=typeof update.dbfs==='number' && Number.isFinite(update.dbfs)
        ? Math.min(0,Math.max(-96,update.dbfs)) : null
      if (update.attitude!==undefined) {
        const pose=update.attitude
        attitude=pose && [pose.yawDeg,pose.pitchDeg,pose.rollDeg].every(Number.isFinite) &&
          typeof pose.blocked==='boolean' && typeof pose.limit==='boolean' ?
          {yawDeg:pose.yawDeg,pitchDeg:pose.pitchDeg,rollDeg:pose.rollDeg,blocked:pose.blocked,limit:pose.limit} : null
      }
      if (update.device!==undefined) {
        const d = update.device
        device = d ? {
          batteryPercent: typeof d.batteryPercent === 'number' && Number.isFinite(d.batteryPercent) ? d.batteryPercent : null,
          batteryCharging: typeof d.batteryCharging === 'boolean' ? d.batteryCharging : null,
          temperatureC: typeof d.temperatureC === 'number' && Number.isFinite(d.temperatureC) ? d.temperatureC : null,
          overheat: typeof d.overheat === 'boolean' ? d.overheat : null,
          voltageMv: typeof d.voltageMv === 'number' && Number.isFinite(d.voltageMv) ? d.voltageMv : null,
          currentMa: typeof d.currentMa === 'number' && Number.isFinite(d.currentMa) ? d.currentMa : null,
          gimbalMode: d.gimbalMode === 'lock' || d.gimbalMode === 'fpv' || d.gimbalMode === 'follow' ? d.gimbalMode : null,
          yawRelativeDeg: typeof d.yawRelativeDeg === 'number' && Number.isFinite(d.yawRelativeDeg) ? d.yawRelativeDeg : null,
          ...(Array.isArray(d.limitAxes)
            ? { limitAxes: d.limitAxes.filter((a): a is GimbalLimitAxis => a === 'yaw' || a === 'pitch' || a === 'roll') }
            : {}),
          ...(Array.isArray(d.softLimitAxes)
            ? { softLimitAxes: d.softLimitAxes.filter((a): a is GimbalLimitAxis => a === 'yaw' || a === 'pitch' || a === 'roll') }
            : {}),
          recording: typeof d.recording === 'boolean' ? d.recording : null,
          playback: typeof d.playback === 'boolean' ? d.playback : null,
          captureMode: typeof d.captureMode === 'string' ? d.captureMode.slice(0, 32) : null,
          sdPresent: typeof d.sdPresent === 'boolean' ? d.sdPresent : null,
          ...(typeof d.sdFreeMb === 'number' && Number.isFinite(d.sdFreeMb) ? { sdFreeMb: d.sdFreeMb } : {}),
          ...(typeof d.sdTotalMb === 'number' && Number.isFinite(d.sdTotalMb) ? { sdTotalMb: d.sdTotalMb } : {}),
          presets: Array.isArray(d.presets) ? d.presets.filter((s): s is PresetSlot => s === 'A' || s === 'B' || s === 'C') : [],
          ...(d.tracking && typeof d.tracking.active === 'boolean' &&
              [d.tracking.centerX, d.tracking.centerY, d.tracking.width, d.tracking.height].every(v => typeof v === 'number' && Number.isFinite(v))
            ? { tracking: {
                active: d.tracking.active,
                centerX: Math.min(1, Math.max(0, d.tracking.centerX)),
                centerY: Math.min(1, Math.max(0, d.tracking.centerY)),
                width: Math.min(1, Math.max(0, d.tracking.width)),
                height: Math.min(1, Math.max(0, d.tracking.height)),
              } }
            : {}),
          ...panelSettings(d),
        } : null
      }
      if (!telemetryTimer) telemetryTimer=setTimeout(()=>{telemetryTimer=undefined;changed()},100)
    },
    setPreview(id: string, jpeg: Uint8Array) {
      if (closed || view.privacyPaused || view.previewId !== id || view.rtmp !== 'streaming' || !jpeg.length || jpeg.length > 8 * 1024 * 1024) return
      // Own the bytes before the producer reuses its buffer.
      const owned = new Uint8Array(jpeg)
      if (previewStreams.size > 0) {
        const hadPreview = !!preview
        preview = owned
        previewVersion++
        for (const consumer of [...previewStreams]) consumer.push(owned)
        // Only wake SSE immediately on the first frame or when a non-streaming viewer is also listening.
        if (!hadPreview) {
          clearTimeout(previewTimer)
          previewTimer = queuedPreview = undefined
          changed()
          return
        }
        if (viewers.size <= previewStreams.size) return
      }
      // Keep at most one pending frame for polling / non-streaming viewers.
      queuedPreview = owned
      const wait = nextPreviewAt - performance.now()
      if (wait <= 1) publishPreview()
      else if (!previewTimer) previewTimer = setTimeout(publishPreview,Math.ceil(wait))
    },
    clearPreview() { resetPreview(); changed() },
    close() {
      if (closed) return
      closed = true
      capabilities = undefined
      clearTimeout(diagTimer); diagTimer = undefined; offDiagnostics()
      connection=undefined;localStream=undefined;debugAccess=undefined;savedWifi=undefined;deviceControl=undefined;invalidate();clearScan();resetTelemetry()
      connectionListeners.clear()
      for (const viewer of [...viewers]) viewer.end()
      resetPreview()
      view = initialView()
      assets.clear()
      input.clear()
    },
  }
}
export type PocketPanel = ReturnType<typeof createPocketPanel>

interface PanelListener {
  url: string
  issueDebugUrl(expiresAtMs: number): string
  revokeDebugAccess(): void
  close(): Promise<void>
}

/** Explicit optional Node transport. The host passes the returned private URL to its local WebView. */
export async function listenPocketPanel(panel: PocketPanel, options: { enable: true; port?: number }):
Promise<PanelListener> {
  if (options?.enable !== true) throw new Error('Loopback panel requires explicit enable.')
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid loopback port.')
  // Javascript transport is kept out of the pure in-memory controller and loaded only on request.
  const adapter = '../web/loopback.mjs'
  let lease: { prefix: string; abort: AbortController; expiresAtMs: number } | undefined
  let closed = false
  function revokeDebugAccess() {
    const old = lease
    lease = undefined
    old?.abort.abort()
  }
  function matchDebugUrl(path: string) {
    if (!lease || !path.startsWith(lease.prefix)) return
    if (Date.now() >= lease.expiresAtMs) {
      revokeDebugAccess()
      return
    }
    return { prefix: lease.prefix, signal: lease.abort.signal }
  }
  const transport: { listen(handler: PocketPanel['handleLoopback'], port: number, debug: typeof matchDebugUrl):
    Promise<{url: string; close(): Promise<void>}> } = await import(adapter)
  const listener = await transport.listen(panel.handleLoopback, port, matchDebugUrl)
  return {
    url: listener.url,
    issueDebugUrl(expiresAtMs) {
      if (closed || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) throw Error('Invalid debug lease')
      revokeDebugAccess()
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
      lease = { prefix: '/d/' + token + '/', abort: new AbortController(), expiresAtMs }
      return new URL(lease.prefix, listener.url).href
    },
    revokeDebugAccess,
    close() {
      closed = true
      revokeDebugAccess()
      return listener.close()
    },
  }
}
