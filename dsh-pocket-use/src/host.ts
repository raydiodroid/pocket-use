import type { BleLink, CropRegion, HardwareBridge, InputMode, MediaListener, PcmChunk, UiAction, VideoFrame } from './bridge.js'
import { appPresenceFrame, openDatalink, repeatAppPresence } from './datalink.js'
import { createDiagnosticLog } from './diagnostic-log.js'
import type { DiagnosticLevel } from './diagnostic-log.js'
import { ObservationGate } from './observation.js'
import type { WatchOptions } from './observation.js'
import { createCordisConversation } from './cordis-session.js'
import type { CordisSessionContext, MainPart } from './cordis-session.js'
import type { Observation, Status } from './types.js'
import { waitForWebcam } from './webcam.js'
import { createLivestream } from './livestream.js'
import { AP_PEER, USB_PEER, validateStreamConfig } from './stream-config.js'
import type { DeviceConsent } from './livestream.js'
import type { StreamConfig } from './stream-config.js'
import { createOpenAICompatibleSpeech, createOpenAICompatibleCaption } from './providers/openai-compat.js'
import type { OpenAICompatibleSpeechConfig, ProviderTransport } from './providers/openai-compat.js'
import { mediaAccess } from './sd-media.js'
import { mountPocket } from './runtime.js'
import { pcmRms } from './speech.js'
import { motionLimits } from './commands.js'
import type { SpeechProvider } from './speech.js'
import { StartupError, nativeFailure, startupFailure } from './startup-diagnostics.js'
import type { DiagnosticCode } from './startup-diagnostics.js'
import { untilAbort } from './transaction.js'
import { createPocketPanel } from './ui-server.js'
import type { PanelOptions, PanelProgress } from './panel-types.js'
import { prepareVisionInput, selectVisionFrames } from './vision.js'
import type { VisionEndpoint } from './vision.js'

import { platformFields, validatePlatformConfig } from './platform-config.js'
import type { PlatformConfig } from './platform-config.js'

export interface PluginConfig extends PlatformConfig {
  speech?: OpenAICompatibleSpeechConfig
  vision?: VisionEndpoint & {baseUrl: string}
  controlRoute?: 'ble'|'sta'
  input?: InputMode
  profile?: '480p'|'720p'|'1080p'
  sessionScope?: 'bound'|'shared'
  delayMs?: number
  jitterMs?: number
  watchOptions?: Partial<WatchOptions>
}
export interface HostPlatform {
  sdMedia?(): import('./sd-media.js').SdMediaReader | undefined
  normalizePhoto?(bytes:Uint8Array, signal:AbortSignal): Promise<Uint8Array>
  presetStore?: import('./presets.js').PresetStore
  bridge: HardwareBridge
  acceptsImages(sessionId: string): boolean
  modelLink?(sessionId: string): Status['modelLink']
  resolveCredential: ProviderTransport['resolveCredential']
  speechProvider?: SpeechProvider
  fetch?: typeof globalThis.fetch
  composeMontage?(frames: readonly VideoFrame[], signal: AbortSignal): Promise<Uint8Array>
  cropImage?(jpeg: Uint8Array, region: CropRegion, signal: AbortSignal): Promise<Uint8Array>
  readImage?: PanelOptions['readImage']
  interruptMotion?(): void
  quiet?(): boolean
}
export interface HostContext extends CordisSessionContext {
  pocketUsePlatform?: HostPlatform
  attachments?: {saveImage(input: {mediaType: 'image/jpeg'; data: Uint8Array}, options?: {signal: AbortSignal}): Promise<Observation['attachment']>}
  emit?(event: string, payload: object): unknown
}
type Activate = DeviceConsent & {sessionId: string; signal?: AbortSignal}
export type StartOptions = Activate & Omit<StreamConfig,'resolution'> & {deviceId: string; resolution?: '480p'|'720p'|'1080p'|'4k'}
export interface ConnectionHooks {
  deviceProfile?: Status['deviceProfile']
  autoPublisher?: boolean
  controlRoute: 'ble'|'sta'|'uvc'
  localConsole: boolean
  frameDelayMs?: number
  progress(stage: PanelProgress): void
  closed(reason?: 'unexpectedDrop'): void
  staRetryDelaysMs?: readonly [number, number]
  onRecovery?(state: import('./panel-types.js').PanelRecovery | null): void
  onVideoFrame?(jpeg: Uint8Array): void
  onCameraAudio?(chunk: PcmChunk): void
  onPrivacyPauseChanged?(paused: boolean, teardown?: boolean): void
  /** The conversation currently holding the panel. Voice replies and observation wakes follow it. */
  conversationId?(): string
}
type Mounted = Awaited<ReturnType<typeof mountPocket>>
interface DeviceRun {
  abort: AbortController
  id: string
  ready: Promise<void>
  stopUnconfirmed: boolean
  mounted?: Mounted
}

