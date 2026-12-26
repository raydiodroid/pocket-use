import type {PresetStore} from './presets.js'
import type {PcmChunk} from './bridge.js'
import {directInterface,USB_PEER} from './stream-config.js'
import {panelCapabilities} from './capabilities.js'
import type {PanelCapabilities} from './capabilities.js'
import {launchDesktopBridge,openWebcamBle,supportsWebcamBle} from './desktop-bridge.js'
import type {DiagnosticEntry, DiagnosticRuntime} from './diagnostic-log.js'
import type {HostPlatform} from './host.js'
import {isWindowsExePath,platformConfig,validatePlatformConfig} from './platform-config.js'
import type {PlatformConfig} from './platform-config.js'
import {StartupError} from './startup-diagnostics.js'
import {listenPocketPanel} from './ui-server.js'
import type {LocalStreamStatus,PanelWifiNetwork,PanelWifiPicker,ReconnectProfile,SavedWifiMeta} from './panel-types.js'

export type ConsolePlatformOptions = PlatformConfig
export type Candidate = {id:string;name:string;rssi:number|null}
export interface Lease {bridge:HostPlatform['bridge'];close():Promise<void>}
interface LocalAvBridge {
  status(): LocalStreamStatus
  enable(port?: number): Promise<LocalStreamStatus>
  disable(): Promise<LocalStreamStatus>
  setPaused?(paused: boolean): LocalStreamStatus
  pushFrame(jpeg: Uint8Array): void
  pushAudio(chunk: PcmChunk): void
  stopStream(): Promise<void>
}
interface DebugLeaseStore {
  readonly filePath: string
  write(lease: { url: string; sessionId: string; enabledAt: string; expiresAt: string }): Promise<void>
  clear(): Promise<void>
}
interface SavedWifiStore {
  readonly filePath: string
  readonly reconnectFilePath?: string
  loadMeta(): Promise<SavedWifiMeta | null>
  save(ssid: string, password: string, signal?: AbortSignal): Promise<SavedWifiMeta>
  readPassword(ssid: string, signal?: AbortSignal): Promise<string>
  clear(): Promise<void>
  loadReconnectProfile?(expectedSsid: string): Promise<ReconnectProfile | null>
  saveReconnectProfile?(ssid: string, profile: Omit<ReconnectProfile, 'ssidHash'>): Promise<ReconnectProfile>
  clearReconnectProfile?(): Promise<void>
}
export interface WifiRollback { cameraSsid:string; restoreSsid:string; interface:string }
export interface ConsoleIO {
  capabilities?: PanelCapabilities
  selectHelper?(configured?:string):string
  defaultHelper():string
  runtimeInfo?(helperPath:string):Promise<Partial<DiagnosticRuntime>>
  diagnosticSink?():((entry?:DiagnosticEntry)=>void) & {clear?:()=>Promise<void>;flush?:()=>Promise<void>}
  createDebugLeaseStore?(): DebugLeaseStore
  createPresetStore?(): PresetStore
  createSdMedia?(target: {cameraIp:string; localAddress:string; confirmed:true}): import('./sd-media.js').SdMediaReader
  openWebcam?(helper:string, profile:import('./webcam.js').WebcamProfile, signal:AbortSignal):Promise<import('./webcam.js').WebcamSource>
  openWebcamBle?:typeof openWebcamBle
  cropWebcam?(helper:string, bytes:Uint8Array, region:import('./bridge.js').CropRegion, signal:AbortSignal):Promise<Uint8Array>
  normalizePhoto?(helper:string, bytes:Uint8Array, signal:AbortSignal): Promise<Uint8Array>
  createSavedWifiStore?(helperPath:string): SavedWifiStore
  debugLeaseTtlMs?: number
  createLocalAvBridge?(opts?: { defaultPort?: number; onChange?: (status: LocalStreamStatus) => void }): LocalAvBridge
  interfaces():{name:string;address:string}[]
  usbInterfaces?():{name:string;address:string}[]
  wifiNetworks?(options?: {fresh?:boolean}):Promise<readonly PanelWifiNetwork[] | PanelWifiPicker>
  wifiPassword?(ssid:string,signal:AbortSignal,options?:{onOutcome?:(info:{ok:boolean;cancelled?:boolean;exitCode?:number;timedOut?:boolean})=>void}):Promise<string>
  joinCameraWifi?(helperPath:string,ssid:string,password:string,signal:AbortSignal,options:{onPrepared:(plan:WifiRollback)=>void;onOutcome?:(info:Record<string,unknown>)=>void}):Promise<{localAddress:string;interface:string;method:string;joinMs:number;dhcpMs:number}>
  restoreWifi?(helperPath:string,options:WifiRollback,signal?:AbortSignal):Promise<{ok:boolean;method:string;ms:number}>
  /** Return a stable opaque device fingerprint for a scanned candidate ID without exposing raw BLE MACs. */
  deviceKey?(deviceId:string):string | null
  discover(path:string,signal:AbortSignal,onCandidate?:(row:Candidate)=>void):Promise<Candidate[]>
  launch(path:string,choice:Parameters<typeof launchDesktopBridge>[1],signal:AbortSignal):Promise<Lease>
  listen:typeof listenPocketPanel
}

