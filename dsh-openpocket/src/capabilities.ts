import type {PanelConnectInput, PanelConnectionController} from './ui-server.js'

/** The local adapter supplies capabilities. Requests never get to grant them. */
export interface PanelCapabilities {
  readonly bridgeReady: boolean
  readonly cameraAp: boolean
  readonly wifiPicker: boolean
  readonly wifiAutoSwitch: boolean
  readonly wifiLookup: boolean
  readonly wifiStore: boolean
  readonly debugAccess: boolean
  /** Fixed instructions for a missing local bridge. Never include local paths or identifiers. */
  readonly setupHint?: string
}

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
    debugAccess:local && c.debugAccess===true,
    ...(!ready && local && typeof c.setupHint==='string' ? {setupHint:c.setupHint.slice(0,320)} : {}),
  }
}

/** Pre-1.0 custom controllers delegated the network features to their own connect() method. */
export function controllerCapabilities(controller:PanelConnectionController):PanelCapabilities {
  return Object.freeze(panelCapabilities(controller.capabilities ?? {
    bridgeReady:true, cameraAp:true, wifiPicker:true, wifiLookup:true, wifiAutoSwitch:true,
    wifiStore:!!(controller.getSavedWifi || controller.clearSavedWifi),
    debugAccess:!!(controller.getDebugAccess || controller.setDebugAccess),
  },true))
}

export function allowsConnection(c:PanelCapabilities, input:PanelConnectInput):boolean {
  return c.bridgeReady === true &&
    (input.networkMode !== 'ap' || c.cameraAp === true) &&
    (!(input.autoSwitchWifi || input.restoreSsid) || c.wifiAutoSwitch === true) &&
    (!input.useKeychainPassword || c.wifiLookup === true) &&
    (!(input.useSavedWifi || input.rememberWifi) || c.wifiStore === true)
}
