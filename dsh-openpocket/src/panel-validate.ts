// Pure payload validators for the workbench HTTP API (device control and connection form).
import {
  antiFlickerCodeMap, captureModeCodeMap, focusModeCodeMap, isoMaxCodeMap, motionLimits,
  photoCountdownValues, shutterSpeedValueMap,
} from './commands.js'
import type {
  CameraAntiFlicker, CameraCaptureMode, CameraColorProfile, CameraExposureMode, CameraFocusMode,
  CameraIso, CameraIsoMax, CameraPhotoCountdown, CameraShutterSpeed, GimbalSpeed, GimbalWorkModeRequest,
} from './commands.js'
import { allowedIsoValues } from './panel-project.js'
import type { PanelConnectInput, PanelDeviceControlRequest } from './panel-types.js'
import { validBitrateKbps, validateStreamConfig } from './stream-config.js'
import type { CameraControlInput, GimbalPathInput, GimbalSettingsInput } from './types.js'
import { parsePreset, parsePresetPath } from './presets.js'
import { validWebcamRequest, validWebcamProfile } from './webcam.js'
import { validWifiSsid } from './wifi-networks.js'

export function parseDeviceControlPayload(data: Record<string, unknown>): PanelDeviceControlRequest | null {
  const scope = data.scope
  if (scope === 'webcam') {
    if (Object.keys(data).some(k=>!['epoch','scope','input'].includes(k)) || !validWebcamRequest(data.input)) return null
    return {scope,input:data.input}
  }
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
      const presets = parsePresetPath(p.presets)
      if (!presets) return null
      const out: GimbalPathInput = { presets }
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
      input.preset = parsePreset(data.preset)
      if (!input.preset) return null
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

export function privateAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    validateStreamConfig({ receiver: value, ssid: '_', password: '', resolution: '480p' })
    return true
  } catch { return false }
}