/** Legacy injected adapters may still use the old rollback name. */
export type InjectedConsoleIO = ConsoleIO & {restoreMacWifi?:ConsoleIO['restoreWifi']}

function hostPlatform() {
  return (globalThis as {process?:{platform?:string}}).process?.platform ?? ''
}

export function consoleSupport(platform=hostPlatform()) {
  return {supported:['darwin','ios','win32'].includes(platform),externalBrowser:platform==='darwin'}
}

const appleConsole = '../native/apple-console.mjs'
const appleBridge = '../native/apple-bridge.mjs'

export async function openSystemBrowser(address:string,signal:AbortSignal):Promise<void> {
  signal.throwIfAborted()
  if (!consoleSupport().externalBrowser || (await import(appleBridge)).hasEmbeddedIosBridge())
    throw Error('Use the host sidebar to open this console.')
  const native = await import(appleConsole)
  signal.throwIfAborted()
  await native.openSystemBrowser(address,signal)
}

async function systemIO(options:ConsolePlatformOptions):Promise<ConsoleIO> {
  const platform=hostPlatform()
  if (!consoleSupport(platform).supported) throw new StartupError('HELPER_START')
  const streams='../native/local-streams.mjs'
  const {createLocalAvBridge}=await import(streams)
  const shared={createLocalAvBridge,listen:listenPocketPanel}
  if (platform==='win32') {
    const windows='../native/windows.mjs', interfaces='../native/interfaces.mjs'
    const {defaultWindowsHelper,windowsFilesReady,windowsConsoleIO,windowsSavedWifiStore,windowsWifiPickerReady}=await import(windows)
    const {privateInterfaces,usbRndisInterfaces}=await import(interfaces)
    const explicitHelper=isWindowsExePath(options.helperPath) ? options.helperPath : undefined
    const explicitLegacy=options.windowsPaths && Object.freeze({...options.windowsPaths})
    const configured=explicitHelper ?? explicitLegacy ?? defaultWindowsHelper()
    const ready=await windowsFilesReady(configured) ? configured : undefined
    const [savedWifiStore,pickerAvailable]=await Promise.all([windowsSavedWifiStore(ready),windowsWifiPickerReady(ready)])
    return {...shared,...windowsConsoleIO(ready,{savedWifiStore,pickerAvailable}),interfaces:privateInterfaces,usbInterfaces:usbRndisInterfaces}
  }

  const native=await import(appleConsole), bridge=await import(appleBridge)
  const embedded=bridge.linkedOpenPocketBinding()
  const useBinding=platform==='ios' || !!embedded
  const configuredPosix=options.helperPath?.startsWith('/') ? options.helperPath : undefined
  const path=useBinding ? native.defaultHelper() : configuredPosix ?? native.defaultHelper()
  const runtime=await native.runtimeInfo(path)
  const ready=useBinding ? !!embedded : runtime.helperReady===true
  const common={
    ...shared,defaultHelper:native.defaultHelper,selectHelper:()=>path,interfaces:native.privateInterfaces,
    runtimeInfo:async()=>runtime,diagnosticSink:native.createDiagnosticFileSink,
    createDebugLeaseStore:native.createDebugLeaseStore,
    createPresetStore:native.createPresetStore,
    createSdMedia:native.createSdMediaFtp,
    createSavedWifiStore:native.createSystemSavedWifiStore,
  }
  if (useBinding) {
    return {...common,
      capabilities:{bridgeReady:ready,cameraAp:ready,wifiPicker:false,wifiAutoSwitch:false,wifiLookup:false,
        sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false,wifiStore:typeof embedded?.openPocketSavedWifi==='function',debugAccess:true,
        ...(!ready ? {setupHint:'当前应用未提供相机桥接组件，请使用已集成 OpenPocket 的版本。'} : {})},
      discover:(_path,signal,onCandidate)=>bridge.discoverEmbedded(signal,onCandidate),
      launch:(_path,choice,signal)=>bridge.launchEmbedded(choice,signal),
    }
  }
  const webcamModule='../native/webcam.mjs', photoModule='../native/photo.mjs'
  const {openWebcam}=await import(webcamModule)
  const {cropWebcam}=await import(photoModule)
  const webcamTelemetry=ready && platform==='darwin' && await supportsWebcamBle(path)
  return {...common,openWebcam,cropWebcam,...(webcamTelemetry?{openWebcamBle}:{}),
    capabilities:{bridgeReady:ready,cameraAp:ready,wifiPicker:true,wifiAutoSwitch:ready,wifiLookup:true,
      wifiStore:ready,debugAccess:true,sdReadOnly:ready,usbRndis:ready,usbWebcam:ready,webcamTelemetry,
      ...(!ready ? {setupHint:'请安装可执行的相机助手，或检查插件中的 helperPath 设置并重新加载插件。'} : {})},
    usbInterfaces:native.usbRndisInterfaces,normalizePhoto:native.normalizePhoto,
    wifiNetworks:native.wifiPicker,wifiPassword:native.wifiPassword,
    joinCameraWifi:native.joinCameraWifi,restoreWifi:native.restoreMacWifi,discover:bridge.discoverDesktop,
    launch:launchDesktopBridge,
  }
}

