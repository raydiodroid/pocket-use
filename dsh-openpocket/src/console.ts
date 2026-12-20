import {allowsConnection} from './capabilities.js'
import type {createPocketHost, HostPlatform} from './host.js'
import {readCameraApCredentials} from './livestream.js'
import {reconnectProfileSummary} from './panel-project.js'
import {privateAddress} from './panel-validate.js'
import {validateStreamConfig} from './stream-config.js'
import {resolveConsoleIO} from './platform.js'
import type {Candidate, ConsolePlatformOptions, InjectedConsoleIO, Lease, WifiRollback} from './platform.js'
import {StartupError, startupFailure} from './startup-diagnostics.js'
import type {DiagnosticCode} from './startup-diagnostics.js'
import {untilAbort} from './transaction.js'
import type {DebugAccessStatus,PanelConnectInput,PanelProgress,ReconnectProfile,SavedWifiMeta} from './panel-types.js'
import type {listenPocketPanel} from './ui-server.js'

type Host = ReturnType<typeof createPocketHost>
export interface ConsoleOptions extends ConsolePlatformOptions {
  sessionId:string
  localConsole?:boolean
  acceptsImages?:()=>boolean
  resolveCredential?:HostPlatform['resolveCredential']
  prepareSession?:(signal:AbortSignal)=>Promise<void>
}

