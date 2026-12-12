import {StartupError, startupFailure} from './startup-diagnostics.js'
import type {DiagnosticCode} from './startup-diagnostics.js'
import type {DiagnosticEntry, DiagnosticRuntime} from './diagnostic-log.js'
import type {createPocketHost,HostPlatform} from './host.js'
import type {PcmChunk} from './bridge.js'
import type {DebugAccessStatus,LocalStreamStatus,PanelConnectInput,PanelProgress,PanelWifiNetwork,SavedWifiMeta} from './ui-server.js'
import type {PanelWifiPicker} from './wifi-networks.js'
import {listenPocketPanel} from './ui-server.js'
import {launchDesktopBridge} from './desktop-bridge.js'
import {readCameraApCredentials, validateStreamConfig} from './livestream.js'
import {untilAbort} from './transaction.js'

type Host = ReturnType<typeof createPocketHost>
type Candidate = {id:string;name:string;rssi:number|null}
interface ConsoleOptions {
  sessionId:string
  helperPath?:string
  localConsole?:boolean
  acceptsImages?:()=>boolean
  resolveCredential?:HostPlatform['resolveCredential']
  prepareSession?:(signal:AbortSignal)=>Promise<void>
}
interface Lease {bridge:HostPlatform['bridge'];close():Promise<void>}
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
  loadMeta(): Promise<SavedWifiMeta | null>
  save(ssid: string, password: string, signal?: AbortSignal): Promise<SavedWifiMeta>
  readPassword(ssid: string, signal?: AbortSignal): Promise<string>
  clear(): Promise<void>
}
interface WifiRollback { cameraSsid:string; restoreSsid:string; interface:string }
interface MacIO {
  defaultHelper():string
  runtimeInfo?(helperPath:string):Promise<Partial<DiagnosticRuntime>>
  diagnosticSink?():((entry?:DiagnosticEntry)=>void) & {clear?:()=>Promise<void>;flush?:()=>Promise<void>}
  createDebugLeaseStore?(): DebugLeaseStore
  createSavedWifiStore?(helperPath:string): SavedWifiStore
  debugLeaseTtlMs?: number
  createLocalAvBridge?(opts?: { defaultPort?: number; onChange?: (status: LocalStreamStatus) => void }): LocalAvBridge
  interfaces():{name:string;address:string}[]
  wifiNetworks?():Promise<readonly PanelWifiNetwork[] | PanelWifiPicker>
  wifiPassword?(ssid:string,signal:AbortSignal,options?:{onOutcome?:(info:{ok:boolean;cancelled?:boolean;exitCode?:number;timedOut?:boolean})=>void}):Promise<string>
  joinCameraWifi?(helperPath:string,ssid:string,password:string,signal:AbortSignal,options:{onPrepared:(plan:WifiRollback)=>void;onOutcome?:(info:Record<string,unknown>)=>void}):Promise<{localAddress:string;interface:string;method:string;joinMs:number;dhcpMs:number}>
  restoreMacWifi?(helperPath:string,options:WifiRollback,signal?:AbortSignal):Promise<{ok:boolean;method:string;ms:number}>
  discover(path:string,signal:AbortSignal,onCandidate?:(row:Candidate)=>void):Promise<Candidate[]>
  launch(path:string,choice:Parameters<typeof launchDesktopBridge>[1],signal:AbortSignal):Promise<Lease>
  listen:typeof listenPocketPanel
}
async function systemIO():Promise<MacIO> {
  const platform='../native/mac-console.mjs', native='../native/local.mjs', streams='../native/local-streams.mjs'
  const os=await import(platform), apple=await import(native), av=await import(streams)
  if (typeof apple.hasEmbeddedIosBridge === 'function' && apple.hasEmbeddedIosBridge()) {
    return {
      defaultHelper:os.defaultHelper, runtimeInfo:os.runtimeInfo, diagnosticSink:os.createDiagnosticFileSink,
      createDebugLeaseStore:os.createDebugLeaseStore,
      createSavedWifiStore:os.createSystemSavedWifiStore,
      createLocalAvBridge:av.createLocalAvBridge,
      interfaces:os.privateInterfaces,
      wifiNetworks:async()=>({networks:[],security:'unknown',currentHidden:false,keychainAvailable:false,autoWifiAvailable:false}),
      discover:(_path,signal,onCandidate)=>apple.discoverEmbedded(signal,onCandidate),
      launch:(_path,choice,signal)=>apple.launchEmbedded(choice,signal),
      listen:listenPocketPanel,
    }
  }
  return {defaultHelper:os.defaultHelper,runtimeInfo:os.runtimeInfo,diagnosticSink:os.createDiagnosticFileSink,
    createDebugLeaseStore:os.createDebugLeaseStore,
    createSavedWifiStore:os.createSystemSavedWifiStore,
    createLocalAvBridge:av.createLocalAvBridge,
    interfaces:os.privateInterfaces,wifiNetworks:os.wifiPicker,wifiPassword:os.wifiPassword,
    joinCameraWifi:os.joinCameraWifi,restoreMacWifi:os.restoreMacWifi,discover:apple.discoverDesktop,
    launch:launchDesktopBridge,listen:listenPocketPanel}
}