function fields(value: unknown, allowed: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(k => !allowed.includes(k))) throw new Error('Invalid PocketUse configuration fields.')
}
function required(value: unknown) { return typeof value === 'string' && value.trim().length > 0 }
export function validatePluginConfig(config: PluginConfig) {
  fields(config, [...platformFields,'speech','vision','controlRoute','input','profile','sessionScope','delayMs','jitterMs','watchOptions'])
  validatePlatformConfig(config)
  if (!['ble','sta'].includes(config.controlRoute ?? 'ble') || !['camera_mic','user_mic','both'].includes(config.input ?? 'camera_mic')
    || !['480p','720p','1080p'].includes(config.profile ?? '480p')
    || !['bound','shared'].includes(config.sessionScope ?? 'bound')
    || ![config.delayMs ?? 2000,config.jitterMs ?? 300].every(x => Number.isFinite(x) && x >= 0 && x <= 60000))
    throw new Error('Invalid device or timing configuration.')
  if (config.watchOptions !== undefined) {
    fields(config.watchOptions, ['threshold','cooldownMs','maxPerMinute'])
    new ObservationGate('validate', config.watchOptions)
  }
  const noCredential = {resolveCredential: () => new Headers()}
  if (config.speech !== undefined) {
    fields(config.speech, ['baseUrl','credentialRef','sttModel','sttMode','ttsModel','voice','outputRateHz'])
    createOpenAICompatibleSpeech(config.speech, noCredential)
  }
  if (config.vision !== undefined) {
    fields(config.vision, ['baseUrl','model','credentialRef'])
    if (!required(config.vision.model) || !required(config.vision.credentialRef)) throw new Error('Invalid vision configuration.')
    createOpenAICompatibleCaption(config.vision.baseUrl, noCredential)
  }
  return structuredClone(config)
}

class Pictures {
  private latest?: VideoFrame
  private changes: ObservationGate
  constructor(epoch: string, options?: Partial<WatchOptions>) {
    this.changes = new ObservationGate(epoch, options)
    this.changes.enable(true)
  }
  private waiters = new Set<() => void>()
  add(f: VideoFrame) {
    if (!f.jpeg.length || f.jpeg.length > 4*1024*1024) return
    if (this.latest && f.received.atMs <= this.latest.received.atMs) return
    this.latest = {...f, jpeg: f.jpeg.slice(), ...(f.lumaGrid ? { lumaGrid: f.lumaGrid.slice() } : {})}
    this.changes.sample(this.latest, true)
    for (const notify of this.waiters) notify()
  }
  latestLumaGrid(): { grid: Uint8Array; atMs: number } | null {
    if (!this.latest?.lumaGrid?.length) return null
    return { grid: this.latest.lumaGrid.slice(), atMs: this.latest.received.atMs }
  }
  get hasCaptureBound() {
    return this.latest && Number.isFinite(this.latest.captureEarliestMs)
  }
  clear() {
    this.latest = undefined
    this.changes.enable(true)
  }
  async select(view: 'stable'|'recent', after: number|null, clock: HardwareBridge['lifecycle'], signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted()
      const now = clock.now()
      const changes = view === 'recent' ? selectVisionFrames(this.changes.history(), now, after, view, 5000) : []
      const frames = changes.length ? changes : selectVisionFrames(this.latest ? [this.latest] : [], now, after, view, 5000)
      if (frames.length) return frames
      let notify!: () => void
      const received = new Promise<void>(resolve => { notify = resolve; this.waiters.add(notify) })
      try { await untilAbort(received, signal) } finally { this.waiters.delete(notify) }
    }
  }
}