export async function createPocketConsole(host:Host, options:ConsoleOptions, injected?:InjectedConsoleIO) {
  if(!options.sessionId.trim()) throw Error('Invalid console configuration')
  const {io,path,capabilities}=await resolveConsoleIO(options,injected)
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
  const debugStore = capabilities.debugAccess ? io.createDebugLeaseStore?.() : undefined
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
  if (savedWifiStore) {
    savedWifiMeta = await savedWifiStore.loadMeta().catch(() => null)
    panel.setSavedWifi(savedWifiMeta)
    if (savedWifiMeta && !savedWifiMeta.legacy && savedWifiMeta.ssid) {
      reconnectProfile = await savedWifiStore.loadReconnectProfile?.(savedWifiMeta.ssid).catch(() => null) ?? null
    }
    panel.setReconnectProfile(reconnectProfileSummary(reconnectProfile))
  }
  diagnostics.record('info', 'runtime', 'console.ready', {localConsole:!!options.localConsole})
  let scan:{abort:AbortController; done:Promise<Candidate[]>}|undefined
  let closed=false
  let candidates=new Set<string>()
  let candidateNames=new Map<string, string>()
  type Owner={work:AbortController; io:AbortController; lease?:Lease; start?:Promise<void>; release?:Promise<void>; stopping:boolean; switchedWifi?:WifiRollback}
  let current:Owner|undefined
  let stopping:Promise<void>|undefined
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
    let mounted=false
    const signal=owner.work.signal
    let fallback:DiagnosticCode='SESSION_START'
    const connectStart = performance.now()
    const networkMode = input.networkMode ?? 'sta'
    const autoSwitchWifi = networkMode === 'ap' && input.autoSwitchWifi === true
    const restoreSsid = input.restoreSsid ?? ''
    const useSavedWifi = networkMode === 'sta' && input.useSavedWifi === true
    const rememberWifi = networkMode === 'sta' && input.rememberWifi === true
    const savedProfileSsid = networkMode === 'sta' ? input.ssid : ''
    const savedDeviceKey = io.deviceKey?.(input.deviceId) ?? input.deviceId
    const savedDeviceName = candidateNames.get(input.deviceId) ?? 'Pocket 3'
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
      owner.lease=await io.launch(path,{enable:true,deviceId:input.deviceId,localAddress:receiverAddress,
        publisher:input.publisher, maximumDelayMs:effectiveMaxDelayMs,
        trace:entry=>diagnostics.trace(entry),
        confirmPublisher:networkMode==='sta' && !input.publisher
          ? async (address, permission) => {
            if (permission.aborted || signal.aborted || current!==owner || closed || owner.stopping ||
                owner.io.signal.aborted || io.interfaces().some(row=>row.address===address)) return false
            return panel.setDetectedPublisher(address,signal)
          } : undefined},owner.io.signal)
      diagnostics.record('info', 'runtime', 'helper.ready', {ms:Math.round(performance.now()-launchStart)})
      signal.throwIfAborted()
      const platform:HostPlatform={bridge:owner.lease.bridge,
        acceptsImages:()=>options.acceptsImages?.() ?? false,
        resolveCredential:options.resolveCredential ?? (()=>{throw Error('Speech credentials unavailable')})}
      fallback='START_FAILED'
      await host.startOnBridge(device,platform,{controlRoute:networkMode==='ap' ? 'sta' : input.controlRoute,localConsole:!!options.localConsole,
        autoPublisher:networkMode==='sta' && !input.publisher,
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
      if (networkMode === 'sta' && savedWifiStore && savedDeviceKey && savedProfileSsid &&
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
    capabilities,
    async interfaces(){
      const rows = io.interfaces()
      diagnostics.record('info', 'wifi', 'interfaces', {count:rows.length})
      return rows
    },
    async wifiNetworks(){
      if (!capabilities.wifiPicker) return []
      const result = await io.wifiNetworks?.() ?? []
      const picker = 'networks' in result ? result : {networks:result, security:'unknown', currentHidden:false}
      diagnostics.record('info', 'wifi', 'wifi.picker', {
        networks:picker.networks.length, security:picker.security, currentHidden:!!picker.currentHidden,
      })
      return result
    },
    async scan() {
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
      if(closed || current || stopping || !candidates.has(input.deviceId))throw Error('Select a scanned camera')
      if(!allowsConnection(capabilities,input)) throw new StartupError('FORM_INVALID')
      const receiverToCheck = input.networkMode === 'ap' && input.autoSwitchWifi === true && !input.localAddress ? '192.168.2.2' : input.localAddress
      validateStreamConfig({receiver:receiverToCheck,networkMode:input.networkMode,ssid:input.ssid,password:input.password,resolution:input.resolution})
      if(!['ble','sta'].includes(input.controlRoute))throw Error('Invalid control route')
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
      const source = opts.source === 'agent' ? 'agent' : 'panel'
      const callerSignal = opts.signal
      callerSignal?.throwIfAborted()
      if (!capabilities.bridgeReady) throw new StartupError('HELPER_START')
      if (!capabilities.wifiStore || !savedWifiStore) throw new StartupError('RECONNECT_UNAVAILABLE')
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
      const profile = reconnectProfile ?? await savedWifiStore.loadReconnectProfile?.(savedWifiMeta.ssid).catch(() => null) ?? null
      if (!profile) throw new StartupError('RECONNECT_UNAVAILABLE')
      reconnectProfile = profile

      if (capabilities.wifiPicker && io.wifiNetworks) {
        try {
          const wifiRaw = callerSignal ? await untilAbort(io.wifiNetworks(), callerSignal) : await io.wifiNetworks()
          const networks = Array.isArray(wifiRaw) ? wifiRaw : wifiRaw?.networks ?? []
          const currentWifi = networks.find(n => n.current && typeof n.ssid === 'string' && n.ssid.length > 0)
          if (currentWifi && currentWifi.ssid !== savedWifiMeta.ssid) {
            diagnostics.record('warn', 'wifi', 'reconnect.wifi_mismatch', { source })
            throw new StartupError('RECONNECT_WIFI_CHANGED')
          }
        } catch (error) {
          if (error instanceof StartupError) throw error
          if (callerSignal?.aborted) throw new StartupError('START_CANCELLED')
        }
      }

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

      const owner: Owner = { work: new AbortController(), io: new AbortController(), stopping: false }
      const onCallerAbort = () => owner.work.abort()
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
          rows = await io.discover(path, owner.work.signal)
        } catch (error) {
          const failure = startupFailure(error, owner.work.signal.aborted ? 'START_CANCELLED' : 'BLE_UNAVAILABLE')
          diagnostics.record('warn', 'ble', 'reconnect.scan_error', { source, code: failure.code, ms: Math.round(performance.now() - scanStart) })
          throw failure
        }
        owner.work.signal.throwIfAborted()
        const matched = rows.find(row => (io.deviceKey?.(row.id) ?? row.id) === profile.deviceKey)
        if (!matched) {
          diagnostics.record('warn', 'ble', 'reconnect.device_not_found', {
            source, found: rows.length, ms: Math.round(performance.now() - scanStart),
          })
          throw new StartupError('RECONNECT_DEVICE_NOT_FOUND')
        }
        candidates = new Set(rows.map(row => row.id))
        candidateNames = new Map(rows.map(row => [row.id, row.name]))
        diagnostics.record('info', 'ble', 'reconnect.device_matched', { source, ms: Math.round(performance.now() - scanStart) })

        const staInput: PanelConnectInput = {
          deviceId: matched.id,
          localAddress,
          networkMode: 'sta',
          autoSwitchWifi: false,
          ssid: savedWifiMeta.ssid,
          password: '',
          useSavedWifi: true,
          rememberWifi: false,
          resolution: profile.resolution,
          ...(profile.bitrateKbps !== undefined ? { bitrateKbps: profile.bitrateKbps } : {}),
          ...(profile.fps !== undefined ? { fps: profile.fps } : {}),
          ...(profile.bitrateAdaptive !== undefined ? { bitrateAdaptive: profile.bitrateAdaptive } : {}),
          ...(profile.copy2Sd !== undefined ? { copy2Sd: profile.copy2Sd } : {}),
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
