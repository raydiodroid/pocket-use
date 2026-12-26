import { hasLiveVideo } from './webcam.js'
import { allowsConnection, controllerCapabilities, panelCapabilities } from './capabilities.js'
import { deviceSummary } from './device-profiles.js'
import { version, buildId } from './release.js'
import type { HardwareBridge, UiAction, ViewState } from './bridge.js'
import { createDiagnosticLog } from './diagnostic-log.js'
import { debugSummary, panelSettings, reconnectProfileSummary, sanitizeAttitude, sanitizeDeviceTelemetry, savedWifiSummary } from './panel-project.js'
import type {
  DebugAccessStatus, LocalStreamStatus, PanelAttitude, PanelCapabilities, PanelConnectionController,
  PanelDeviceControlHandler, PanelDeviceTelemetry, PanelImage, PanelOptions, PanelProgress,
  PanelTelemetry, PanelRecovery, PanelRecoveryState, ReconnectProfileSummary, SavedWifiMeta,
} from './panel-types.js'
import { parseDeviceControlPayload, privateAddress, validConnection } from './panel-validate.js'
import { publicDiagnostic, startupFailure, StartupError } from './startup-diagnostics.js'
import type { DiagnosticCode, PublicDiagnostic } from './startup-diagnostics.js'
import { pickerNetworks } from './wifi-networks.js'
import type { PanelWifiPicker } from './wifi-networks.js'

export type {
  DebugAccessStatus, LocalStreamStatus, PanelAttitude, PanelConnectInput, PanelConnectionController,
  PanelDeviceControlHandler, PanelDeviceControlRequest, PanelDeviceTelemetry, PanelImage, PanelOptions,
  PanelProgress, PanelTelemetry, PanelWifiNetwork, SavedWifiMeta,
} from './panel-types.js'

const startingStages: readonly PanelProgress[] = ['connecting','keychain','ap-prepare','wifi-switch','arming','pair-request','pairing','entering','wifi','rtmp','starting','waiting']
const cameraId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const connectionPaths = new Set(['/api/interfaces','/api/wifi-networks','/api/scan','/api/connect','/api/reconnect','/api/auto-recover','/api/stop','/api/diagnostics','/api/diagnostics/clear','/api/local-stream','/api/debug-access','/api/saved-wifi','/api/device-control'])
type Audience = 'public' | 'main' | 'debug' | 'paired'
const debugPaths = new Set(['/api/device-control','/api/stop','/api/diagnostics'])
const pairedPaths = new Set(['/api/interfaces','/api/scan','/api/connect','/api/stop','/api/device-control'])
const debugActions = new Set<UiAction>([
  'emergencyStop', 'stopWatch', 'center', 'interrupt', 'toggleLayout', 'togglePreview',
  'nudgeLeft', 'nudgeRight', 'nudgeUp', 'nudgeDown',
  'steerLeft', 'steerRight', 'steerUp', 'steerDown', 'steerStop', 'selfie',
])