export function validConnection(data: Record<string, unknown>, candidates: Set<string>): PanelConnectInput | null {
  const keys = ['generation', 'scanGeneration', 'deviceId', 'localAddress', 'networkMode', 'autoSwitchWifi', 'restoreSsid', 'ssid', 'password', 'useKeychainPassword', 'useSavedWifi', 'rememberWifi', 'resolution', 'bitrateKbps', 'fps', 'bitrateAdaptive', 'copy2Sd', 'controlRoute', 'publisher', 'requireNewPairing', 'maximumDelayMs']
  const { deviceId, localAddress, networkMode, autoSwitchWifi, restoreSsid, ssid, password, useKeychainPassword, useSavedWifi, rememberWifi, resolution, bitrateKbps, fps, bitrateAdaptive, copy2Sd, controlRoute, publisher, requireNewPairing, maximumDelayMs } = data
  const mode = networkMode === undefined ? 'sta' : networkMode
  if (mode === 'usb_webcam') {
    if (Object.keys(data).some(k=>!['generation','networkMode','resolution','fps','webcamAudio','webcamDeviceId'].includes(k))) return null
    const peer=data.webcamDeviceId
    if (peer!==undefined && (typeof peer!=='string' || !candidates.has(peer))) return null
    const profile = {resolution:resolution===undefined ? '720p' : resolution, fps:fps===undefined ? 30 : fps,
      audio:data.webcamAudio===undefined ? false : data.webcamAudio}
    if (!validWebcamProfile(profile)) return null
    return {deviceId:mode,networkMode:mode,localAddress:'',ssid:'',password:'',controlRoute:'uvc',requireNewPairing:false,
      resolution:profile.resolution,fps:profile.fps,webcamAudio:profile.audio,...(peer!==undefined?{webcamDeviceId:peer}:{})}
  }
  if (mode === 'usb_rndis') {
    // No candidate or remembered fields are needed. Reject mixed, stale or privileged requests.
    const allowed = ['generation','scanGeneration','deviceId','localAddress','networkMode','ssid','password',
      'resolution','controlRoute','requireNewPairing','copy2Sd','autoSwitchWifi']
    if (Object.keys(data).some(k => !allowed.includes(k)) || typeof localAddress !== 'string' ||
        (deviceId !== undefined && deviceId !== '' && deviceId !== 'usb_rndis') ||
        (ssid !== undefined && ssid !== '') || (password !== undefined && password !== '') ||
        (controlRoute !== undefined && controlRoute !== 'sta') || (requireNewPairing !== undefined && requireNewPairing !== false) ||
        (copy2Sd !== undefined && copy2Sd !== false) || (autoSwitchWifi !== undefined && autoSwitchWifi !== false) ||
        (resolution !== undefined && resolution !== '480p' && resolution !== '720p' && resolution !== '1080p')) return null
    try { validateStreamConfig({receiver:localAddress,networkMode:mode,ssid:'',password:'',resolution:'480p'}) }
    catch { return null }
    return {deviceId:'usb_rndis',localAddress,networkMode:mode,ssid:'',password:'',resolution:'480p',
      controlRoute:'sta',requireNewPairing:false}
  }
  const autoSwitch = autoSwitchWifi === true
  if (Object.keys(data).some(k => !keys.includes(k)) || typeof deviceId !== 'string' || !candidates.has(deviceId) ||
      typeof localAddress !== 'string' || (mode !== 'sta' && mode !== 'ap') ||
      (autoSwitchWifi !== undefined && typeof autoSwitchWifi !== 'boolean') ||
      (restoreSsid !== undefined && (typeof restoreSsid !== 'string' || (restoreSsid !== '' && !validWifiSsid(restoreSsid)))) ||
      (autoSwitch && mode !== 'ap') ||
      typeof ssid !== 'string' || typeof password !== 'string' ||
      (useKeychainPassword !== undefined && typeof useKeychainPassword !== 'boolean') ||
      (useSavedWifi !== undefined && typeof useSavedWifi !== 'boolean') ||
      (rememberWifi !== undefined && typeof rememberWifi !== 'boolean') ||
      (bitrateAdaptive !== undefined && typeof bitrateAdaptive !== 'boolean') ||
      (copy2Sd !== undefined && typeof copy2Sd !== 'boolean') ||
      (mode === 'ap' && (useKeychainPassword === true || useSavedWifi === true || rememberWifi === true || bitrateAdaptive === true || copy2Sd === true || ssid !== '' || password !== '')) ||
      (mode === 'sta' && useKeychainPassword === true && useSavedWifi === true) ||
      (mode === 'sta' && useKeychainPassword === true && (password !== '' || !validWifiSsid(ssid))) ||
      (mode === 'sta' && useSavedWifi === true && (password !== '' || !validWifiSsid(ssid))) ||
      (resolution !== '480p' && resolution !== '720p' && resolution !== '1080p') ||
      (bitrateKbps !== undefined && !validBitrateKbps(bitrateKbps)) ||
      (fps !== undefined && fps !== 25 && fps !== 30) ||
      (controlRoute !== 'ble' && controlRoute !== 'sta') ||
      (publisher !== undefined && (!privateAddress(publisher) || (localAddress !== '' && publisher === localAddress))) || typeof requireNewPairing !== 'boolean' ||
      (maximumDelayMs !== undefined && (typeof maximumDelayMs !== 'number' || !Number.isFinite(maximumDelayMs) || maximumDelayMs < 1 || maximumDelayMs > 60000))) return null
  const receiverToCheck = autoSwitch && localAddress === '' ? '192.168.2.2' : localAddress
  try {
    validateStreamConfig({
      receiver: receiverToCheck, networkMode: mode, ssid, password, resolution,
      ...(bitrateKbps === undefined ? {} : { bitrateKbps }), ...(fps === undefined ? {} : { fps }),
      ...(bitrateAdaptive === undefined ? {} : { bitrateAdaptive }), ...(copy2Sd === undefined ? {} : { copy2Sd }),
    })
  } catch { return null }
  return {
    deviceId, localAddress, ssid, password, resolution, controlRoute, requireNewPairing,
    ...(bitrateKbps === undefined ? {} : { bitrateKbps }),
    ...(fps === undefined ? {} : { fps }),
    ...(bitrateAdaptive === undefined ? {} : { bitrateAdaptive }),
    ...(copy2Sd === undefined ? {} : { copy2Sd }),
    ...(networkMode === undefined ? {} : { networkMode: mode }),
    ...(autoSwitchWifi === undefined ? {} : { autoSwitchWifi }),
    ...(restoreSsid === undefined ? {} : { restoreSsid }),
    ...(useKeychainPassword === undefined ? {} : { useKeychainPassword }),
    ...(useSavedWifi === undefined ? {} : { useSavedWifi }),
    ...(rememberWifi === undefined ? {} : { rememberWifi }),
    ...(publisher === undefined ? {} : { publisher }), ...(maximumDelayMs === undefined ? {} : { maximumDelayMs }),
  }
}