export async function createMacConsole(host:Host, options:ConsoleOptions, injected?:MacIO) {
  const io=injected ?? await systemIO()
  const path=options.helperPath ?? io.defaultHelper()
  if(!options.sessionId.trim() || !path.startsWith('/') || path.includes('\0')) throw Error('Invalid Mac console configuration')
  const panel=host.panel
  const diagnostics=panel.diagnostics
  const diagnosticSink=io.diagnosticSink?.()
  const offSink=diagnosticSink ? diagnostics.onRecord(diagnosticSink) : undefined
  if (io.runtimeInfo) {
    try {
      const info = await io.runtimeInfo(path)
      diagnostics.setRuntime(info)
    } catch { /* keep default runtime metadata */ }
  }
  const avBridge = io.createLocalAvBridge?.({
    defaultPort: 14444,
    onChange(next) { panel.setLocalStream(next) },
  })
  if (avBridge) panel.setLocalStream(avBridge.status())
  const debugStore = io.createDebugLeaseStore?.()
  let panelListener: Awaited<ReturnType<typeof listenPocketPanel>> | undefined
  let debugGeneration = 0
  let debugEnabled = false
  let debugExpiresAt: string | null = null
  let debugTtlMinutes = 30
  let debugTimer: ReturnType<typeof setTimeout> | undefined
  function debugStatus(): DebugAccessStatus {
    return {
      enabled: debugEnabled,
      expiresAt: debugExpiresAt,
      ttlMinutes: debugTtlMinutes,
      leaseFile: debugStore?.filePath ?? null,
    }
  }
  async function revokeDebugAccess(reason: 'disabled' | 'expired' | 'closed') {
    debugGeneration++
    if (debugStore) panelListener?.revokeDebugAccess()
    if (debugTimer) { clearTimeout(debugTimer); debugTimer = undefined }
    const wasEnabled = debugEnabled
    debugEnabled = false
    debugExpiresAt = null
    if (!closed && debugStore) panel.setDebugAccess(debugStatus())
    if (wasEnabled && reason !== 'closed') {
      diagnostics.record('info', 'runtime', reason === 'expired' ? 'debug_access.expired' : 'debug_access.disabled')
    }
    if (debugStore) await debugStore.clear().catch(() => {})
  }
  if (debugStore) panel.setDebugAccess(debugStatus())
  const savedWifiStore = io.createSavedWifiStore?.(path)
  let savedWifiMeta: SavedWifiMeta | null = null
  if (savedWifiStore) {
    savedWifiMeta = await savedWifiStore.loadMeta().catch(() => null)
    panel.setSavedWifi(savedWifiMeta)
  }
  diagnostics.record('info', 'runtime', 'console.ready', {localConsole:!!options.localConsole})
  let scan:{abort:AbortController; done:Promise<Candidate[]>}|undefined
  let closed=false
  let candidates=new Set<string>()
  type Owner={work:AbortController; io:AbortController; lease?:Lease; start?:Promise<void>; release?:Promise<void>; stopping:boolean; switchedWifi?:WifiRollback}
  let current:Owner|undefined
  let stopping:Promise<void>|undefined
  function release(owner:Owner) {
    if(!owner.release) owner.release=(async()=>{
      try { await owner.lease?.close() }
      finally {
        owner.io.abort()
        await avBridge?.stopStream().catch(() => {})
        if (owner.switchedWifi && io.restoreMacWifi) {
          const restore = owner.switchedWifi
          owner.switchedWifi = undefined
          let confirmed = false
          try {
            const res = await io.restoreMacWifi(path, restore, AbortSignal.timeout(20000))
            confirmed = res.ok
            diagnostics.record(res.ok ? 'info' : 'warn', 'wifi', 'wifi.mac_restore', {ok:res.ok, method:res.method, ms:res.ms})
          } catch {
            diagnostics.record('warn', 'wifi', 'wifi.mac_restore', {ok:false, method:'error'})
          }
          if (!confirmed && !closed && current === owner) {
            panel.setWifiRestoreWarning(true)
          }
        }
        if(current===owner)current=undefined
      }
    })()
    return owner.release
  }
  async function stop() {
    if(scan) {
      const pending=scan
      pending.abort.abort()
      await pending.done.catch(()=>{})
      return
    }
    if(stopping)return stopping
    const owner=current
    if(!owner)return
    const stopStart = performance.now()
    diagnostics.record('info', 'session', 'stop.start')
    owner.stopping=true
    owner.work.abort()
    if(!owner.lease)owner.io.abort()
    stopping=(async()=>{
      try {
        const confirmed=await host.stop()
        await owner.start?.catch(()=>{})
        if(!confirmed)throw Error('Camera stop unconfirmed')
        diagnostics.record('info', 'session', 'stop.done', {ms:Math.round(performance.now()-stopStart)})
      } catch (error) {
        diagnostics.record('error', 'session', 'stop.error', {ms:Math.round(performance.now()-stopStart)})
        throw error
      } finally { await release(owner) }
    })().finally(()=>{stopping=undefined})
    return stopping
  }
  async function start(owner:Owner, input:PanelConnectInput) {
    let mounted=false
    const signal=owner.work.signal
    let fallback:DiagnosticCode='SESSION_START'
    const connectStart = performance.now()
    const networkMode = input.networkMode ?? 'sta'
    const autoSwitchWifi = networkMode === 'ap' && input.autoSwitchWifi === true
    const restoreSsid = input.restoreSsid ?? ''
    const useSavedWifi = networkMode === 'sta' && input.useSavedWifi === true
    const rememberWifi = networkMode === 'sta' && input.rememberWifi === true
    const pwdSource = networkMode === 'ap' ? 'none' : useSavedWifi ? 'saved' : input.useKeychainPassword === true ? 'keychain' : 'manual'
    let receiverAddress = input.localAddress
    diagnostics.record('info', 'session', 'connect.start', {
      networkMode, autoSwitchWifi, resolution:input.resolution, controlRoute:input.controlRoute, requireNewPairing:input.requireNewPairing,
      pwdSource, rememberWifi, hasPublisher:!!input.publisher, hasMaxDelay:input.maximumDelayMs !== undefined,
    })
    const device={sessionId:options.sessionId,deviceId:input.deviceId,receiver:receiverAddress,networkMode,
      ssid:input.ssid,password:input.password,resolution:input.resolution,
      ...(input.bitrateKbps!==undefined ? {bitrateKbps:input.bitrateKbps} : {}),
      ...(input.fps!==undefined ? {fps:input.fps} : {}),
      ...(input.bitrateAdaptive!==undefined ? {bitrateAdaptive:input.bitrateAdaptive} : {}),
      ...(input.copy2Sd!==undefined ? {copy2Sd:input.copy2Sd} : {}),
      requireNewPair:input.requireNewPairing,
      execute:true,confirmRisk:true,signal}
    input.ssid='';input.password=''
    try {
      signal.throwIfAborted()
      if (autoSwitchWifi) {
        if (!io.joinCameraWifi || !io.restoreMacWifi) throw new StartupError('MAC_WIFI_SWITCH_FAILED')
        // Resolve model modalities while the Mac still has internet before joining the camera AP.
        await options.prepareSession?.(signal)
        signal.throwIfAborted()
        panel.setProgress('ap-prepare')
        fallback = 'AP_CREDS_FAILED'
        const apPrepStart = performance.now()
        diagnostics.record('info', 'wifi', 'ap.creds_start')
        let apCreds = { ssid: '', password: '' }
        const prepLease = await io.launch(path, {
          enable: true, deviceId: input.deviceId, localAddress: '192.168.2.2',
          trace: entry => diagnostics.trace(entry),
        }, owner.io.signal)
        try {
          const prepLink = await prepLease.bridge.ble.connect(input.deviceId, signal)
          try {
            apCreds = await readCameraApCredentials(prepLink, signal, {
              progress: stage => { if (!signal.aborted && current === owner) panel.setProgress(stage === 'pairing' ? 'pairing' : 'ap-prepare') },
              trace: entry => diagnostics.trace(entry),
            })
          } finally { await prepLink.disconnect().catch(() => {}) }
        } finally { await prepLease.close().catch(() => {}) }
        diagnostics.record('info', 'wifi', 'ap.creds_ok', {
          ms: Math.round(performance.now() - apPrepStart),
        })
        signal.throwIfAborted()
        panel.setProgress('wifi-switch')
        fallback = 'MAC_WIFI_SWITCH_FAILED'
        let switchMeta: Record<string, unknown> | undefined
        try {
          const joined = await io.joinCameraWifi(path, apCreds.ssid, apCreds.password, signal, {
            onPrepared(plan) { owner.switchedWifi = plan },
            onOutcome(info) { switchMeta = info },
          })
          signal.throwIfAborted()
          if (restoreSsid && owner.switchedWifi) owner.switchedWifi.restoreSsid = restoreSsid
          receiverAddress = joined.localAddress
          device.receiver = joined.localAddress
          diagnostics.record('info', 'wifi', 'wifi.mac_switch_ok', {
            method: joined.method, joinMs: joined.joinMs, dhcpMs: joined.dhcpMs,
          })
        } catch (error) {
          diagnostics.record('error', 'wifi', 'wifi.mac_switch_fail', switchMeta ?? { ok: false })
          throw error
        } finally { apCreds.ssid = ''; apCreds.password = '' }
        signal.throwIfAborted()
        panel.setProgress('connecting')
      }
      if(networkMode === 'sta' && useSavedWifi) {
        const savedStart = performance.now()
        try {
          signal.throwIfAborted()
          if(!savedWifiStore) throw new Error()
          device.password = await untilAbort(savedWifiStore.readPassword(device.ssid, signal), signal)
          validateStreamConfig(device)
          diagnostics.record('info', 'wifi', 'wifi.saved_load', { ok: true, ms: Math.round(performance.now() - savedStart) })
        } catch (err) {
          const code = signal.aborted || (err instanceof StartupError && err.code === 'START_CANCELLED')
            ? 'START_CANCELLED' : 'WIFI_SAVED_UNAVAILABLE'
          diagnostics.record('warn', 'wifi', 'wifi.saved_load', { ok: false, code, ms: Math.round(performance.now() - savedStart) })
          throw new StartupError(code)
        }
        signal.throwIfAborted()
      }
      if(networkMode === 'sta' && input.useKeychainPassword===true) {
        panel.setProgress('keychain')
        const kcStart = performance.now()
        let outcome: {ok:boolean;cancelled?:boolean;exitCode?:number;timedOut?:boolean} | undefined
        try {
          signal.throwIfAborted()
          if(!io.wifiPassword) throw new Error()
          device.password=await untilAbort(io.wifiPassword(device.ssid,signal,{onOutcome(info){outcome=info}}),signal)
          if(!device.password) throw new Error()
          validateStreamConfig(device)
          diagnostics.record('info', 'keychain', 'keychain.lookup', {ok:true, ms:Math.round(performance.now()-kcStart)})
        } catch {
          const code = signal.aborted ? 'START_CANCELLED' : 'WIFI_KEYCHAIN_UNAVAILABLE'
          diagnostics.record('warn', 'keychain', 'keychain.lookup', {
            ok:false, code, ms:Math.round(performance.now()-kcStart),
            ...(outcome?.exitCode !== undefined ? {exitCode:outcome.exitCode} : {}),
            ...(outcome?.timedOut ? {timedOut:true} : {}),
          })
          throw new StartupError(code)
        }
        signal.throwIfAborted()
        panel.setProgress('connecting')
      }
      if (!autoSwitchWifi) await options.prepareSession?.(signal)
      signal.throwIfAborted()
      fallback='HELPER_START'
      const launchStart = performance.now()
      const effectiveMaxDelayMs = input.maximumDelayMs
      owner.lease=await io.launch(path,{enable:true,deviceId:input.deviceId,localAddress:receiverAddress,
        publisher:input.publisher, maximumDelayMs:effectiveMaxDelayMs,
        trace:entry=>diagnostics.trace(entry),
        confirmPublisher:networkMode==='sta' && !input.publisher
          ? async (address, permission) => {
            const approval = AbortSignal.any([signal, permission, AbortSignal.timeout(60000)])
            await panel.confirmPublisher(address, approval)
            approval.throwIfAborted()
            return current === owner && !closed && !owner.stopping
          } : undefined},owner.io.signal)
      diagnostics.record('info', 'runtime', 'helper.ready', {ms:Math.round(performance.now()-launchStart)})
      signal.throwIfAborted()
      const platform:HostPlatform={bridge:owner.lease.bridge,
        acceptsImages:()=>options.acceptsImages?.() ?? false,
        resolveCredential:options.resolveCredential ?? (()=>{throw Error('Speech credentials unavailable')})}
      fallback='START_FAILED'
      await host.startOnBridge(device,platform,{controlRoute:networkMode==='ap' ? 'sta' : input.controlRoute,localConsole:!!options.localConsole,
        frameDelayMs:effectiveMaxDelayMs,
        onVideoFrame(jpeg) { avBridge?.pushFrame(jpeg) },
        onCameraAudio(chunk) { avBridge?.pushAudio(chunk) },
        onPrivacyPauseChanged(paused) { avBridge?.setPaused?.(paused) },
        progress(stage:PanelProgress){
          if(!signal.aborted && current===owner) {
            diagnostics.record('info', 'session', 'stage', {stage, elapsedMs:Math.round(performance.now()-connectStart)})
            panel.setProgress(stage)
          }
        },
        closed(){
          if(mounted && !owner.stopping && current===owner) panel.setProgress('error')
          void release(owner).catch(()=>{})
        }})
      signal.throwIfAborted()
      mounted=true
      if (rememberWifi && savedWifiStore && !useSavedWifi) {
        try {
          savedWifiMeta = await savedWifiStore.save(device.ssid, device.password, AbortSignal.timeout(8000))
          if (!closed) panel.setSavedWifi(savedWifiMeta)
          diagnostics.record('info', 'wifi', 'wifi.saved_store', { ok: true, hasPassword: savedWifiMeta.hasPassword })
        } catch {
          if (!closed && current === owner) panel.setWifiSaveWarning(true)
          diagnostics.record('warn', 'wifi', 'wifi.saved_store', { ok: false })
        }
      }
      diagnostics.record('info', 'session', 'connect.done', {ms:Math.round(performance.now()-connectStart)})
    } catch (error) {
      const failure = startupFailure(error,signal.aborted?'START_CANCELLED':fallback)
      diagnostics.record('error', 'session', 'connect.error', {
        code:failure.code, stage:failure.stage, ms:Math.round(performance.now()-connectStart),
        ...(failure.detail.reason ? {reason:failure.detail.reason} : {}),
        ...(failure.detail.status !== undefined ? {status:'0x'+failure.detail.status.toString(16).padStart(2,'0')} : {}),
        ...(failure.detail.substatus !== undefined ? {substatus:'0x'+failure.detail.substatus.toString(16).padStart(2,'0')} : {}),
      })
      throw failure
    } finally { device.ssid='';device.password='' }
  }
  const unbind=panel.bindConnection({
    async interfaces(){
      const rows = io.interfaces()
      diagnostics.record('info', 'wifi', 'interfaces', {count:rows.length})
      return rows
    },
    async wifiNetworks(){
      const result = await io.wifiNetworks?.() ?? []
      const picker = 'networks' in result ? result : {networks:result, security:'unknown', currentHidden:false}
      diagnostics.record('info', 'wifi', 'wifi.picker', {
        networks:picker.networks.length, security:picker.security, currentHidden:!!picker.currentHidden,
      })
      return result
    },
    async scan() {
      if(closed || scan || current || stopping)throw Error('Console busy')
      const abort=new AbortController()
      candidates.clear()
      const scanStart = performance.now()
      diagnostics.record('info', 'ble', 'scan.start')
      const done=Promise.resolve().then(async()=>{
        abort.signal.throwIfAborted()
        try {
          const rows=await io.discover(path,abort.signal,row => {
            if (abort.signal.aborted) return
            candidates.add(row.id)
            panel.reportScanCandidate(row)
          })
          abort.signal.throwIfAborted()
          candidates=new Set(rows.map(row=>row.id))
          diagnostics.record('info', 'ble', 'scan.done', {count:rows.length, ms:Math.round(performance.now()-scanStart)})
          return rows
        } catch (error) {
          const failure = startupFailure(error, abort.signal.aborted ? 'START_CANCELLED' : 'BLE_UNAVAILABLE')
          diagnostics.record('warn', 'ble', 'scan.error', {code:failure.code, ms:Math.round(performance.now()-scanStart)})
          throw error
        }
      }).finally(()=>{if(scan?.abort===abort)scan=undefined})
      scan={abort,done}
      return done
    },
    async connect(input) {
      if(closed || current || stopping || !candidates.has(input.deviceId))throw Error('Select a scanned camera')
      if(scan) {
        const pendingScan = scan
        pendingScan.abort.abort()
        await pendingScan.done.catch(() => {})
      }
      if(closed || current || stopping || !candidates.has(input.deviceId))throw Error('Select a scanned camera')
      const receiverToCheck = input.networkMode === 'ap' && input.autoSwitchWifi === true && !input.localAddress ? '192.168.2.2' : input.localAddress
      validateStreamConfig({receiver:receiverToCheck,networkMode:input.networkMode,ssid:input.ssid,password:input.password,resolution:input.resolution})
      if(!['ble','sta'].includes(input.controlRoute))throw Error('Invalid control route')
      const owner:Owner={work:new AbortController(),io:new AbortController(),stopping:false}
      panel.setWifiRestoreWarning(false)
      panel.setWifiSaveWarning(false)
      current=owner
      owner.start=Promise.resolve().then(()=>start(owner,input)).catch(async error=>{
        await release(owner).catch(()=>{})
        throw error
      })
      return owner.start
    },
    stop,
    ...(avBridge ? {
      getLocalStream: () => avBridge.status(),
      async setLocalStream(opts) {
        const next = opts.enabled ? await avBridge.enable(opts.port) : await avBridge.disable()
        diagnostics.record('info', 'runtime', opts.enabled ? 'local_stream.enabled' : 'local_stream.disabled', {
          port: next.port,
        })
        return next
      },
    } : {}),
    ...(savedWifiStore ? {
      getSavedWifi: () => savedWifiMeta,
      async clearSavedWifi() {
        await savedWifiStore.clear()
        savedWifiMeta = null
        if (!closed) panel.setSavedWifi(null)
        diagnostics.record('info', 'wifi', 'wifi.saved_clear')
      },
    } : {}),
    ...(debugStore ? {
      getDebugAccess: () => debugStatus(),
      async setDebugAccess(opts) {
        if (!opts.enabled || closed) {
          await revokeDebugAccess('disabled')
          return debugStatus()
        }
        if (!panelListener) throw Error('本机控制台尚未就绪。')
        const ttlMin = opts.ttlMinutes ?? 30
        const ttlMs = io.debugLeaseTtlMs !== undefined ? io.debugLeaseTtlMs : ttlMin * 60 * 1000
        const now = Date.now()
        const expiresAtMs = now + ttlMs
        const expiresAt = new Date(expiresAtMs).toISOString()
        const url = panelListener.issueDebugUrl(expiresAtMs)
        const generation = ++debugGeneration
        if (debugTimer) { clearTimeout(debugTimer); debugTimer = undefined }
        debugTimer = setTimeout(() => {
          if (generation === debugGeneration) void revokeDebugAccess('expired')
        }, ttlMs)
        const timer: unknown = debugTimer
        if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref()
        try {
          await debugStore.write({ url, sessionId: options.sessionId, enabledAt: new Date(now).toISOString(), expiresAt })
        } catch (error) {
          if (generation === debugGeneration) await revokeDebugAccess('disabled')
          throw error
        }
        if (generation !== debugGeneration) return debugStatus()
        debugEnabled = true
        debugTtlMinutes = ttlMin
        debugExpiresAt = expiresAt
        diagnostics.record('info', 'runtime', 'debug_access.enabled', { ttlMinutes: ttlMin })
        const next = debugStatus()
        panel.setDebugAccess(next)
        return next
      },
    } : {}),
  })
  try {
    const listener=await io.listen(panel,{enable:true})
    panelListener=listener
    let closing:Promise<void>|undefined
    return {url:listener.url,close(){
      if(!closing) {
        closed=true;unbind();offSink?.()
        const revoked = revokeDebugAccess('closed')
        closing=(async()=>{
          try{await stop()}
          finally{
            await revoked
            await diagnosticSink?.flush?.().catch(()=>{})
            await avBridge?.stopStream().catch(()=>{})
            await listener.close()
          }
        })()
      }
      return closing
    }}
  } catch(error) { closed=true;unbind();offSink?.();await revokeDebugAccess('closed');await avBridge?.stopStream().catch(()=>{});throw error }
}
