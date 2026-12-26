import {webcamLease,validWebcamProfile} from './webcam.js'
import {detectDeviceProfile} from './device-profiles.js'
import {allowsConnection} from './capabilities.js'
import type {createPocketHost, HostPlatform} from './host.js'
import {readCameraApCredentials} from './livestream.js'
import {reconnectProfileSummary} from './panel-project.js'
import {privateAddress} from './panel-validate.js'
import {AP_PEER,USB_PEER,validateStreamConfig} from './stream-config.js'
import {currentUsbInterfaces,resolveConsoleIO} from './platform.js'
import type {Candidate, ConsolePlatformOptions, InjectedConsoleIO, Lease, WifiRollback} from './platform.js'
import {StartupError, startupFailure, nativeFailure} from './startup-diagnostics.js'
import type {DiagnosticCode} from './startup-diagnostics.js'
import {untilAbort,waitForRetry} from './transaction.js'
import type {DebugAccessStatus,PanelConnectInput,PanelProgress,ReconnectProfile,SavedWifiMeta} from './panel-types.js'
import type {listenPocketPanel} from './ui-server.js'

type Host = ReturnType<typeof createPocketHost>
export interface ConsoleOptions extends ConsolePlatformOptions {
  sessionId:string
  localConsole?:boolean
  /** The MCP app renders this panel in-process, without an HTTP listener or URL leases. */
  embedded?:boolean
  staRetryDelaysMs?:readonly [number, number]
  reconnectDelaysMs?:readonly [number, number, number]
  autoRecover?:boolean
  acceptsImages?:()=>boolean
  resolveCredential?:HostPlatform['resolveCredential']
  prepareSession?:(signal:AbortSignal)=>Promise<void>
  /** Shared DSH sessions move the panel between conversations; voice and observation follow it. */
  conversationId?:()=>string
}