async function readPost(req:Request, limit:number):Promise<Record<string,unknown>|Response> {
  if (req.method !== 'POST') return response(405)
  if (req.headers.get('X-Pocket-Use-Action') !== '1' || req.headers.get('Content-Type')?.split(';')[0] !== 'application/json') return response(415)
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
  let lastViewerTouchMs = -Infinity
  // A viewer can attach to an already running MCP session. Only the tab that
  // started an in-flight scan or connection may stop it implicitly on teardown;
  // once connected, the shared session outlives individual thread panels.
  let embeddedOwner: AbortSignal | undefined
  function releaseEmbedded() { void stopController().catch(() => {}) }
  function setEmbeddedOwner(next?: AbortSignal) {
    embeddedOwner?.removeEventListener('abort', releaseEmbedded)
    embeddedOwner = next
    next?.addEventListener('abort', releaseEmbedded, { once: true })
  }
  let publisherSelection:{receiver:string; detected?:string}|undefined
  const candidates=new Set<string>()
  let liveCandidates:{id:string;name:string;rssi:number|null}[]=[]
  let dbfs:number|null=null, attitude:PanelAttitude|null=null, device:PanelDeviceTelemetry|null=null
  let deviceControl:PanelDeviceControlHandler|undefined
  let localStream:LocalStreamStatus|undefined
  let debugAccess:DebugAccessStatus|undefined
  let savedWifi:SavedWifiMeta|null|undefined
  let reconnectProfile:ReconnectProfileSummary|null|undefined
  let reconnectNotice = ''
  let recovery: PanelRecovery | null = null
  let deviceProfile: ReturnType<typeof deviceSummary> | null = null
  const candidateProfiles = (rows: readonly {id:string; name:string}[]) =>
    Object.fromEntries(rows.map(row => [row.id, deviceSummary(row.name)]))
  let wifiSaveWarning = false, wifiRestoreWarning = false
  let capabilities: PanelCapabilities | undefined
  let usbPresent = false
  function usbAddresses(owner:PanelConnectionController) {
    if (!capabilities?.usbRndis || !owner.usbInterfaces) return
    try { return new Set(owner.usbInterfaces().map(row=>row.address)) } catch { return new Set<string>() }
  }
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
    if (next === 'connected') setEmbeddedOwner()
    if (next==='idle' || next==='stopping' || next==='error') {
      setEmbeddedOwner()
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
    reconnectNotice=''
  }
  function clearScan() {
    scanGeneration=generation
    candidates.clear()
    liveCandidates=[]
  }
  function stopController():Promise<void> {
    setEmbeddedOwner()
    if (stopping) return stopping
    const owner=connection
    if (!owner) return Promise.resolve()
    const hadStream = stage === 'connected' || hasLiveVideo(view)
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
    const features = configure && capabilities
      ? panelCapabilities({...capabilities,usbRndis:capabilities.usbRndis && usbPresent},local) : undefined
    const debug = features?.debugAccess ? (debugAccess ?? connection?.getDebugAccess?.()) : undefined
    const savedWifiSupported = features?.wifiStore
    const saved = savedWifiSupported ? (savedWifi !== undefined ? savedWifi : connection?.getSavedWifi?.() ?? null) : undefined
    const reconnect = savedWifiSupported ? (reconnectProfile !== undefined ? reconnectProfile : connection?.getReconnectProfile?.() ?? null) : undefined
    const recoveryState: PanelRecoveryState = local ? {
      recovery, ...(savedWifiSupported && connection?.getAutoRecover ? {autoRecover:connection.getAutoRecover()} : {}),
    } : {}
    const conversation = local || audience === 'public'
    return { epoch, revision, ...(conversation ? {artVersion} : {}), previewVersion, previewGeneration,
      hasPreview: !!preview, interactive: input.size > 0 && !halted,
      audience, sessionScope, handedOff,
      ...(local || audience === 'debug' ? {release:{version,buildId}} : {}),
      ...(local || audience === 'debug' ? { diagnostics: diagnostics.meta() } : {}),
      ...(stream ? { localStream: stream } : {}),
      ...(debug ? { debugAccess: debugSummary(debug) } : {}),
      ...(savedWifiSupported ? { savedWifi:savedWifiSummary(saved), reconnectProfile:reconnectProfileSummary(reconnect) } : {}),
      ...recoveryState,
      ...(local && reconnectNotice ? { reconnectNotice } : {}),
      ...(local && wifiSaveWarning ? {wifiSaveWarning:true} : {}),
      ...(features?.wifiAutoSwitch && wifiRestoreWarning ? {wifiRestoreWarning:true} : {}),
      connection:{available:!!features?.bridgeReady,stage,generation,scanGeneration,
        ...(features ? {capabilities:features} : {}),
        ...(configure && stage === 'scanning' && liveCandidates.length ? {candidates: liveCandidates, candidateProfiles:candidateProfiles(liveCandidates)} : {}),
        ...(deviceProfile ? {deviceProfile} : {}),
        ...(configure && connectionError ? {error:publicDiagnostic(connectionError,'START_FAILED')} : {}),
        ...(configure && publisherSelection?.detected ? {detectedPublisher:publisherSelection.detected} : {})},
      telemetry:{dbfs,attitude,...(device ? {device:local ? device : {...device,presetPoses:undefined}} : {})},
      view: { layout: view.layout, muted: view.muted, watching: view.watching, previewVisible: view.previewVisible,
        privacyPaused: view.privacyPaused === true,
        ...(streamOutcome ? {streamOutcome} : {}),
        ...(directPreview ? {directPreview:true} : {}),
        ...(view.networkMode ? {networkMode:view.networkMode} : {}),
        ...(view.webcam ? {webcam:local ? view.webcam : {...view.webcam,controls:[],readback:undefined}} : {}),
        ...(local && view.webcam && !view.privacyPaused && view.webcamState ? {webcamState:view.webcamState} : {}),
        ...(local && view.webcam && !view.privacyPaused && view.webcamTelemetry ? {webcamTelemetry:view.webcamTelemetry} : {}),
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
    if (closed || !queuedPreview || view.privacyPaused || !hasLiveVideo(view)) {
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
      if (hasLiveVideo(next) || next.networkMode === 'usb_rndis' && next.sta === 'connected') streamOutcome = undefined
      else if (view.networkMode === 'usb_rndis' && view.sta === 'connected' && next.sta === 'disconnected' && stage !== 'stopping')
        streamOutcome = 'interrupted'
      else if (next.rtmp === 'stopped' && hasLiveVideo(view) && stage !== 'stopping') {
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
            `--pocket-use-preview\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.byteLength}\r\n\r\n`,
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
    const res = response(200, stream, 'multipart/x-mixed-replace; boundary=pocket-use-preview')
    res.headers.set('X-Pocket-Use-Preview-Epoch', String(epoch))
    res.headers.set('X-Pocket-Use-Preview-Generation', String(previewGeneration))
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

  async function handleDeviceControl(req: Request, audience: Audience) {
    const data = await readPost(req, 2048)
    if (data instanceof Response) return data
    const handler = deviceControl
    if (halted || !handler || !Number.isSafeInteger(data.epoch) || data.epoch !== epoch) {
      return json({ message: '控制会话未就绪或已切换。' }, 409)
    }
    const parsed = parseDeviceControlPayload(data)
    if (!parsed) return json({ message: '设备控制参数无效。' }, 400)
    if (parsed.scope === 'webcam' && (audience!=='main' || !capabilities?.usbWebcam || !view.webcam)) return response(403)
    if (view.webcam && audience!=='main' && parsed.scope==='privacy' && !parsed.paused) return response(403)
    if (view.webcam && parsed.scope!=='webcam' && parsed.scope!=='privacy') return response(409)
    if (parsed.scope === 'gimbal' && ('joystick' in parsed || 'action' in parsed)) {
      const stop = 'action' in parsed || (parsed.joystick.x === 0 && parsed.joystick.y === 0)
      if (!acceptSteerOrder(data.steerOrder, audience, stop)) return response(409)
    }
    if (audience === 'debug' && (
      parsed.scope === 'privacy' && !parsed.paused ||
      parsed.scope === 'camera' && (parsed.input.action || parsed.input.allowStreamInterrupt || parsed.input.captureMode)
    )) return response(403)
    try {
      const result = await handler(parsed, req.signal)
      return json({ ok: true, applied: result.applied, status: panelSettings(result.status),
        ...(parsed.scope==='webcam'?{notes:result.notes??[],webcamMatch:result.webcamMatch}:{}) })
    } catch (error) {
      return json({ message: audience === 'main' && error instanceof Error ? error.message : '设备控制未获相机确认。' }, 503)
    }
  }

  async function handleLocalStream(req: Request, owner: PanelConnectionController, before: number) {
    if (req.method === 'GET') {
      const current = localStream ?? owner.getLocalStream?.()
      return current ? json(current) : response(404)
    }
    const data = await readPost(req, 512)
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

  async function handleDebugAccess(req: Request, owner: PanelConnectionController) {
    if (req.method === 'GET') {
      const current = debugAccess ?? owner.getDebugAccess?.()
      return current ? json(debugSummary(current)) : response(404)
    }
    const data = await readPost(req, 256)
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

  async function handleSavedWifi(req: Request, owner: PanelConnectionController) {
    if (req.method === 'GET') {
      if (savedWifi === undefined && !owner.getSavedWifi) return response(404)
      const current = savedWifi !== undefined ? savedWifi : owner.getSavedWifi?.() ?? null
      return json({ savedWifi: savedWifiSummary(current) })
    }
    const data = await readPost(req, 64)
    if (data instanceof Response) return data
    if (!owner.clearSavedWifi) return response(404)
    if (Object.keys(data).length !== 1 || data.action !== 'clear') return json({ message: '已保存 Wi-Fi 操作参数无效。' }, 400)
    try {
      await owner.clearSavedWifi()
      if (closed || owner !== connection) return response(409)
      savedWifi = null
      reconnectProfile = null
      changed()
      return json({ savedWifi: null })
    } catch {
      return json({ message: '清除已保存 Wi-Fi 失败。' }, 500)
    }
  }

  async function handleWifiNetworks(req: Request, owner: PanelConnectionController, features: PanelCapabilities | undefined) {
    if (req.method !== 'GET') return response(405)
    try {
      const result = await owner.wifiNetworks?.() ?? []
      if (closed || owner !== connection) return response(409)
      const picker: PanelWifiPicker = 'networks' in result ? result : { networks: result, security: 'unknown', currentHidden: false }
      const rows = pickerNetworks(picker.networks)
      const res = json(rows)
      res.headers.set('X-Pocket-Use-Wifi-Security', picker.security === 'wpa2' || picker.security === 'wpa3' ? picker.security : 'unknown')
      res.headers.set('X-Pocket-Use-Wifi-Current-Hidden', picker.currentHidden === true ? '1' : '0')
      res.headers.set('X-Pocket-Use-Keychain-Available', features?.wifiLookup && picker.keychainAvailable !== false ? '1' : '0')
      res.headers.set('X-Pocket-Use-Auto-Wifi-Available', features?.wifiAutoSwitch && picker.autoWifiAvailable !== false ? '1' : '0')
      return res
    } catch { return response(503) }
  }

  async function handleInterfaces(req: Request, owner: PanelConnectionController, audience: Audience) {
    if (req.method !== 'GET') return response(405)
    try {
      const rows = await owner.interfaces()
      const wired = audience === 'main' ? usbAddresses(owner) : undefined
      if (wired && connection === owner && usbPresent !== (wired.size>0)) {
        usbPresent = wired.size>0
        changed()
      }
      return json(rows.filter(row => privateAddress(row.address)).slice(0, 128)
        .map(row => ({ name: audience === 'paired' ? '本机' : String(row.name).slice(0, 100), address: row.address,
          ...(wired?.has(row.address) ? {usbRndis:true} : {}) })))
    } catch { return response(503) }
  }

  async function handleScan(owner: PanelConnectionController, data: Record<string, unknown>, tab?: AbortSignal) {
    if (Object.keys(data).length !== 1) return response(400)
    setEmbeddedOwner(tab)
    invalidate()
    clearScan()
    const current = generation
    progress('scanning')
    try {
      const rows = await owner.scan()
      if (generation !== current || closed) return response(409)
      const found = rows.filter(r => cameraId.test(r.id) && typeof r.name === 'string').slice(0, 128)
        .map(({ id, name, rssi }) => ({ id, name: name.slice(0, 128), rssi: typeof rssi === 'number' && Number.isFinite(rssi) ? rssi : null }))
      for (const row of found) candidates.add(row.id)
      progress('idle')
      return json({ generation, scanGeneration, candidates: found, candidateProfiles:candidateProfiles(found) })
    } catch (error) {
      if (generation !== current || closed) return response(409)
      return connectFailure(error, 'BLE_UNAVAILABLE', 503)
    }
  }

  async function handleConnect(owner: PanelConnectionController, features: PanelCapabilities, data: Record<string, unknown>, audience: Audience, tab?: AbortSignal) {
    if (data.scanGeneration !== undefined && data.scanGeneration !== scanGeneration) return response(409)
    if (audience !== 'main' && (data.networkMode === 'usb_rndis' || data.networkMode === 'usb_webcam')) return response(403)
    if (audience === 'paired' && (data.autoSwitchWifi || data.restoreSsid || data.useSavedWifi ||
        data.useKeychainPassword || data.rememberWifi)) return response(403)
    const input = validConnection(data, candidates)
    // Only the controller input needs these fields while activation is pending.
    data.ssid = ''; data.password = ''
    if (input && audience !== 'main') { input.sdReadOnly = false; input.paired = true }
    if (!input || !allowsConnection(panelCapabilities(features,audience === 'main'), input) ||
        (input.networkMode === 'usb_rndis' && usbAddresses(owner)?.has(input.localAddress) === false)) return connectFailure(null, 'FORM_INVALID', 400)
    setEmbeddedOwner(tab)
    invalidate()
    const current = generation
    streamOutcome = undefined
    directPreview = input.networkMode === 'ap' || input.networkMode === 'usb_rndis' || input.networkMode === 'usb_webcam'
    publisherSelection = !directPreview && !input.publisher ? { receiver: input.localAddress } : undefined
    connecting = true
    progress('connecting')
    try {
      await owner.connect(input)
      if (current !== generation || closed) return response(409)
      progress('connected')
      return response(204)
    } catch (error) {
      if (current !== generation || closed) return response(409)
      return connectFailure(error, 'START_FAILED', 503)
    } finally {
      input.ssid = ''; input.password = ''
      if (current === generation) connecting = false
    }
  }

  async function triggerReconnect(source: 'panel' | 'agent' | 'auto', signal?: AbortSignal, tab?: AbortSignal): Promise<void> {
    if (closed) throw new StartupError('START_CANCELLED')
    const owner = connection, features = capabilities
    if (!owner || !features?.bridgeReady) throw new StartupError('HELPER_START')
    if (!features.wifiStore || !owner.reconnect) throw new StartupError('RECONNECT_UNAVAILABLE')
    if (stopping || connecting || !['idle', 'error'].includes(stage)) throw new StartupError('RECONNECT_BUSY')
    if (source !== 'auto') setEmbeddedOwner(tab)
    invalidate()
    const current = generation
    streamOutcome = undefined
    directPreview = false
    connecting = true
    reconnectNotice = source === 'auto' ? '' : source === 'agent'
      ? 'AI 正在重连上次的相机（仅 STA，不切换本机网络）…'
      : '正在一键重连上次的相机（仅 STA）…'
    progress('scanning')
    try {
      await owner.reconnect({ source, signal })
      if (current !== generation || closed) throw new StartupError('START_CANCELLED')
      reconnectNotice = ''
      progress('connected')
    } catch (error) {
      const failure = startupFailure(error, signal?.aborted ? 'START_CANCELLED' : 'START_FAILED')
      if (current === generation && !closed) {
        reconnectNotice = ''
        showConnectionFailure(failure)
      }
      throw failure
    } finally {
      if (current === generation) {
        connecting = false
        if (reconnectNotice) { reconnectNotice = ''; changed() }
      }
    }
  }

  async function handleReconnect(data: Record<string, unknown>, signal: AbortSignal, tab?: AbortSignal) {
    if (Object.keys(data).length !== 1) return response(400)
    const before = generation
    try {
      await triggerReconnect('panel', signal, tab)
      return response(204)
    } catch (error) {
      if (closed || generation > before + 1) return response(409)
      return json(publicDiagnostic(error, 'START_FAILED'), 503)
    }
  }

  async function routeConnection(path: string, req: Request, audience: Audience, tab?: AbortSignal) {
    const features = capabilities
    if ((path === '/api/debug-access' && !features?.debugAccess) ||
        ((path === '/api/saved-wifi' || path === '/api/reconnect') && !features?.wifiStore) ||
        (path === '/api/wifi-networks' && !features?.wifiPicker)) return response(404)
    if (path === '/api/diagnostics') {
      return req.method === 'GET' ? json(diagnostics.snapshot()) : response(405)
    }
    if (path === '/api/diagnostics/clear') {
      const data = await readPost(req, 64)
      if (data instanceof Response) return data
      if (Object.keys(data).length) return response(400)
      try { await diagnostics.clear() } catch { return response(500) }
      return response(204)
    }
    if (path === '/api/device-control') return handleDeviceControl(req, audience)
    const owner = connection, before = generation
    if (!owner) return response(503)
    const ownerRoutes: Record<string, () => Promise<Response>> = {
      '/api/local-stream': () => handleLocalStream(req, owner, before),
      '/api/debug-access': () => handleDebugAccess(req, owner),
      '/api/saved-wifi': () => handleSavedWifi(req, owner),
      '/api/wifi-networks': () => handleWifiNetworks(req, owner, features),
      '/api/interfaces': () => handleInterfaces(req, owner, audience),
    }
    if (Object.hasOwn(ownerRoutes, path)) return ownerRoutes[path]()
    const data = await readPost(req, path === '/api/connect' ? 2048 : 256)
    if (data instanceof Response) return data
    if (closed || owner !== connection || tab?.aborted) return response(409)
    if (path === '/api/auto-recover') {
      if (audience !== 'main' || !features?.wifiStore || !features.wifiPicker || !owner.setAutoRecover) return response(404)
      if (Object.keys(data).length !== 1 || typeof data.enabled !== 'boolean') return response(400)
      owner.setAutoRecover(data.enabled)
      changed()
      return response(204)
    }
    if (path === '/api/stop') {
      if (Object.keys(data).length) return response(400)
      try { await stopController(); return response(204) }
      catch (error) { return json(publicDiagnostic(error, 'STREAM_STOP'), 503) }
    }
    if (!features?.bridgeReady) return json(publicDiagnostic(null, 'HELPER_START'), 503)
    const canConnectWhileScanning = path === '/api/connect' && stage === 'scanning' && candidates.size > 0
    if (stopping || connecting || before !== generation || data.generation !== generation ||
        (!['idle', 'error'].includes(stage) && !canConnectWhileScanning)) return response(409)
    if (path === '/api/reconnect') return handleReconnect(data, req.signal, tab)
    return path === '/api/scan' ? handleScan(owner, data, tab) : handleConnect(owner, features, data, audience, tab)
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

  async function route(req: Request, audience: Audience, tab?: AbortSignal): Promise<Response> {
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
      return routeConnection(path,req,audience,tab)
    }
    if (path === '/api/action') {
      const event = await readPost(req,256)
      if (event instanceof Response) return event
      if (view.webcam && audience!=='main' && event.action==='togglePrivacy') return response(403)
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
    if (path === '/api/state') {
      lastViewerTouchMs = performance.now()
      return json(clientState(audience))
    }
    if (path === '/api/events') {
      lastViewerTouchMs = performance.now()
      return events(req.signal,audience)
    }
    if (path === '/api/preview') {
      lastViewerTouchMs = performance.now()
      if (view.privacyPaused || !hasLiveVideo(view) || !preview) return response(404)
      // The query is a cache key. An SSE notification can be older than the
      // latest frame by the time this GET reaches the panel.
      const image = response(200, new Uint8Array(preview), 'image/jpeg')
      image.headers.set('X-Pocket-Use-Preview-Version', String(previewVersion))
      image.headers.set('X-Pocket-Use-Preview-Epoch', String(epoch))
      image.headers.set('X-Pocket-Use-Preview-Generation', String(previewGeneration))
      return image
    }
    if (path === '/api/preview-stream') {
      if (view.privacyPaused || !hasLiveVideo(view)) return response(404)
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
      const resources = '../native/panel-assets.mjs'
      const {readPanelAsset} = await import(resources)
      assets.set(name, await readPanelAsset(name))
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
    // For the authenticated in-process app adapter only. Never expose as an HTTP route.
    handleEmbedded: (request:Request, tab:AbortSignal)=>route(request,'main',tab),
    // The paired transport verifies the external origin before adapting the request.
    handlePaired: (request:Request)=>route(request,'paired'),
    isEmbeddedOwner: (tab: AbortSignal) => embeddedOwner === tab,
    isBusy: () => Boolean(stopping || connecting || recovery || (stage !== 'idle' && stage !== 'error')),
    hasActiveViewers: (windowMs = 5000) => viewers.size > 0 || previewStreams.size > 0 || (performance.now() - lastViewerTouchMs < windowMs),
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
      usbPresent = capabilities.usbRndis && (usbAddresses(controller)?.size ?? 1) > 0
      connection=controller
      changed()
      return () => {
        if (connection!==controller) return
        setEmbeddedOwner()
        capabilities = undefined
        connection=undefined;recovery=null;localStream=undefined;debugAccess=undefined;savedWifi=undefined;reconnectProfile=undefined;deviceControl=undefined;invalidate();clearScan();resetTelemetry();stage='idle';changed()
      }
    },
    connectionStatus() {
      const currentReconnect = reconnectProfile !== undefined ? reconnectProfile : connection?.getReconnectProfile?.() ?? null
      const panelOpen = !!connection
      return {
        stage,
        panelOpen,
        ...(panelOpen ? {
          reconnectAvailable: Boolean(capabilities?.bridgeReady && capabilities?.wifiStore && reconnectProfileSummary(currentReconnect)),
        } : {}),
        lastError: connectionError ? publicDiagnostic(connectionError, 'START_FAILED') : null,
      }
    },
    triggerReconnect,
    setDeviceProfile(profile: ReturnType<typeof deviceSummary> | null) {
      if (closed) return
      deviceProfile = profile && {id:profile.id, displayName:profile.displayName, verified:profile.verified}
      changed()
    },
    setRecovery(state: PanelRecovery | null) {
      if (closed) return
      recovery = state
      changed()
    },
    beginAutoPublisher(receiver: string) {
      if (closed || !connecting || !privateAddress(receiver)) return
      publisherSelection = { receiver }
    },
    setReconnectProfile(next: ReconnectProfileSummary | null | undefined) {
      if (closed) return
      reconnectProfile = next ? reconnectProfileSummary(next) : next
      changed()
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
      if (update.attitude!==undefined) attitude = sanitizeAttitude(update.attitude)
      if (update.device!==undefined) device = sanitizeDeviceTelemetry(update.device)
      if (!telemetryTimer) telemetryTimer=setTimeout(()=>{telemetryTimer=undefined;changed()},100)
    },
    setPreview(id: string, jpeg: Uint8Array) {
      if (closed || view.privacyPaused || view.previewId !== id || !hasLiveVideo(view) || !jpeg.length || jpeg.length > 8 * 1024 * 1024) return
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
      setEmbeddedOwner()
      capabilities = undefined
      clearTimeout(diagTimer); diagTimer = undefined; offDiagnostics()
      connection=undefined;recovery=null;localStream=undefined;debugAccess=undefined;savedWifi=undefined;reconnectProfile=undefined;deviceControl=undefined;invalidate();clearScan();resetTelemetry()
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
