// Browser-facing projections and telemetry sanitization for the workbench server.
// Pure functions: only whitelisted fields rendered by the UI pass through.
import { antiFlickerCodeMap, isoMaxCodeMap, motionLimits, shutterSpeedValueMap } from './commands.js'
import type { CameraIso, GimbalLimitAxis } from './commands.js'
import type { DebugAccessStatus, PanelAttitude, PanelDeviceTelemetry, ReconnectProfile, ReconnectProfileSummary, SavedWifiMeta } from './panel-types.js'
import type { CameraParamsSnapshot } from './types.js'
import { cleanPresetPoses, isPresetSlot } from './presets.js'

export const allowedIsoValues: readonly CameraIso[] = ['auto', 50, 100, 200, 400, 800, 1600, 3200, 6400]

export function debugSummary({ enabled, expiresAt, ttlMinutes }: DebugAccessStatus) {
  return { enabled, expiresAt, ttlMinutes }
}

export function savedWifiSummary(saved?: SavedWifiMeta | null) {
  if (!saved) return null
  if (saved.legacy) return { ssid: '', hasPassword: false, savedAt: '', legacy: true }
  return { ssid: saved.ssid, hasPassword: saved.hasPassword, savedAt: saved.savedAt }
}

export function reconnectProfileSummary(profile?: ReconnectProfile | ReconnectProfileSummary | null): ReconnectProfileSummary | null {
  if (!profile) return null
  const name = typeof profile.deviceName === 'string' ? profile.deviceName.trim().slice(0, 64) : ''
  const resolution = profile.resolution === '480p' || profile.resolution === '720p' || profile.resolution === '1080p'
    ? profile.resolution : null
  const controlRoute = profile.controlRoute === 'ble' || profile.controlRoute === 'sta' ? profile.controlRoute : null
  const savedAt = typeof profile.savedAt === 'string' ? profile.savedAt.slice(0, 40) : ''
  if (!resolution || !controlRoute || !savedAt) return null
  return { deviceName: name || 'Pocket', resolution, controlRoute, savedAt }
}

// Project only values rendered by the panel. Never forward raw parameter bytes or host extensions.
export function panelCameraParams(raw: CameraParamsSnapshot): CameraParamsSnapshot {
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

export function panelSettings(raw: Pick<PanelDeviceTelemetry, 'cameraParams' | 'steerCurve' | 'rotationSpeedDegPerSec' | 'privacyPaused'>) {
  return {
    ...(raw.cameraParams ? { cameraParams: panelCameraParams(raw.cameraParams) } : {}),
    ...(raw.steerCurve === 'linear' || raw.steerCurve === 'progressive' ? { steerCurve: raw.steerCurve } : {}),
    ...(typeof raw.rotationSpeedDegPerSec === 'number' && Number.isFinite(raw.rotationSpeedDegPerSec)
      ? { rotationSpeedDegPerSec: Math.min(motionLimits.maxDegreesPerSecond, Math.max(motionLimits.minDegreesPerSecond, raw.rotationSpeedDegPerSec)) }
      : {}),
    ...(typeof raw.privacyPaused === 'boolean' ? { privacyPaused: raw.privacyPaused } : {}),
  }
}

export function sanitizeAttitude(pose: PanelAttitude | null): PanelAttitude | null {
  return pose && [pose.yawDeg, pose.pitchDeg, pose.rollDeg].every(Number.isFinite) &&
    typeof pose.blocked === 'boolean' && typeof pose.limit === 'boolean'
    ? { yawDeg: pose.yawDeg, pitchDeg: pose.pitchDeg, rollDeg: pose.rollDeg, blocked: pose.blocked, limit: pose.limit }
    : null
}

export function sanitizeDeviceTelemetry(d: PanelDeviceTelemetry | null): PanelDeviceTelemetry | null {
  if (!d) return null
  return {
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
    presets: Array.isArray(d.presets) ? d.presets.filter(isPresetSlot) : [],
    ...(d.presetPoses ? { presetPoses: cleanPresetPoses(d.presetPoses) } : {}),
    ...(d.tracking && typeof d.tracking.active === 'boolean' &&
        [d.tracking.centerX, d.tracking.centerY, d.tracking.width, d.tracking.height].every(v => typeof v === 'number' && Number.isFinite(v))
      ? {
          tracking: {
            active: d.tracking.active,
            centerX: Math.min(1, Math.max(0, d.tracking.centerX)),
            centerY: Math.min(1, Math.max(0, d.tracking.centerY)),
            width: Math.min(1, Math.max(0, d.tracking.width)),
            height: Math.min(1, Math.max(0, d.tracking.height)),
          },
        }
      : {}),
    ...panelSettings(d),
  }
}