export async function createPocketConsole(host:Host, options:ConsoleOptions, injected?:InjectedConsoleIO) {
  if(!options.sessionId.trim()) throw Error('Invalid console configuration')
  const {io,path,capabilities,usbSupported}=await resolveConsoleIO(options,injected)
  const usbInterfaces=()=>usbSupported ? currentUsbInterfaces(io) : []
  const availableUsb=(address:string)=>usbInterfaces().some(row=>row.address===address)
  const panel=host.panel
  const presetStore=io.createPresetStore?.()
  const diagnostics=panel.diagnostics
  const diagnosticSink=io.diagnosticSink?.()
  const offSink=diagnosticSink ? diagnostics.onRecord(diagnosticSink) : undefined
  if (io.runtimeInfo) {
    try {
      const info = await io.runtimeInfo(path)
      diagnostics.setRuntime(info)
    } catch { /* keep default runtime metadata */ }
  }
  const avBridge = options.embedded ? undefined : io.createLocalAvBridge?.({
    defaultPort: 14444,
    onChange(next) { panel.setLocalStream(next) },
  })
  if (avBridge) panel.setLocalStream(avBridge.status())
  const debugStore = !options.embedded && capabilities.debugAccess ? io.createDebugLeaseStore?.() : undefined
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
  const savedWifiStore = capabilities.wifiStore ? io.createSavedWifiStore?.(path) : undefined
  let savedWifiMeta: SavedWifiMeta | null = null
  let reconnectProfile: ReconnectProfile | null = null
  let closed=false
  let initialWifi: Promise<void> | undefined
  function loadInitialWifi() {
    if (!savedWifiStore || closed) return
    return initialWifi ??= (async () => {
      const meta = await savedWifiStore.loadMeta().catch(() => null)
      const profile = meta && !meta.legacy && meta.ssid
        ? await savedWifiStore.loadReconnectProfile?.(meta.ssid).catch(() => null) ?? null : null
      if (closed || savedWifiMeta || reconnectProfile) return
      savedWifiMeta = meta
      reconnectProfile = profile
      panel.setSavedWifi(meta)
      panel.setReconnectProfile(reconnectProfileSummary(profile))
    })()
  }
  // An MCP host can start at login. A USB-only sidebar never needs the credential store.
  if (!options.embedded) await loadInitialWifi()
  diagnostics.record('info', 'runtime', 'console.ready', {localConsole:!!options.localConsole})
  let scan:{abort:AbortController; done:Promise<Candidate[]>}|undefined
  let candidates=new Set<string>()
  let candidateNames=new Map<string, string>()
  type Owner={automatic?:boolean;work:AbortController; io:AbortController; lease?:Lease; start?:Promise<void>; release?:Promise<void>; stopping:boolean; switchedWifi?:WifiRollback}
  let current:Owner|undefined
  let stopping:Promise<void>|undefined
  const supportsRecovery = !!(savedWifiStore && capabilities.wifiPicker && io.wifiNetworks)
  let autoRecover = supportsRecovery && options.autoRecover === true
  let recovering: AbortController | undefined
  function cancelRecovery() {
    const job = recovering
    if (!job) return
    recovering = undefined
    job.abort()
    panel.setRecovery(null)
  }
  function startRecovery(released: Promise<void>) {
    if (recovering || !autoRecover || closed || stopping || scan) return
    const job = recovering = new AbortController()
    const signal = job.signal
    void (async () => {
      await untilAbort(released, signal)
      const delays = options.reconnectDelaysMs ?? [2000, 5000, 12000]
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (signal.aborted || closed || !autoRecover || current || scan || stopping) return
        const delay = delays[attempt - 1]
        const state = {stage:'sta_reconnect' as const, attempt, maxAttempts:3}
        panel.setRecovery({...state, nextRetryAtMs:Date.now() + delay})
        await waitForRetry(delay, signal)
        if (signal.aborted || closed || !autoRecover || current || scan || stopping) return
        panel.setRecovery(state)
        diagnostics.record('info', 'session', 'recovery.l2_attempt', {attempt})
        try {
          await panel.triggerReconnect('auto', signal)
          signal.throwIfAborted()
          diagnostics.record('info', 'session', 'recovery.l2_ok', {attempt})
          return
        } catch (error) {
          if (signal.aborted) return
          // A changed trust boundary or explicit cancellation needs operator input.
          if (error instanceof StartupError && ['RECONNECT_WIFI_CHANGED','RECONNECT_UNAVAILABLE',
              'RECONNECT_DEVICE_NOT_FOUND','START_CANCELLED','RECONNECT_BUSY'].includes(error.code)) break
        }
      }
      if (!signal.aborted) diagnostics.record('warn', 'session', 'recovery.exhausted', {stage:'sta_reconnect'})
    })().catch(() => {
      if (!signal.aborted) diagnostics.record('warn', 'session', 'recovery.exhausted', {stage:'sta_reconnect'})
    }).finally(() => {
      if (recovering === job) {
        recovering = undefined
        panel.setRecovery(null)
      }
    })
  }
  async function checkWifi(ssid:string, source:'panel'|'agent'|'auto', signal?:AbortSignal) {
    if (!capabilities.wifiPicker || !io.wifiNetworks) {
      if (source === 'auto') throw new StartupError('RECONNECT_UNAVAILABLE')
      return
    }
    try {
      const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(8000)])
      const raw = await untilAbort(io.wifiNetworks({fresh:true}), bounded)
      const networks = 'networks' in raw ? raw.networks : raw
      const selected = networks.filter(n => n.current === true)
      if (selected.some(n => n.ssid !== ssid) ||
          source === 'auto' && (selected.length !== 1 || 'currentHidden' in raw && raw.currentHidden)) {
        diagnostics.record('warn', 'wifi', 'reconnect.wifi_mismatch', {source})
        throw new StartupError('RECONNECT_WIFI_CHANGED')
      }
    } catch (error) {
      if (signal?.aborted) throw new StartupError('START_CANCELLED')
      if (error instanceof StartupError) throw error
      if (source === 'auto') throw new StartupError('RECONNECT_WIFI_CHANGED')
    }
  }
  function release(owner:Owner) {
    if(!owner.release) owner.release=(async()=>{
      try { await owner.lease?.close() }
      finally {
        owner.io.abort()
        await avBridge?.stopStream().catch(() => {})
        if (owner.switchedWifi && io.restoreWifi) {
          const restore = owner.switchedWifi
          owner.switchedWifi = undefined
          let confirmed = false
          try {
            const res = await io.restoreWifi(path, restore, AbortSignal.timeout(20000))
            confirmed = res.ok
            diagnostics.record(res.ok ? 'info' : 'warn', 'wifi', 'wifi.restore', {ok:res.ok, method:res.method, ms:res.ms})
          } catch {
            diagnostics.record('warn', 'wifi', 'wifi.restore', {ok:false, method:'error'})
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
    cancelRecovery()
    if(scan && !current) {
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
    let mounted=false, privacyPaused=false
    const signal=owner.work.signal
    let fallback:DiagnosticCode='SESSION_START'
    const connectStart = performance.now()
    const networkMode = input.networkMode ?? 'sta'
    const autoSwitchWifi = networkMode === 'ap' && input.autoSwitchWifi === true
    const restoreSsid = input.restoreSsid ?? ''
    const useSavedWifi = networkMode === 'sta' && input.useSavedWifi === true
    const rememberWifi = networkMode === 'sta' && input.rememberWifi === true
    const savedProfileSsid = networkMode === 'sta' ? input.ssid : ''
    const wired = networkMode === 'usb_rndis'
    const webcam = networkMode === 'usb_webcam'
    const savedDeviceKey = wired || webcam ? null : io.deviceKey ? io.deviceKey(input.deviceId) : input.deviceId
    const savedDeviceName = webcam ? 'DJI Pocket 3' : candidateNames.get(input.deviceId) ?? 'Pocket'
    const pwdSource = networkMode !== 'sta' ? 'none' : useSavedWifi ? 'saved' : input.useKeychainPassword === true ? 'keychain' : 'manual'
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
        if (!io.joinCameraWifi || !io.restoreWifi) throw new StartupError('WIFI_SWITCH_FAILED')
        // Resolve model modalities before switching to the camera AP.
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
        fallback = 'WIFI_SWITCH_FAILED'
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
          diagnostics.record('info', 'wifi', 'wifi.switch_ok', {
            method: joined.method, joinMs: joined.joinMs, dhcpMs: joined.dhcpMs,
          })
        } catch (error) {
          diagnostics.record('error', 'wifi', 'wifi.switch_fail', switchMeta ?? { ok: false })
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
      if (wired && !availableUsb(receiverAddress)) throw new StartupError('FORM_INVALID')
      let cameraIp = wired ? USB_PEER : networkMode === 'ap' ? AP_PEER : input.publisher
      if (webcam) {
        const profile={resolution:input.resolution,fps:input.fps ?? 30,audio:input.webcamAudio ?? false}
        if (!io.openWebcam || !validWebcamProfile(profile)) throw new StartupError('FORM_INVALID')
        const source=await io.openWebcam(path,profile,owner.io.signal).catch(error=>{
          throw nativeFailure(error) ?? new StartupError(signal.aborted?'START_CANCELLED':'WEBCAM_UNAVAILABLE')
        })
        const peer=input.webcamDeviceId
        owner.lease=await webcamLease(source,profile,io.cropWebcam ? (bytes,r,s)=>io.cropWebcam!(path,bytes,r,s) : undefined,
          peer ? s=>io.openWebcamBle!(path,peer,AbortSignal.any([owner.io.signal,s])) : undefined)
      } else owner.lease=await io.launch(path,{enable:true,deviceId:input.deviceId,localAddress:receiverAddress,
        publisher:input.publisher, maximumDelayMs:effectiveMaxDelayMs,
        trace:entry=>diagnostics.trace(entry),
        confirmPublisher:networkMode==='sta' && !input.publisher
          ? async (address, permission) => {
            if (permission.aborted || signal.aborted || current!==owner || closed || owner.stopping ||
                owner.io.signal.aborted || io.interfaces().some(row=>row.address===address)) return false
            if (!panel.setDetectedPublisher(address,signal)) return false
            cameraIp = address
            return true
          } : undefined},owner.io.signal)
      diagnostics.record('info', 'runtime', 'helper.ready', {ms:Math.round(performance.now()-launchStart)})
      signal.throwIfAborted()
      if (owner.automatic) {
        await checkWifi(device.ssid, 'auto', signal)
        signal.throwIfAborted()
      }
      const deviceProfile = detectDeviceProfile(savedDeviceName)
      const platform:HostPlatform={bridge:owner.lease.bridge,presetStore,sdMedia:undefined,
        acceptsImages:()=>options.acceptsImages?.() ?? false,
        resolveCredential:options.resolveCredential ?? (()=>{throw Error('Speech credentials unavailable')})}
      if (!webcam && capabilities.sdReadOnly && !input.paired && input.sdReadOnly !== false && io.createSdMedia &&
          (networkMode === 'ap' || input.controlRoute === 'sta')) {
        // The runtime exposes this only after the native publisher and DUML identity checks.
        platform.sdMedia = () => {
          if (!mounted || closed || signal.aborted || current !== owner || owner.stopping || privacyPaused ||
              !cameraIp || !privateAddress(cameraIp) || cameraIp === receiverAddress ||
              (wired && !availableUsb(receiverAddress)) ||
              io.interfaces().some(row=>row.address === cameraIp)) return
          return io.createSdMedia!({cameraIp, localAddress:receiverAddress, confirmed:true})
        }
        if (io.normalizePhoto) platform.normalizePhoto = (bytes,s) => io.normalizePhoto!(path,bytes,s)
      }
      fallback='START_FAILED'
      await host.startOnBridge(device,platform,{controlRoute:networkMode==='ap' ? 'sta' : input.controlRoute,localConsole:!!options.localConsole,
        deviceProfile,
        autoPublisher:networkMode==='sta' && !input.publisher,
        frameDelayMs:effectiveMaxDelayMs,
        staRetryDelaysMs:options.staRetryDelaysMs,
        ...(options.conversationId ? {conversationId:options.conversationId} : {}),
        onRecovery(state) {
          if (current === owner && !closed) panel.setRecovery(state)
        },
        onVideoFrame(jpeg) { avBridge?.pushFrame(jpeg) },
        onCameraAudio(chunk) { avBridge?.pushAudio(chunk) },
        onPrivacyPauseChanged(paused, teardown) {
          // Teardown closes every media sink, but only an actual privacy request vetoes L2.
          if (!teardown) {
            privacyPaused = paused
            if (paused) cancelRecovery()
          }
          avBridge?.setPaused?.(paused)
        },
        progress(stage:PanelProgress){
          if(!signal.aborted && current===owner) {
            diagnostics.record('info', 'session', 'stage', {stage, elapsedMs:Math.round(performance.now()-connectStart)})
            panel.setProgress(stage)
          }
        },
        closed(reason){
          const wasLive = mounted && !closed && !owner.stopping && current === owner && !signal.aborted
          if (wasLive) panel.setProgress('error')
          const released = release(owner)
          void released.catch(()=>{})
          if (wasLive && reason === 'unexpectedDrop' && !input.paired && !privacyPaused && networkMode === 'sta' &&
              input.controlRoute === 'sta' && savedWifiMeta && !savedWifiMeta.legacy &&
              savedProfileSsid && savedWifiMeta.ssid === savedProfileSsid && savedDeviceKey &&
              reconnectProfile?.deviceKey === savedDeviceKey && reconnectProfile.controlRoute === 'sta') {
            startRecovery(released)
          }
        }})
      signal.throwIfAborted()
      mounted=true
      if (rememberWifi && savedWifiStore && !useSavedWifi) {
        try {
          savedWifiMeta = await savedWifiStore.save(device.ssid, device.password, AbortSignal.any([signal,AbortSignal.timeout(8000)]))
          if (!closed) panel.setSavedWifi(savedWifiMeta)
          diagnostics.record('info', 'wifi', 'wifi.saved_store', { ok: true, hasPassword: savedWifiMeta.hasPassword })
        } catch {
          if (!closed && current === owner) panel.setWifiSaveWarning(true)
          diagnostics.record('warn', 'wifi', 'wifi.saved_store', { ok: false })
        }
      }
      // Retain only the single latest STA profile bound to the OS-vault saved Wi-Fi record.
      // Never persist Wi-Fi SSID/password, AP mode, autoSwitchWifi, or multi-device history.
      if (!owner.automatic && networkMode === 'sta' && input.controlRoute !== 'uvc' && savedWifiStore && savedDeviceKey && savedProfileSsid &&
          (rememberWifi || useSavedWifi) && savedWifiMeta && !savedWifiMeta.legacy &&
          savedWifiMeta.ssid === savedProfileSsid) {
        try {
          const savedProfile = await savedWifiStore.saveReconnectProfile?.(savedProfileSsid, {
            deviceKey: savedDeviceKey,
            deviceName: savedDeviceName,
            localAddress: receiverAddress,
            resolution: input.resolution,
            ...(input.bitrateKbps !== undefined ? { bitrateKbps: input.bitrateKbps } : {}),
            ...(input.fps !== undefined ? { fps: input.fps } : {}),
            ...(input.bitrateAdaptive !== undefined ? { bitrateAdaptive: input.bitrateAdaptive } : {}),
            ...(input.copy2Sd !== undefined ? { copy2Sd: input.copy2Sd } : {}),
            controlRoute: input.controlRoute,
            ...(input.publisher ? { publisher: input.publisher } : {}),
            ...(effectiveMaxDelayMs !== undefined ? { maximumDelayMs: effectiveMaxDelayMs } : {}),
            savedAt: new Date().toISOString(),
          })
          if (savedProfile) {
            reconnectProfile = savedProfile
            if (!closed) panel.setReconnectProfile(reconnectProfileSummary(reconnectProfile))
            diagnostics.record('info', 'session', 'reconnect.profile_saved', {
              resolution: savedProfile.resolution, controlRoute: savedProfile.controlRoute,
            })
          }
        } catch {
          diagnostics.record('warn', 'session', 'reconnect.profile_save_failed')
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
    capabilities:{...capabilities,usbRndis:usbSupported,debugAccess:!!debugStore},
    usbInterfaces,
    async interfaces(){
      const rows = io.interfaces()
      diagnostics.record('info', 'wifi', 'interfaces', {count:rows.length})
      return rows
    },
    async wifiNetworks(){
      if (!capabilities.wifiPicker) return []
      if (options.embedded) await loadInitialWifi()
      const result = await io.wifiNetworks?.() ?? []
      const picker = 'networks' in result ? result : {networks:result, security:'unknown', currentHidden:false}
      diagnostics.record('info', 'wifi', 'wifi.picker', {
        networks:picker.networks.length, security:picker.security, currentHidden:!!picker.currentHidden,
      })
      return result
    },
    async scan() {
      cancelRecovery()
      if(!capabilities.bridgeReady) throw new StartupError('HELPER_START')
      if(closed || scan || current || stopping)throw Error('Console busy')
      const abort=new AbortController()
      candidates.clear()
      candidateNames.clear()
      const scanStart = performance.now()
      diagnostics.record('info', 'ble', 'scan.start')
      const done=Promise.resolve().then(async()=>{
        abort.signal.throwIfAborted()
        try {
          const rows=await io.discover(path,abort.signal,row => {
            if (abort.signal.aborted) return
            candidates.add(row.id)
            candidateNames.set(row.id, row.name)
            panel.reportScanCandidate(row)
          })
          abort.signal.throwIfAborted()
          candidates=new Set(rows.map(row=>row.id))
          candidateNames=new Map(rows.map(row=>[row.id, row.name]))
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
      cancelRecovery()
      const usb=input.networkMode==='usb_rndis', webcam=input.networkMode==='usb_webcam'
      if(closed || current || stopping || (!usb && !webcam && !candidates.has(input.deviceId)))throw Error('Select a scanned camera')
      const peer=input.webcamDeviceId
      if (peer!==undefined && (!webcam || !io.openWebcamBle || !candidates.has(peer) ||
          detectDeviceProfile(candidateNames.get(peer)).id!=='pocket3')) throw new StartupError('FORM_INVALID')
      if(!allowsConnection(usb ? {...capabilities,usbRndis:availableUsb(input.localAddress)} : capabilities,input))
        throw new StartupError('FORM_INVALID')
      if (usb) {
        if (input.maximumDelayMs!==undefined || input.publisher!==undefined || input.controlRoute!=='sta')
          throw new StartupError('FORM_INVALID')
        input={...input,deviceId:'usb_rndis'}
      }
      const receiverToCheck = input.networkMode === 'ap' && input.autoSwitchWifi === true && !input.localAddress ? '192.168.2.2' : input.localAddress
      validateStreamConfig({receiver:receiverToCheck,networkMode:input.networkMode,ssid:input.ssid,password:input.password,resolution:input.resolution,fps:input.fps})
      if(!webcam && !['ble','sta'].includes(input.controlRoute))throw Error('Invalid control route')
      const owner:Owner={work:new AbortController(),io:new AbortController(),stopping:false}
      panel.setWifiRestoreWarning(false)
      panel.setWifiSaveWarning(false)
      current=owner
      // Stop must own the connection even while the scan is releasing the radio.
      const pendingScan = scan
      owner.start=Promise.resolve().then(async()=>{
        if(pendingScan) {
          pendingScan.abort.abort()
          await pendingScan.done.catch(()=>{})
        }
        owner.work.signal.throwIfAborted()
        return start(owner,input)
      }).catch(async error=>{
        await release(owner).catch(()=>{})
        throw error
      })
      return owner.start
    },
    async reconnect(opts = {}) {
      const source = opts.source ?? 'panel'
      const callerSignal = opts.signal
      const automatic = source === 'auto'
      if (automatic) {
        if (!autoRecover || !recovering || recovering.signal !== callerSignal) throw new StartupError('RECONNECT_UNAVAILABLE')
      } else cancelRecovery()
      callerSignal?.throwIfAborted()
      if (!capabilities.bridgeReady) throw new StartupError('HELPER_START')
      if (!capabilities.wifiStore || !savedWifiStore) throw new StartupError('RECONNECT_UNAVAILABLE')
      if (options.embedded && !automatic) {
        await loadInitialWifi()
        callerSignal?.throwIfAborted()
      }
      if (closed) throw new StartupError('START_CANCELLED')
      if (current || scan || stopping) throw new StartupError('RECONNECT_BUSY')
      // Security invariants for controlled reconnect (shared by panel one-click button and pocket_reconnect):
      // 1. STA-only: NEVER allow AP mode or autoSwitchWifi (must never disrupt DSH's active host network).
      // 2. Single latest record only: never accept arbitrary SSID/password/deviceId or retain multi-device history;
      //    connecting a new camera or new Wi-Fi always requires explicit operator entry in the panel.
      // 3. Exact deviceKey binding: BLE 07/47 sends OS-vault Wi-Fi credentials to the selected peripheral, so
      //    reconnect strictly matches the previously bound opaque deviceKey and never matches by name or picks first.
      if (!savedWifiMeta || savedWifiMeta.legacy || !savedWifiMeta.ssid) {
        throw new StartupError('RECONNECT_UNAVAILABLE')
      }
      const meta = savedWifiMeta
      const ssid = meta.ssid
      const profile = reconnectProfile ?? await savedWifiStore.loadReconnectProfile?.(ssid).catch(() => null) ?? null
      if (!profile || !profile.deviceKey || savedWifiMeta !== meta) throw new StartupError('RECONNECT_UNAVAILABLE')
      if (automatic) {
        const signal = AbortSignal.any([callerSignal!, AbortSignal.timeout(8000)])
        const fresh = await untilAbort(savedWifiStore.loadMeta(), signal)
        const stored = await untilAbort(savedWifiStore.loadReconnectProfile?.(ssid) ?? Promise.resolve(null), signal)
        if (!fresh || fresh.legacy || fresh.ssid !== ssid || fresh.savedAt !== meta.savedAt ||
            !stored || stored.deviceKey !== profile.deviceKey || stored.ssidHash !== profile.ssidHash ||
            stored.savedAt !== profile.savedAt || stored.controlRoute !== 'sta' || profile.controlRoute !== 'sta')
          throw new StartupError('RECONNECT_UNAVAILABLE')
      }
      reconnectProfile = profile
      await checkWifi(ssid, source, callerSignal)
      if (current || scan || stopping || closed || savedWifiMeta !== meta || reconnectProfile !== profile)
        throw new StartupError('START_CANCELLED')

      const liveIfaces = io.interfaces().filter(row => privateAddress(row.address))
      let localAddress: string | undefined
      if (profile.localAddress && liveIfaces.some(row => row.address === profile.localAddress)) {
        localAddress = profile.localAddress
      } else if (liveIfaces.length === 1) {
        localAddress = liveIfaces[0].address
      } else {
        diagnostics.record('warn', 'wifi', 'reconnect.interface_unavailable', { source, count: liveIfaces.length })
        throw new StartupError('RECONNECT_INTERFACE_UNAVAILABLE')
      }

      const owner: Owner = { automatic, work: new AbortController(), io: new AbortController(), stopping: false }
      const onCallerAbort = () => {
        owner.work.abort()
        if (!owner.lease) owner.io.abort()
      }
      if (callerSignal) {
        if (callerSignal.aborted) throw new StartupError('START_CANCELLED')
        callerSignal.addEventListener('abort', onCallerAbort, { once: true })
      }
      panel.setWifiRestoreWarning(false)
      panel.setWifiSaveWarning(false)
      current = owner
      diagnostics.record('info', 'session', 'reconnect.start', {
        source, resolution: profile.resolution, controlRoute: profile.controlRoute,
      })

      owner.start = Promise.resolve().then(async () => {
        owner.work.signal.throwIfAborted()
        const scanStart = performance.now()
        let rows: Candidate[]
        try {
          rows = await untilAbort(io.discover(path, owner.work.signal), owner.work.signal)
        } catch (error) {
          const failure = startupFailure(error, owner.work.signal.aborted ? 'START_CANCELLED' : 'BLE_UNAVAILABLE')
          diagnostics.record('warn', 'ble', 'reconnect.scan_error', { source, code: failure.code, ms: Math.round(performance.now() - scanStart) })
          throw failure
        }
        owner.work.signal.throwIfAborted()
        const matches = rows.filter(row => (io.deviceKey ? io.deviceKey(row.id) : row.id) === profile.deviceKey)
        const matched = matches[0]
        if (!matched || matches.length !== 1) {
          diagnostics.record('warn', 'ble', 'reconnect.device_not_found', {
            source, found: rows.length, ms: Math.round(performance.now() - scanStart),
          })
          throw new StartupError('RECONNECT_DEVICE_NOT_FOUND')
        }
        candidates = new Set(rows.map(row => row.id))
        candidateNames = new Map(rows.map(row => [row.id, row.name]))
        diagnostics.record('info', 'ble', 'reconnect.device_matched', { source, ms: Math.round(performance.now() - scanStart) })

        if (automatic) await checkWifi(ssid, source, owner.work.signal)
        owner.work.signal.throwIfAborted()
        if (savedWifiMeta !== meta || reconnectProfile !== profile) throw new StartupError('RECONNECT_UNAVAILABLE')
        const staInput: PanelConnectInput = {
          deviceId: matched.id,
          localAddress,
          networkMode: 'sta',
          autoSwitchWifi: false,
          ssid,
          password: '',
          useSavedWifi: true,
          rememberWifi: false,
          resolution: profile.resolution,
          ...(profile.bitrateKbps !== undefined ? { bitrateKbps: profile.bitrateKbps } : {}),
          ...(profile.fps !== undefined ? { fps: profile.fps } : {}),
          ...(profile.bitrateAdaptive !== undefined ? { bitrateAdaptive: profile.bitrateAdaptive } : {}),
          ...(automatic ? { copy2Sd: false } : profile.copy2Sd !== undefined ? { copy2Sd: profile.copy2Sd } : {}),
          controlRoute: profile.controlRoute,
          ...(profile.publisher && profile.publisher !== localAddress ? { publisher: profile.publisher } : {}),
          requireNewPairing: false,
          maximumDelayMs: profile.maximumDelayMs ?? 600,
        }
        if (!allowsConnection(capabilities, staInput)) throw new StartupError('RECONNECT_UNAVAILABLE')
        if (!staInput.publisher) panel.beginAutoPublisher(localAddress)
        panel.setProgress('connecting')
        return start(owner, staInput)
      }).catch(async error => {
        await release(owner).catch(() => {})
        throw error
      }).finally(() => {
        callerSignal?.removeEventListener('abort', onCallerAbort)
      })
      return owner.start
    },
    stop,
    ...(supportsRecovery ? {
      getAutoRecover: () => autoRecover,
      setAutoRecover(enabled:boolean) {
        autoRecover = enabled === true
        if (!autoRecover) cancelRecovery()
      },
    } : {}),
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
      getReconnectProfile: () => reconnectProfileSummary(reconnectProfile),
      async clearSavedWifi() {
        cancelRecovery()
        if (options.embedded) await initialWifi
        await savedWifiStore.clear()
        savedWifiMeta = null
        reconnectProfile = null
        if (!closed) {
          panel.setSavedWifi(null)
          panel.setReconnectProfile(null)
        }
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
    const listener=options.embedded ? undefined : await io.listen(panel,{enable:true})
    panelListener=listener
    let closing:Promise<void>|undefined
    let listening:Promise<string>|undefined
    return {
      get url() { return panelListener?.url ?? '' },
      /** An embedded panel can later serve a loopback client of the same shared session. */
      ensureListener():Promise<string> {
        if (closed) return Promise.reject(Error('Console closed'))
        if (panelListener) return Promise.resolve(panelListener.url)
        listening ??= io.listen(panel,{enable:true}).then(async next=>{
          if (closed) { await next.close().catch(()=>{}); throw Error('Console closed') }
          panelListener=next
          return next.url
        })
        void listening.catch(()=>{ listening=undefined })
        return listening
      },
      close(){
      if(!closing) {
        closed=true;cancelRecovery();unbind()
        const revoked = revokeDebugAccess('closed')
        closing=(async()=>{
          try{await stop()}
          finally{
            await revoked
            offSink?.()
            await diagnosticSink?.flush?.().catch(()=>{})
            await avBridge?.stopStream().catch(()=>{})
            await listening?.catch(()=>{})
            await panelListener?.close()
          }
        })()
      }
      return closing
    }}
  } catch(error) { closed=true;unbind();offSink?.();await revokeDebugAccess('closed');await avBridge?.stopStream().catch(()=>{});throw error }
}