function wifiFailure(code:unknown) {
  if (code==='MAC_WIFI_DHCP_TIMEOUT') return 'WIFI_DHCP_TIMEOUT'
  if (code==='MAC_WIFI_SWITCH_FAILED' || code==='MAC_COREWLAN_UNAVAILABLE') return 'WIFI_SWITCH_FAILED'
}

/** Translate old helper reports before they reach the shared panel and diagnostics. */
function adaptWifi(source:InjectedConsoleIO):ConsoleIO {
  const restoreWifi=source.restoreWifi ?? source.restoreMacWifi
  const join=source.joinCameraWifi
  if (!join && !restoreWifi) return source
  const io:ConsoleIO={...source,restoreWifi:restoreWifi?.bind(source)}
  if (join) io.joinCameraWifi=async(path,ssid,password,signal,callbacks)=>{
    try {
      return await join.call(source,path,ssid,password,signal,{
        ...callbacks,onOutcome(info){
          const code=wifiFailure(info.code)
          callbacks.onOutcome?.(code ? {...info,code} : info)
        },
      })
    } catch(error) {
      const code=wifiFailure((error as {code?:unknown}|null)?.code)
      if (code) throw new StartupError(signal.aborted ? 'START_CANCELLED' : code)
      throw error
    }
  }
  return io
}

/** A declared capability also needs its implementation. Only older injected
 * adapters without a declaration infer support from available methods. */
export function currentUsbInterfaces(io:ConsoleIO) {
  try {
    const rows=io.usbInterfaces ? io.usbInterfaces() : io.interfaces()
    if (rows.some(row=>row.address===USB_PEER)) return []
    return rows.filter(row=>directInterface(row.address,USB_PEER))
  } catch { return [] }
}

function supportedFeatures(io:ConsoleIO):PanelCapabilities {
  const declared=io.capabilities
  const bridgeReady=typeof io.discover==='function' && typeof io.launch==='function' &&
    (!declared || declared.bridgeReady===true)
  const canSwitch=typeof io.joinCameraWifi==='function' && typeof io.restoreWifi==='function'
  // Older injected adapters accept manually selected AP addresses through launch().
  const cameraAp=bridgeReady && (!declared || declared.cameraAp===true)
  return Object.freeze(panelCapabilities({
    bridgeReady,cameraAp,
    wifiAutoSwitch:cameraAp && canSwitch && (!declared || declared.wifiAutoSwitch===true),
    wifiPicker:typeof io.wifiNetworks==='function' && (!declared || declared.wifiPicker===true),
    wifiLookup:typeof io.wifiPassword==='function' && (!declared || declared.wifiLookup===true),
    wifiStore:typeof io.createSavedWifiStore==='function' && (!declared || declared.wifiStore===true),
    usbWebcam:typeof io.openWebcam==='function' && (!declared || declared.usbWebcam===true),
    webcamTelemetry:typeof io.openWebcamBle==='function' && (!declared || declared.webcamTelemetry===true),
    usbRndis:bridgeReady && (!declared || declared.usbRndis===true) && currentUsbInterfaces(io).length>0,
    sdReadOnly:typeof io.createSdMedia==='function' && (!declared || declared.sdReadOnly===true),
    debugAccess:typeof io.createDebugLeaseStore==='function' && (!declared || declared.debugAccess===true),
    ...(!bridgeReady && declared?.setupHint ? {setupHint:declared.setupHint} : {}),
  },true))
}

export async function resolveConsoleIO(options:ConsolePlatformOptions,injected?:InjectedConsoleIO) {
  validatePlatformConfig(options)
  const config=platformConfig(options)
  const io=adaptWifi(injected ?? await systemIO(config))
  const capabilities=supportedFeatures(io)
  const path=io.selectHelper ? io.selectHelper(config.helperPath) : config.helperPath ?? io.defaultHelper()
  if (typeof path!=='string' || path.includes('\0') ||
      (capabilities.bridgeReady && !path.startsWith('/') && !/^[a-z]:[\\/]/i.test(path)))
    throw Error('Invalid console configuration')
  const usbSupported=capabilities.bridgeReady && (!io.capabilities || io.capabilities.usbRndis===true)
  return {io,path,capabilities,usbSupported}
}
