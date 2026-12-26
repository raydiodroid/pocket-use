import type { PanelCapabilities, PanelConnectInput, PanelConnectionController } from './panel-types.js'
export type { PanelCapabilities } from './panel-types.js'

/** Project only recognized fields. Paired panels have no access to host accounts or network settings. */
export function panelCapabilities(c:PanelCapabilities, local:boolean):PanelCapabilities {
  const ready = c.bridgeReady === true
  return {
    bridgeReady:ready,
    cameraAp:ready && c.cameraAp===true,
    wifiPicker:ready && local && c.wifiPicker===true,
    wifiAutoSwitch:ready && local && c.cameraAp===true && c.wifiAutoSwitch===true,
    wifiLookup:ready && local && c.wifiLookup===true,
    wifiStore:ready && local && c.wifiStore===true,
    sdReadOnly:ready && local && c.sdReadOnly===true,
    usbWebcam:ready && local && c.usbWebcam===true,
    webcamTelemetry:ready && local && c.usbWebcam===true && c.webcamTelemetry===true,
    usbRndis:ready && local && c.usbRndis===true,
    debugAccess:local && c.debugAccess===true,
    ...(!ready && local && typeof c.setupHint==='string' ? {setupHint:c.setupHint.slice(0,320)} : {}),
  }
}

/** Pre-1.0 custom controllers delegated the network features to their own connect() method. */
export function controllerCapabilities(controller:PanelConnectionController):PanelCapabilities {
  return Object.freeze(panelCapabilities(controller.capabilities ?? {
    bridgeReady:true, cameraAp:true, wifiPicker:true, wifiLookup:true, wifiAutoSwitch:true,
    wifiStore:!!(controller.getSavedWifi || controller.clearSavedWifi),
    sdReadOnly:false, usbRndis:false, usbWebcam:false, webcamTelemetry:false,
    debugAccess:!!(controller.getDebugAccess || controller.setDebugAccess),
  },true))
}

export function allowsConnection(c:PanelCapabilities, input:PanelConnectInput):boolean {
  if (input.networkMode === 'usb_webcam') {
    return c.bridgeReady === true && c.usbWebcam === true && !input.paired && !input.sdReadOnly &&
      input.deviceId==='usb_webcam' && input.controlRoute==='uvc' && input.localAddress==='' &&
      input.ssid==='' && input.password==='' && !input.requireNewPairing &&
      !input.autoSwitchWifi && !input.restoreSsid && !input.useKeychainPassword && !input.useSavedWifi &&
      !input.rememberWifi && !input.copy2Sd && !input.bitrateAdaptive && input.bitrateKbps===undefined &&
      input.maximumDelayMs===undefined && input.publisher===undefined &&
      (input.webcamDeviceId===undefined || (c.webcamTelemetry===true && typeof input.webcamDeviceId==='string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.webcamDeviceId))) &&
      (input.webcamAudio===undefined || typeof input.webcamAudio==='boolean')
  }
  if (input.webcamAudio!==undefined || input.webcamDeviceId!==undefined || input.controlRoute==='uvc') return false
  if (input.networkMode === 'usb_rndis') {
    return c.bridgeReady === true && c.usbRndis === true && !input.paired &&
      (!input.sdReadOnly || c.sdReadOnly === true) && (!input.deviceId || input.deviceId === 'usb_rndis') &&
      !input.ssid && !input.password && !input.autoSwitchWifi && !input.restoreSsid &&
      !input.useKeychainPassword && !input.useSavedWifi && !input.rememberWifi && !input.copy2Sd &&
      !input.requireNewPairing && !input.bitrateAdaptive && !input.publisher &&
      (input.controlRoute === undefined || input.controlRoute === 'sta')
  }
  return c.bridgeReady === true && (input.networkMode === undefined || input.networkMode === 'sta' || input.networkMode === 'ap') &&
    (!input.sdReadOnly || c.sdReadOnly === true) &&
    (input.networkMode !== 'ap' || c.cameraAp === true) &&
    (!(input.autoSwitchWifi || input.restoreSsid) || c.wifiAutoSwitch === true) &&
    (!input.useKeychainPassword || c.wifiLookup === true) &&
    (!(input.useSavedWifi || input.rememberWifi) || c.wifiStore === true)
}