export function createPocketHost(ctx: HostContext, settings: PluginConfig = {}) {
  const config = validatePluginConfig(settings)
  const diagnostics = createDiagnosticLog()
  const panel = createPocketPanel({
    diagnostics,
    readImage: (ref, signal) => ctx.pocketUsePlatform?.readImage?.(ref,signal) ?? Promise.resolve(null),
  })
  let profile = config.profile ?? '480p'
  let sessionScope: 'bound' | 'shared' = config.sessionScope ?? 'bound'
  panel.setSessionScope(sessionScope)
  const videoListeners = new Set<(jpeg: Uint8Array) => void>()
  let run: DeviceRun | undefined
  let disposed = false

  async function activate(opts: Activate, device: StartOptions | {link: BleLink; media: MediaListener}, supplied?: HostPlatform, gui?: ConnectionHooks) {
    if (disposed || run || opts.execute !== true || opts.confirmRisk !== true || !required(opts.sessionId))
      throw new Error('Select one main session and explicitly confirm device operation.')
    const platform: HostPlatform | undefined = supplied
      ? { ...ctx.pocketUsePlatform, ...supplied }
      : ctx.pocketUsePlatform
    if (!platform || (!gui?.localConsole && !ctx.attachments)) throw new Error('DSH attachments and PocketUse platform bridge required.')
    const store = ctx.attachments
    const bridge = platform.bridge
    const transport: ProviderTransport = {resolveCredential: ref => platform.resolveCredential(ref), fetch:platform.fetch}
    const speech = platform.speechProvider ?? (config.speech ? createOpenAICompatibleSpeech(config.speech, transport) : undefined)
    const vision = config.vision ? { endpoint: config.vision, caption: createOpenAICompatibleCaption(config.vision.baseUrl, transport) } : undefined
    const owner: DeviceRun = {id:opts.sessionId, abort:new AbortController(), ready: Promise.resolve(), stopUnconfirmed:false}
    const signal = opts.signal ? AbortSignal.any([opts.signal,owner.abort.signal]) : owner.abort.signal
    signal.throwIfAborted()
    const consent = {execute:true,confirmRisk:true}
    const conversation = createCordisConversation(ctx, gui?.conversationId ? () => gui.conversationId!() : owner.id)
    run = owner
    owner.ready = (async () => {
      const off: (()=>void)[] = []
      let link: BleLink | undefined, media: MediaListener | undefined
      let live: ReturnType<typeof createLivestream> | undefined
      let existingSta: Awaited<ReturnType<typeof openDatalink>> | undefined
      let apDirect = false
      const wantsWebcam = 'deviceId' in device && device.networkMode === 'usb_webcam'
      const webcam = wantsWebcam ? bridge.webcam : undefined
      const usb = 'deviceId' in device && device.networkMode === 'usb_rndis'
      let ownedByRuntime = false, cleaned = false
      let mounted: Mounted | undefined
      let sd: ReturnType<typeof mediaAccess> | undefined
      let privacyPaused = false
      let privacyEpoch = 0
      let privacyAbort = new AbortController()
      const pictures = new Pictures(bridge.lifecycle.now().epoch, config.watchOptions)
      const applyPrivacyPause = (paused: boolean, teardown = false) => {
        const next = paused === true
        if (privacyPaused === next) return
        privacyPaused = next
        if (next) {
          privacyEpoch++
          sd?.clear()
          privacyAbort.abort()
          pictures.clear()
          panel.clearPreview()
          if (gui) panel.telemetry({ dbfs: null })
        } else privacyAbort = new AbortController()
        gui?.onPrivacyPauseChanged?.(next, teardown)
        diagnostics.record('info', 'session', 'session.privacy_pause', { paused: next })
      }
      const clear = (reason?: 'unexpectedDrop') => {
        if (cleaned) return
        cleaned = true
        for (const fn of off.splice(0).reverse()) fn()
        panel.clearPreview()
        if (gui) {
          panel.telemetry({attitude:null,dbfs:null,device:null})
        }
        if (run === owner) run = undefined
        if (gui?.deviceProfile) panel.setDeviceProfile(null)
        gui?.closed(reason)
      }
      const report = (text: string, source?: 'gimbal') => {
        if (mounted && source !== 'gimbal') mounted.present({subtitle:text})
        ctx.emit?.('pocket-use/status', {message:text})
        if (source === 'gimbal') ctx.emit?.('pocket-use/gimbal', {message:text})
      }
      let failureCode: DiagnosticCode='SESSION_START'
      let terminal: StartupError | undefined
      let offStartupLifecycle: (()=>void) | undefined
      const reception = {tcp:false,published:false,video:false,audio:false,earlyVideo:false,earlyAudio:false}
      try {
        let actualProfile = profile
        if ('deviceId' in device) {
          const cfg = {receiver:device.receiver,networkMode:device.networkMode,ssid:device.ssid,password:device.password,resolution:device.resolution ?? profile,
            bitrateKbps:device.bitrateKbps,fps:device.fps,bitrateAdaptive:device.bitrateAdaptive,copy2Sd:device.copy2Sd,requireNewPair:device.requireNewPair}
          validateStreamConfig(cfg)
          if (!required(device.deviceId)) throw new Error('Select a camera first.')
          actualProfile = cfg.resolution
          const handleStartupAction = (action: UiAction) => {
            if (action === 'emergencyStop') owner.abort.abort()
          }
          off.push(bridge.display.onAction(handleStartupAction), panel.display.onAction(handleStartupAction))
          const startingEpoch = bridge.lifecycle.now().epoch
          if (usb && !bridge.ap) throw new StartupError('STA_HANDSHAKE')
          const unusedLink:BleLink = {
            async subscribeNotifications() { return () => {} },
            async armNotifications() {},
            async writeFFF5() { throw new Error('BLE unused in direct mode') },
            async disconnect() {},
          }
          if (wantsWebcam) {
            if (!webcam || device.deviceId!=='usb_webcam') throw new StartupError('WEBCAM_UNAVAILABLE')
            media=webcam.media
            link=unusedLink
            off.push(webcam.onClose(error=>{
              terminal=nativeFailure(error) ?? new StartupError('WEBCAM_DISCONNECTED')
              diagnostics.record('warn','session','webcam.closed',{code:terminal.code})
              owner.abort.abort()
            }))
            gui?.progress('waiting')
            await waitForWebcam(webcam,signal)
          } else if ((cfg.networkMode === 'ap' || usb) && bridge.ap) {
            apDirect = true
            offStartupLifecycle = bridge.lifecycle.onEvent(e => {
              if (ownedByRuntime) return
              if (e.epoch !== startingEpoch || e.type === 'memoryPressure' ||
                  e.type === 'foreground' && !e.active || e.type === 'thermal' && (e.level === 'critical' || e.level === 'serious') ||
                  e.type === 'link' && !e.connected && (e.link === 'sta' || e.link === 'rtmp')) owner.abort.abort()
            })
            gui?.progress('connecting')
            failureCode = 'STA_HANDSHAKE'
            const apOpenStart = performance.now()
            diagnostics.record('info', 'sta', usb ? 'usb.open_start' : 'ap.open_start', { receiver: cfg.receiver })
            media = await bridge.ap.open(signal, usb ? USB_PEER : AP_PEER)
            const socket = await media.openStaControl!(signal)
            signal.throwIfAborted()
            gui?.progress('starting')
            // Hand the live socket to the runtime after startup. A subsequent stop must
            // leave it available for the final bounded brake, even when the caller aborts.
            const opening = new AbortController()
            const cancelOpening = () => opening.abort()
            signal.addEventListener('abort', cancelOpening, {once:true})
            try {
              existingSta = await openDatalink(socket, consent, opening.signal, () => {},
                () => owner.abort.abort(), entry => diagnostics.trace(entry))
            } finally { signal.removeEventListener('abort', cancelOpening) }
            diagnostics.record('info', 'sta', usb ? 'usb.datalink_ok' : 'ap.datalink_ok', { ms: Math.round(performance.now() - apOpenStart) })
            signal.throwIfAborted()
            // File-transfer mode has a verified DUML peer, not an RTMP or webcam stream.
            if (!usb) {
              const epoch = bridge.lifecycle.now().epoch
              let gotVideo = false, firstFrameReady!: () => void
              const videoReceived = new Promise<void>(resolve => { firstFrameReady = resolve })
              const liveviewStart = performance.now()
              off.push(media.onFrame(f => {
                if (f.received.epoch === epoch && f.jpeg.length && !gotVideo) {
                  gotVideo = true
                  diagnostics.record('info', 'media', 'ap.first_video', { ms: Math.round(performance.now() - liveviewStart) })
                  firstFrameReady()
                }
              }))
              failureCode = 'AP_LIVEVIEW_TIMEOUT'
              const presenceSeq = 0x7a01
              diagnostics.record('info', 'duml', 'ap.liveview_tx', { cmd: '00/88', seq: '0x7a01' })
              await existingSta.write(appPresenceFrame(presenceSeq), signal)
              off.push(repeatAppPresence(presenceSeq, () => !gotVideo && !signal.aborted && !!existingSta, (frame, seq) => {
                diagnostics.record('info', 'duml', 'ap.liveview_tx', { cmd: '00/88', seq: '0x' + seq.toString(16), retry: true })
                return existingSta!.write(frame, signal)
              }))
              gui?.progress('waiting')
              const timeout = AbortSignal.timeout(15000)
              try { await untilAbort(videoReceived, AbortSignal.any([signal, timeout])) }
              catch (error) {
                if (timeout.aborted && !signal.aborted) throw new StartupError('AP_LIVEVIEW_TIMEOUT')
                throw error
              }
            }
            link = unusedLink
            for (const fn of off.splice(0)) fn()
          } else {
            // A stream already present during BLE setup cannot belong to our start request.
            let startIssued=false
            offStartupLifecycle=bridge.lifecycle.onEvent(e => {
              if (e.epoch === startingEpoch && e.type==='rtmpPhase') {
                diagnostics.record(e.phase==='failed'?'error':'info', 'rtmp', 'rtmp.phase',
                  {phase:e.phase, ...(e.phase==='failed' && e.code ? {code:e.code} : {})})
                if(gui?.autoPublisher && !startIssued && e.phase!=='failed' && !terminal) {
                  terminal=new StartupError('RTMP_EARLY')
                  owner.abort.abort()
                  return
                }
                if(e.phase==='tcp') reception.tcp=true
                if(e.phase==='published') {reception.tcp=true;reception.published=true}
                if(e.phase==='failed' && !terminal) {
                  const native=nativeFailure({code:e.code})
                  terminal=new StartupError(native?.code.startsWith('RTMP_') ? native.code : 'RTMP_PIPE',reception)
                  owner.abort.abort()
                }
                return
              }
              // During mount, the runtime owns link cleanup. Its normal rollback also emits link:false.
              if (ownedByRuntime) return
              if(e.epoch===startingEpoch && e.type==='link' && !e.connected && !terminal) {
                diagnostics.record('error', e.link==='ble'?'ble':'rtmp', 'link.lost', {link:e.link})
                if(e.link==='ble') terminal=nativeFailure(e.error) ?? new StartupError('BLE_DISCONNECTED')
                if(e.link==='rtmp') terminal=new StartupError('RTMP_DISCONNECTED',reception)
              }
              if (e.epoch !== startingEpoch || e.type === 'memoryPressure' ||
                  e.type === 'foreground' && !e.active || e.type === 'thermal' && (e.level === 'critical' || e.level === 'serious') ||
                  e.type === 'link' && !e.connected && (e.link === 'ble' || e.link === 'rtmp')) owner.abort.abort()
            })
            gui?.progress('connecting')
            failureCode='BLE_CONNECT_FAILED'
            const bleStart = performance.now()
            diagnostics.record('info', 'ble', 'ble.connect_start')
            const bleTask = bridge.ble.connect(device.deviceId, signal).then(l => {
              diagnostics.record('info', 'ble', 'ble.connect_ok', {ms:Math.round(performance.now()-bleStart)})
              return l
            })
            const rtmpStart = performance.now()
            const rtmpTask = bridge.rtmp.listen({localAddress:cfg.receiver,port:1935,app:'live',streamKey:'pocket'},signal).then(m => {
              diagnostics.record('info', 'rtmp', 'rtmp.listen_ok', {port:1935, ms:Math.round(performance.now()-rtmpStart)})
              return m
            })
            const [bleRes, rtmpRes] = await Promise.allSettled([bleTask, rtmpTask])
            // Keep a successful listener available to rollback even when BLE failed.
            if (bleRes.status === 'rejected') {
              if (rtmpRes.status === 'fulfilled') media = rtmpRes.value
              failureCode = 'BLE_CONNECT_FAILED'
              throw bleRes.reason
            }
            link = bleRes.value
            if (rtmpRes.status === 'rejected') { failureCode = 'RTMP_BIND'; throw rtmpRes.reason }
            media = rtmpRes.value
            signal.throwIfAborted()
            const epoch = bridge.lifecycle.now().epoch
            let confirmedAt:number|undefined, ready!:()=>void
            const published=new Promise<void>(resolve=>{ready=resolve})
            const track=(kind:'video'|'audio',receivedAt:number)=>{
              if(!Number.isFinite(receivedAt) || receivedAt<0)return
              reception.tcp=true
              reception.published=true
              const wasReady = reception[kind]
              if(confirmedAt!==undefined && receivedAt>=confirmedAt) {
                reception[kind]=true
                if (!wasReady) diagnostics.record('info', 'media', kind==='video'?'media.first_video':'media.first_audio',
                  {afterReceiptMs:Math.round(receivedAt-confirmedAt)})
              }
              else if(kind==='video') reception.earlyVideo=true
              else reception.earlyAudio=true
              if(reception.video && reception.audio) ready()
            }
            off.push(media.onFrame(f=>{if(f.received.epoch===epoch && f.jpeg.length)track('video',f.received.atMs)}),
              media.onCameraPcm(c=>{if(c.received.epoch===epoch && c.source==='camera_mic' && c.pcm.length)track('audio',c.received.atMs)}))
            gui?.progress('arming')
            live = createLivestream(link, phase=>{
              if (!gui || signal.aborted) return
              if (phase==='starting') startIssued=true
              if (phase==='registering') gui.progress('pair-request')
              if (phase==='entering') gui.progress('entering')
              if (phase==='starting') gui.progress('starting')
              if (phase==='pairing') gui.progress('pairing')
              if (phase==='joining') gui.progress('wifi')
              if (phase==='configuring') gui.progress('rtmp')
            }, {trace: entry => diagnostics.trace(entry)})
            try { await live.start(cfg, consent, signal) }
            finally { cfg.ssid='';cfg.password='' }
            // Media may be dequeued after the acknowledgement despite an older native arrival time.
            confirmedAt=live.startReceipt?.epoch===epoch ? live.startReceipt.atMs : bridge.lifecycle.now().atMs
            gui?.progress('waiting')
            const timeout=AbortSignal.timeout(30000)
            try { await untilAbort(published,AbortSignal.any([signal,timeout])) }
            catch (error) {
              if(timeout.aborted && !signal.aborted) throw new StartupError('MEDIA_WAIT',reception)
              throw error
            }
            for (const fn of off.splice(0)) fn()
          }
        } else { link=device.link; media=device.media; live=createLivestream(link, undefined, {alreadyStreaming:true}) }
        signal.throwIfAborted()
        const epoch = bridge.lifecycle.now().epoch
        const previewId = media.previewId
        const display: HardwareBridge['display'] = {
          update(v) {panel.display.update(v);bridge.display.update(v)},
          onAction(fn) {
            const local=bridge.display.onAction(fn), web=panel.display.onAction(fn)
            return () => { local(); web() }
          }
        }
        if (gui?.deviceProfile) panel.setDeviceProfile(gui.deviceProfile)
        let ble: Status['ble'] = apDirect || webcam ? 'disconnected' : 'connected'
        off.push(bridge.lifecycle.onEvent(e=>{if(e.epoch===epoch && e.type==='link' && e.link==='ble') ble=e.connected?'connected':'disconnected'}))
        function beginImageOperation(caller: AbortSignal) {
          const startEpoch = privacyEpoch
          const signal = AbortSignal.any([caller, privacyAbort.signal])
          function check() {
            if (privacyPaused || startEpoch !== privacyEpoch)
              throw new Error('隐私暂停已取消本次画面请求。')
            signal.throwIfAborted()
          }
          check()
          async function attach(bytes: Uint8Array) {
            check()
            if (!store) throw Error('DSH image attachments unavailable in the standalone console.')
            const ref = await untilAbort(store.saveImage({mediaType:'image/jpeg',data:bytes}, {signal}),signal)
            check()
            if (!ref.attachmentId || ref.mediaType!=='image/jpeg' || ![ref.width,ref.height,ref.bytes].every(n=>Number.isSafeInteger(n)&&n>0))
              throw new Error('DSH returned an invalid JPEG reference.')
            return ref
          }
          return {signal, check, attach}
        }
        // The DUML runtime requires a transport even for image-only sessions.
        // Its inert link rejects all writes. Only webcam.setControl can reach UVC.
        const route = webcam ? 'ble' : apDirect ? 'sta' : (gui?.controlRoute==='uvc' ? 'ble' : gui?.controlRoute ?? config.controlRoute ?? 'ble')
        if (!webcam && platform.sdMedia) {
          sd = mediaAccess({reader:platform.sdMedia, begin:beginImageOperation,
            normalize:platform.normalizePhoto, crop:platform.cropImage ?? bridge.display.cropImage})
        }
        const canConfirmPostMotionFrame = () => usb || webcam ? false : pictures.hasCaptureBound ?? (gui && gui.frameDelayMs !== undefined)
        function selectPictures(view: 'stable'|'recent', after: number|null, caller: AbortSignal) {
          if (after !== null && canConfirmPostMotionFrame() === false)
            throw Error('无法验证运动后的新画面。请标定接收延迟上界后重新连接，勿重复移动。')
          return pictures.select(view,after,bridge.lifecycle,caller)
        }
        const prepare = async (frames: readonly VideoFrame[],s:AbortSignal) => {
          const result = await prepareVisionInput(frames,platform.acceptsImages(owner.id), vision?.endpoint ?? null, vision?.caption, s)
          if(result.kind==='unavailable') { report(result.message);throw new Error(result.message) }
          return result
        }
        const stream = live
        let meterAt=-Infinity
        let displayedPose: Status['attitude'] = null
        let poseTimer: ReturnType<typeof setTimeout> | undefined, meterTimer: ReturnType<typeof setTimeout> | undefined
        if (gui) off.push(() => { clearTimeout(meterTimer); clearTimeout(poseTimer) })
        const handleGuiAudio = (chunk: PcmChunk) => {
          if (!gui || privacyPaused || chunk.received.epoch !== epoch) return
          gui.onCameraAudio?.(chunk)
          if (chunk.received.atMs - meterAt < 100) return
          meterAt = chunk.received.atMs
          const rms = pcmRms(chunk)
          panel.telemetry({ dbfs: rms > 0 ? Math.max(-96, 20 * Math.log10(rms)) : -96 })
          clearTimeout(meterTimer)
          meterTimer = setTimeout(() => panel.telemetry({ dbfs: null }), 1000)
        }
        failureCode=route==='sta'?'STA_CONTROL':'SESSION_START'
        mounted=await mountPocket({...bridge,display},link,media,{
          onOwned(){ ownedByRuntime=true },
          presetStore:webcam ? undefined : platform.presetStore,
          invalidatePictures:()=>pictures.clear(),
          cameraInput: gui ? handleGuiAudio : undefined,
          emit(type,value) { ctx.emit?.('pocket-use/audio-'+type,value) },
          reply(source,transcript,s) { return conversation.reply([{type:'text',text:'['+source+'] '+transcript}],s) },
          async wake(frames,caller) {
            const {signal, check, attach} = beginImageOperation(caller)
            const selected=selectVisionFrames(frames,bridge.lifecycle.now(),null,'recent',5000)
            const result=await prepare(selected,signal)
            const parts:MainPart[]=[{type:'text',text:'Observed scene change. Reply briefly when helpful, or reply NO_OP.'}]
            if(result.kind==='vl-fallback') parts.push({type:'text',text:result.text})
            else for(const f of result.frames) parts.push({type:'text',text:'PTS '+f.ptsMs+' ms'},{type:'image',attachment:await attach(f.jpeg)})
            check()
            const decision = await conversation.wake(parts,signal)
            check()
            return decision
          },
          reclaim: count=>conversation.reclaim(count),
          async image(view,after,caller) {
            const {signal, check, attach} = beginImageOperation(caller)
            const selected=await selectPictures(view,after,signal)
            const result=await prepare(selected,signal)
            let jpeg=selected[selected.length-1].jpeg
            let sequence: Observation['sequence']
            if (selected.length > 1 && result.kind === 'image') {
              const compose = platform.composeMontage ?? bridge.display.composeMontage
              const fitsWire = selected.reduce((n,f)=>n+4*Math.ceil(f.jpeg.length/3),0) <= 1500000
              let composed = false
              if (compose && (platform.composeMontage || fitsWire)) {
                try { jpeg = await untilAbort(compose(selected,signal),signal); composed = true } catch { check() }
              }
              if (!composed) sequence = await Promise.all(selected.map(async f => ({ptsMs:f.ptsMs, attachment:await attach(f.jpeg)})))
            }
            const latest=selected[selected.length-1]
            const attachment = sequence?.at(-1)?.attachment ?? await attach(jpeg)
            check()
            return {epoch,receivedAtMs:latest.received.atMs,captureEarliestMs:latest.captureEarliestMs,attachment, ...(sequence ? {sequence} : {}),
              ...(result.kind==='vl-fallback'?{visionText:result.text}:{})}
          },
          async zoomImage(region,after,caller) {
            const {signal, check, attach} = beginImageOperation(caller)
            const crop = platform.cropImage ?? bridge.display.cropImage
            if (!crop) throw new Error('当前平台桥不支持局部放大裁剪。')
            const selected=await selectPictures('stable',after,signal)
            const latest=selected[selected.length-1]
            check()
            const croppedBytes = await untilAbort(crop(latest.jpeg, region, signal), signal)
            check()
            const croppedFrame: VideoFrame = { ...latest, jpeg: croppedBytes }
            const result = await prepare([croppedFrame], signal)
            const attachment = await attach(croppedBytes)
            check()
            return {
              epoch, receivedAtMs: latest.received.atMs, captureEarliestMs: latest.captureEarliestMs, region,
              attachment,
              ...(result.kind === 'vl-fallback' ? { visionText: result.text } : {}),
            }
          },
          latestLumaGrid: () => privacyPaused ? null : pictures.latestLumaGrid(),
          videoFrame(f) {
            if (privacyPaused || signal.aborted) return
            const current = privacyEpoch
            pictures.add(f)
            panel.setPreview(previewId, f.jpeg)
            if (current !== privacyEpoch) return
            gui?.onVideoFrame?.(f.jpeg)
            for (const fn of videoListeners) {
              if (current !== privacyEpoch) break
              try { fn(f.jpeg) } catch {}
            }
          },
          fetchMedia:sd?.fetchMedia, revokeMediaAccess:sd?.clear,
          stopping: () => applyPrivacyPause(true, true),
          isPrivacyPaused: () => privacyPaused,
          setPrivacyPaused: applyPrivacyPause,
          status:()=>({...(sd ? {sdReadOnly:!privacyPaused} : {}),...(gui?.deviceProfile ? {deviceProfile:gui.deviceProfile} : {}),...(usb ? {networkMode:'usb_rndis' as const} : {}),
            ...(webcam ? {networkMode:'usb_webcam' as const,webcam:webcam.info} : {}),
            ble,rtmp:usb || webcam ? 'stopped' : 'streaming',control:webcam ? webcam.info.controls.length ? 'uvc' : 'none' : route,activeInputs:[],dsh:'registered',modelLink:platform.modelLink?.(owner.id)??'unknown',
            canConfirmPostMotionFrame:canConfirmPostMotionFrame(),
            model:platform.acceptsImages(owner.id)?'image':vision?'vl-fallback':'text',
            attitude:null,batteryPercent:null,temperatureC:null,overheat:null}),
          attitudeChanged:gui ? attitude=>{
            // Stationary 04/05 pushes renew the stale-reading deadline even
            // when all displayed fields are unchanged.
            if (!displayedPose || displayedPose.yawDeg!==attitude.yawDeg ||
                displayedPose.pitchDeg!==attitude.pitchDeg || displayedPose.rollDeg!==attitude.rollDeg ||
                displayedPose.blocked!==attitude.blocked || displayedPose.limit!==attitude.limit) {
              displayedPose=attitude
              panel.telemetry({attitude})
            }
            clearTimeout(poseTimer)
            poseTimer=setTimeout(()=>{
              displayedPose=null
              panel.telemetry({attitude:null})
            },motionLimits.telemetryAgeMs)
          } : undefined,
          deviceTelemetryChanged:gui ? device=>{
            panel.telemetry({device})
          } : undefined,
          interruptMotion:()=>platform.interruptMotion?.(),
          staControlOpened:()=>stream?.invalidatePairing(),
          async stopCameraStream(s) {
            if (!stream) return
            try { await stream.stop(consent,s) } catch(error) { owner.stopUnconfirmed=true;throw error }
          },
          quiet:()=>platform.quiet?.()??false,report,trace:entry=>diagnostics.trace(entry),closed:clear,recovery:gui?.onRecovery,profileChanged:p=>{profile=p}
        },speech,{...consent,localConsole:gui?.localConsole,staRetryDelaysMs:gui?.staRetryDelaysMs,controlRoute:route,existingSta,apDirect,usbRndis:usb,webcam,input:config.input,
          watchOptions:config.watchOptions,profile:actualProfile,delayMs:config.delayMs??2000,jitterMs:config.jitterMs??300,
          ...(gui?.frameDelayMs !== undefined ? { frameDelayMs: gui.frameDelayMs } : {}), signal})
        owner.mounted=mounted
        if (gui) {
          off.push(panel.bindDeviceControl(async (req, s) => {
            if (req.scope === 'privacy') {
              s.throwIfAborted()
              signal.throwIfAborted()
              await mounted!.setPrivacyPaused(req.paused)
              return { applied: [req.paused ? 'privacy=paused' : 'privacy=resumed'], status: mounted!.session.status() }
            }
            if (req.scope === 'webcam') return mounted!.session.webcamControl(req.input,s)
            if (webcam) throw Error('Webcam 仅支持设备已开放的 UVC 控制。')
            if (req.scope === 'gimbal') {
              if ('action' in req) {
                const res = await mounted!.session.stopGimbal!({ stopTracking: req.stopTracking }, s)
                return { applied: res.applied, status: res.status }
              }
              if ('path' in req) {
                const res = await mounted!.manualPath(req.path, s)
                return { applied: res.applied, status: res.status }
              }
              if ('joystick' in req) {
                const moving = mounted!.manualJoystick(req.joystick.x, req.joystick.y, s)
                return { applied: [moving ? 'joystick=steer' : 'joystick=stop'], status: mounted!.session.status() }
              }
              return mounted!.manualSettings(req.input, s)
            }
            if (req.scope === 'tracking') return mounted!.manualTracking(req.input, s)
            return mounted!.session.cameraControl!(req.input, s)
          }))
        }
        diagnostics.record('info', 'session', 'session.mounted', {route:webcam?'uvc':route, apDirect, profile:actualProfile, visionFallback:!!vision})
        if(!usb && !gui?.localConsole && !platform.acceptsImages(owner.id)&&!vision)
          report('当前 DSH 主会话模型不支持图像输入；请切换到支持图像输入的模型以使用 pocket_look / pocket_zoom。')
        signal.throwIfAborted()
      } catch (error) {
        // Freeze the original failure before rollback can emit another BLE or RTMP disconnect.
        const transaction=startupFailure(error,signal.aborted?'START_CANCELLED':failureCode)
        const cause=terminal && !(terminal.code==='BLE_DISCONNECTED' && transaction.code.startsWith('BLE_'))
          ? terminal : transaction
        diagnostics.record('error', 'session', 'session.failed', {
          code:cause.code, stage:cause.stage,
          ...(cause.detail.reason ? {reason:cause.detail.reason} : {}),
          ...(cause.detail.status !== undefined ? {status:'0x'+cause.detail.status.toString(16).padStart(2,'0')} : {}),
          ...(cause.detail.substatus !== undefined ? {substatus:'0x'+cause.detail.substatus.toString(16).padStart(2,'0')} : {}),
        })
        if (!ownedByRuntime) {
          if(live?.needsStop) await live.stop(consent,AbortSignal.timeout(75000)).catch(()=>{ owner.stopUnconfirmed=true;report('Camera stop unconfirmed') })
          await existingSta?.close().catch(()=>{})
          await media?.stop().catch(()=>{})
          await link?.disconnect().catch(()=>{})
        } else if (mounted) await mounted.stop(true)
        clear()
        throw cause
      } finally { offStartupLifecycle?.() }
    })()
    return owner.ready
  }
  async function stop() {
    const owner=run
    if(!owner)return true
    owner.abort.abort()
    await owner.ready.catch(()=>{})
    await owner.mounted?.stop(true)
    return !owner.stopUnconfirmed
  }
  return {
    panel, diagnostics,
    readDiagnostics(options: { limit?: number; level?: DiagnosticLevel; category?: string } = {}) {
      const snap = diagnostics.snapshot()
      const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 25)))
      const filtered = snap.entries.filter(entry =>
        (!options.level || entry.level === options.level) &&
        (!options.category || entry.category === options.category),
      )
      const tail = filtered.slice(-limit)
      return {
        version: snap.runtime.version,
        buildTag: snap.runtime.buildTag,
        startedAt: snap.runtime.startedAt,
        ...(snap.runtime.helperReady !== undefined ? { helperReady: snap.runtime.helperReady } : {}),
        totalCount: snap.count,
        returnedCount: tail.length,
        entries: tail,
      }
    },
    startOnBridge:(opts:StartOptions,platform:HostPlatform,hooks:ConnectionHooks)=>activate(opts,opts,platform,hooks),
    start:(opts:StartOptions)=>activate(opts,opts),
    // The caller has already witnessed both media tracks when handing over a live session.
    attach:(opts:Activate & {link:BleLink;media:MediaListener})=>activate(opts,opts),
    session(id?:string) {
      const session = run?.mounted?.session
      if (!session || (sessionScope !== 'shared' && id !== run?.id)) return undefined
      return {
        ...session,
        // Bind to the caller resolved by the host. A tool cannot claim another
        // conversation's pause by supplying an id in its arguments.
        async setPrivacyPause(paused:boolean, s:AbortSignal) {
          if (!paused && !id && session.status().privacyPaused)
            throw new Error('请在控制台恢复匿名会话的隐私暂停。')
          return session.setPrivacyPause(paused, s, id)
        },
      }
    },
    activeSessionId:()=>run?.id,
    getSessionScope:()=>sessionScope,
    setSessionScope:(next:'bound'|'shared')=>{
      if (next !== 'bound' && next !== 'shared') throw new Error('Invalid sessionScope')
      sessionScope = next
      panel.setSessionScope(next)
    },
    setSpeechProvider:(provider:SpeechProvider | undefined)=>{ run?.mounted?.voice.setProvider(provider) },
    setInputMode:async (mode:InputMode)=>{
      if (!run?.mounted) throw new Error('No active session')
      await run.mounted.selectInput(mode)
    },
    setWatch:(on:boolean)=>{ run?.mounted?.watch(on) },
    notifyExternalPlayback:(playing:boolean, atMs?:number, text?:string)=>{
      run?.mounted?.voice.notifyExternalPlayback(playing, atMs, text)
    },
    onVideoFrame:(fn:(jpeg:Uint8Array)=>void)=>{
      videoListeners.add(fn)
      return () => { videoListeners.delete(fn) }
    },
    present:(update:Parameters<Mounted['present']>[0])=>run?.mounted?.present(update),
    stop, async dispose(){disposed=true;videoListeners.clear();await stop();panel.close()}
  }
}
