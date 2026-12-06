import type { BleLink, CropRegion, HardwareBridge, InputMode, MediaListener, PcmChunk, UiAction, VideoFrame } from './bridge.js'
import { appPresenceFrame, openDatalink } from './datalink.js'
import { createDiagnosticLog } from './diagnostic-log.js'
import { ObservationGate } from './observation.js'
import type { WatchOptions } from './observation.js'
import { createCordisConversation } from './cordis-session.js'
import type { CordisSessionContext, MainPart } from './cordis-session.js'
import type { Observation, Status } from './index.js'
import { createLivestream, validateStreamConfig } from './livestream.js'
import type { DeviceConsent, StreamConfig } from './livestream.js'
import { createOpenAICompatibleSpeech, createOpenAICompatibleCaption } from './providers/openai-compat.js'
import type { OpenAICompatibleSpeechConfig, ProviderTransport } from './providers/openai-compat.js'
import { mountPocket } from './runtime.js'
import { pcmRms } from './speech.js'
import { motionLimits } from './commands.js'
import type { SpeechProvider } from './speech.js'
import { StartupError, nativeFailure, startupFailure } from './startup-diagnostics.js'
import type { DiagnosticCode } from './startup-diagnostics.js'
import { untilAbort } from './transaction.js'
import { createPocketPanel } from './ui-server.js'
import type { PanelOptions, PanelProgress } from './ui-server.js'
import { prepareVisionInput, selectVisionFrames } from './vision.js'
import type { VisionEndpoint } from './vision.js'

export interface PluginConfig {
  helperPath?: string
  speech?: OpenAICompatibleSpeechConfig
  vision?: VisionEndpoint & {baseUrl: string}
  controlRoute?: 'ble'|'sta'
  input?: InputMode
  profile?: '480p'|'720p'|'1080p'
  delayMs?: number
  jitterMs?: number
  watchOptions?: Partial<WatchOptions>
}
export interface HostPlatform {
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
  openpocketPlatform?: HostPlatform
  attachments?: {saveImage(input: {mediaType: 'image/jpeg'; data: Uint8Array}): Promise<Observation['attachment']>}
  emit?(event: string, payload: object): unknown
}
type Activate = DeviceConsent & {sessionId: string; signal?: AbortSignal}
export type StartOptions = Activate & Omit<StreamConfig,'resolution'> & {deviceId: string; resolution?: '480p'|'720p'|'1080p'}
export interface ConnectionHooks {
  controlRoute: 'ble'|'sta'
  localConsole: boolean
  frameDelayMs?: number
  progress(stage: PanelProgress): void
  closed(): void
  onVideoFrame?(jpeg: Uint8Array): void
  onCameraAudio?(chunk: PcmChunk & { source: 'camera_mic' }): void
  onPrivacyPauseChanged?(paused: boolean): void
}
type Mounted = Awaited<ReturnType<typeof mountPocket>>

function fields(value: unknown, allowed: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(k => !allowed.includes(k))) throw new Error('Invalid OpenPocket configuration fields.')
}
function required(value: unknown) { return typeof value === 'string' && value.trim().length > 0 }
export function validatePluginConfig(config: PluginConfig) {
  fields(config, ['helperPath','speech','vision','controlRoute','input','profile','delayMs','jitterMs','watchOptions'])
  if (config.helperPath !== undefined && (typeof config.helperPath !== 'string' ||
      !config.helperPath.startsWith('/') || config.helperPath.includes('\0'))) throw Error('Expected an absolute Mac helper path.')
  if (!['ble','sta'].includes(config.controlRoute ?? 'ble') || !['camera_mic','user_mic','both'].includes(config.input ?? 'camera_mic')
    || !['480p','720p','1080p'].includes(config.profile ?? '480p') ||
    ![config.delayMs ?? 2000,config.jitterMs ?? 300].every(x => Number.isFinite(x) && x >= 0 && x <= 60000))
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
    readImage: (ref, signal) => ctx.openpocketPlatform?.readImage?.(ref,signal) ?? Promise.resolve(null),
  })
  let profile = config.profile ?? '480p'
  let run: { abort: AbortController; id: string; ready: Promise<void>; stopUnconfirmed: boolean; mounted?: Mounted } | undefined
  let disposed = false

  async function activate(opts: Activate, device: StartOptions | {link: BleLink; media: MediaListener}, supplied?: HostPlatform, gui?: ConnectionHooks) {
    if (disposed || run || opts.execute !== true || opts.confirmRisk !== true || !required(opts.sessionId))
      throw new Error('Select one main session and explicitly confirm device operation.')
    const platform = supplied ?? ctx.openpocketPlatform
    if (!platform || (!gui?.localConsole && !ctx.attachments)) throw new Error('DSH attachments and OpenPocket platform bridge required.')
    const store = ctx.attachments
    const bridge = platform.bridge
    const transport: ProviderTransport = {resolveCredential: ref => platform.resolveCredential(ref), fetch:platform.fetch}
    const speech = platform.speechProvider ?? (config.speech ? createOpenAICompatibleSpeech(config.speech, transport) : undefined)
    if (!speech && !gui) throw new Error('Configure a speech provider before starting.')
    const vision = config.vision ? { endpoint: config.vision, caption: createOpenAICompatibleCaption(config.vision.baseUrl, transport) } : undefined
    const owner: NonNullable<typeof run> = {id:opts.sessionId, abort:new AbortController(), ready: Promise.resolve(), stopUnconfirmed:false, mounted:undefined}
    const signal = opts.signal ? AbortSignal.any([opts.signal,owner.abort.signal]) : owner.abort.signal
    signal.throwIfAborted()
    const consent = {execute:true,confirmRisk:true}
    const conversation = createCordisConversation(ctx, owner.id)
    run = owner
    owner.ready = (async () => {
      const off: (()=>void)[] = []
      let link: BleLink | undefined, media: MediaListener | undefined
      let live: ReturnType<typeof createLivestream> | undefined
      let existingSta: Awaited<ReturnType<typeof openDatalink>> | undefined
      let apDirect = false
      let ownedByRuntime = false, cleaned = false
      let mounted: Mounted | undefined
      let privacyPaused = false
      const pictures = new Pictures(bridge.lifecycle.now().epoch, config.watchOptions)
      const applyPrivacyPause = (paused: boolean) => {
        const next = paused === true
        if (privacyPaused === next) return
        privacyPaused = next
        diagnostics.record('info', 'session', 'session.privacy_pause', { paused: next })
        if (next) {
          pictures.clear()
          panel.clearPreview()
          if (gui) panel.telemetry({ dbfs: null })
        }
        gui?.onPrivacyPauseChanged?.(next)
        mounted?.setPrivacyPaused(next)
      }
      const clear = () => {
        if (cleaned) return
        cleaned = true
        for (const fn of off.splice(0).reverse()) fn()
        panel.clearPreview()
        if (gui) {
          gui.onPrivacyPauseChanged?.(false)
          panel.telemetry({attitude:null,dbfs:null,device:null})
        }
        if (run === owner) run = undefined
        gui?.closed()
      }
      const report = (text: string, source?: 'gimbal') => {
        if (mounted && source !== 'gimbal') mounted.present({subtitle:text})
        ctx.emit?.('openpocket/status', {message:text})
        if (source === 'gimbal') ctx.emit?.('openpocket/gimbal', {message:text})
      }
      let failureCode: DiagnosticCode='SESSION_START'
      let terminal: StartupError | undefined
      let offStartupLifecycle: (()=>void) | undefined
      const reception = {tcp:false,published:false,video:false,audio:false,earlyVideo:false,earlyAudio:false}
      try {
        let actualProfile = profile
        if ('deviceId' in device) {
          const cfg = {receiver:device.receiver,networkMode:device.networkMode,ssid:device.ssid,password:device.password,resolution:device.resolution ?? profile,
            bitrateKbps:device.bitrateKbps,fps:device.fps,requireNewPair:device.requireNewPair}
          validateStreamConfig(cfg)
          if (!required(device.deviceId)) throw new Error('Select a Pocket 3 first.')
          actualProfile = cfg.resolution
          const handleStartupAction = (action: UiAction) => {
            if (action === 'emergencyStop') owner.abort.abort()
          }
          off.push(bridge.display.onAction(handleStartupAction), panel.display.onAction(handleStartupAction))
          const startingEpoch = bridge.lifecycle.now().epoch
          if (cfg.networkMode === 'ap' && bridge.ap) {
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
            diagnostics.record('info', 'sta', 'ap.open_start', { receiver: cfg.receiver })
            media = await bridge.ap.open(signal)
            const socket = await media.openStaControl!(signal)
            signal.throwIfAborted()
            gui?.progress('starting')
            existingSta = await openDatalink(socket, consent, signal, () => {}, () => {
              if (!ownedByRuntime) owner.abort.abort()
            }, entry => diagnostics.trace(entry))
            diagnostics.record('info', 'sta', 'ap.datalink_ok', { ms: Math.round(performance.now() - apOpenStart) })
            signal.throwIfAborted()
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
            let presenceSeq = 0x7a01
            diagnostics.record('info', 'duml', 'ap.liveview_tx', { cmd: '00/88', seq: '0x7a01' })
            await existingSta.write(appPresenceFrame(presenceSeq), signal)
            const retryTrigger = setInterval(() => {
              if (!gotVideo && !signal.aborted && existingSta) {
                presenceSeq = (presenceSeq + 1) & 0xffff
                diagnostics.record('info', 'duml', 'ap.liveview_tx', { cmd: '00/88', seq: '0x' + presenceSeq.toString(16), retry: true })
                void existingSta.write(appPresenceFrame(presenceSeq), signal).catch(() => {})
              }
            }, 1500)
            off.push(() => clearInterval(retryTrigger))
            gui?.progress('waiting')
            const timeout = AbortSignal.timeout(15000)
            try { await untilAbort(videoReceived, AbortSignal.any([signal, timeout])) }
            catch (error) {
              if (timeout.aborted && !signal.aborted) throw new StartupError('AP_LIVEVIEW_TIMEOUT')
              throw error
            }
            link = {
              async subscribeNotifications() { return () => {} },
              async armNotifications() {},
              async writeFFF5() { throw new Error('BLE unused in AP direct mode') },
              async disconnect() {},
            }
            for (const fn of off.splice(0)) fn()
          } else {
            offStartupLifecycle=bridge.lifecycle.onEvent(e => {
              if (e.epoch === startingEpoch && e.type==='rtmpPhase') {
                diagnostics.record(e.phase==='failed'?'error':'info', 'rtmp', 'rtmp.phase',
                  {phase:e.phase, ...(e.phase==='failed' && e.code ? {code:e.code} : {})})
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
              link = l
              diagnostics.record('info', 'ble', 'ble.connect_ok', {ms:Math.round(performance.now()-bleStart)})
              return l
            })
            const rtmpStart = performance.now()
            const rtmpTask = bridge.rtmp.listen({localAddress:cfg.receiver,port:1935,app:'live',streamKey:'pocket'},signal).then(m => {
              media = m
              diagnostics.record('info', 'rtmp', 'rtmp.listen_ok', {port:1935, ms:Math.round(performance.now()-rtmpStart)})
              return m
            })
            const [bleRes, rtmpRes] = await Promise.allSettled([bleTask, rtmpTask])
            if (bleRes.status === 'rejected') { failureCode = 'BLE_CONNECT_FAILED'; throw bleRes.reason }
            if (rtmpRes.status === 'rejected') { failureCode = 'RTMP_BIND'; throw rtmpRes.reason }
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
        off.push(media.onFrame(f => {
          if (privacyPaused) return
          if (f.received.epoch === epoch) {
            pictures.add(f)
            panel.setPreview(previewId, f.jpeg)
            gui?.onVideoFrame?.(f.jpeg)
          }
        }))
        const display: HardwareBridge['display'] = {
          update(v) {panel.display.update(v);bridge.display.update(v)},
          onAction(fn) {
            const local=bridge.display.onAction(fn), web=panel.display.onAction(fn)
            return () => { local(); web() }
          }
        }
        let ble: Status['ble'] = apDirect ? 'disconnected' : 'connected'
        off.push(bridge.lifecycle.onEvent(e=>{if(e.epoch===epoch && e.type==='link' && e.link==='ble') ble=e.connected?'connected':'disconnected'}))
        const attach = async (bytes: Uint8Array, s: AbortSignal) => {
          s.throwIfAborted()
          if (!store) throw Error('DSH image attachments unavailable in the standalone console.')
          const ref = await untilAbort(store.saveImage({mediaType:'image/jpeg',data:bytes}),s)
          if (!ref.attachmentId || ref.mediaType!=='image/jpeg' || ![ref.width,ref.height,ref.bytes].every(n=>Number.isSafeInteger(n)&&n>0))
            throw new Error('DSH returned an invalid JPEG reference.')
          return ref
        }
        const route = apDirect ? 'sta' : (gui?.controlRoute ?? config.controlRoute ?? 'ble')
        const prepare = async (frames: readonly VideoFrame[],s:AbortSignal) => {
          const result = await prepareVisionInput(frames,platform.acceptsImages(owner.id), vision?.endpoint ?? null, vision?.caption, s)
          if(result.kind==='unavailable') { report(result.message);throw new Error(result.message) }
          return result
        }
        const stream = live
        let meterAt=-Infinity
        let poseTimer: ReturnType<typeof setTimeout> | undefined, meterTimer: ReturnType<typeof setTimeout> | undefined
        if (gui) {
          off.push(media.onCameraPcm(chunk=>{
            if (privacyPaused) return
            if(chunk.source!=='camera_mic' || chunk.received.epoch!==epoch) return
            gui.onCameraAudio?.(chunk)
            if(chunk.received.atMs-meterAt<100) return
            meterAt=chunk.received.atMs
            const rms=pcmRms(chunk)
            panel.telemetry({dbfs:rms>0 ? Math.max(-96,20*Math.log10(rms)) : -96})
            clearTimeout(meterTimer)
            meterTimer=setTimeout(()=>panel.telemetry({dbfs:null}),1000)
          }),()=>{clearTimeout(meterTimer);clearTimeout(poseTimer)})
        }
        failureCode=route==='sta'?'STA_CONTROL':'SESSION_START'
        ownedByRuntime=true
        mounted=await mountPocket({...bridge,display},link,media,{
          emit(type,value) { ctx.emit?.('openpocket/audio-'+type,value) },
          reply(source,transcript,s) { return conversation.reply([{type:'text',text:'['+source+'] '+transcript}],s) },
          async wake(frames,s) {
            const selected=selectVisionFrames(frames,bridge.lifecycle.now(),null,'recent',5000)
            const result=await prepare(selected,s)
            const parts:MainPart[]=[{type:'text',text:'Observed scene change. Reply briefly when helpful, or reply NO_OP.'}]
            if(result.kind==='vl-fallback') parts.push({type:'text',text:result.text})
            else for(const f of result.frames) parts.push({type:'text',text:'PTS '+f.ptsMs+' ms'},{type:'image',attachment:await attach(f.jpeg,s)})
            return conversation.wake(parts,s)
          },
          reclaim: count=>conversation.reclaim(count),
          async image(view,after,s) {
            if (privacyPaused) throw new Error('相机当前处于隐私暂停状态，请先恢复后再获取画面。')
            const selected=await pictures.select(view,after,bridge.lifecycle,s)
            const result=await prepare(selected,s)
            let jpeg=selected[selected.length-1].jpeg
            let sequence: Observation['sequence']
            if (selected.length > 1 && result.kind === 'image') {
              const compose = platform.composeMontage ?? bridge.display.composeMontage
              const fitsWire = selected.reduce((n,f)=>n+4*Math.ceil(f.jpeg.length/3),0) <= 1500000
              let composed = false
              if (compose && (platform.composeMontage || fitsWire)) {
                try { jpeg = await compose(selected,s); composed = true } catch { s.throwIfAborted() }
              }
              if (!composed) sequence = await Promise.all(selected.map(async f => ({ptsMs:f.ptsMs, attachment:await attach(f.jpeg,s)})))
            }
            const latest=selected[selected.length-1]
            return {epoch,receivedAtMs:latest.received.atMs,captureEarliestMs:latest.captureEarliestMs,attachment:sequence?.at(-1)?.attachment ?? await attach(jpeg,s), ...(sequence ? {sequence} : {}),
              ...(result.kind==='vl-fallback'?{visionText:result.text}:{})}
          },
          async zoomImage(region,after,s) {
            if (privacyPaused) throw new Error('相机当前处于隐私暂停状态，请先恢复后再获取画面。')
            const crop = platform.cropImage ?? bridge.display.cropImage
            if (!crop) throw new Error('当前平台桥不支持局部放大裁剪。')
            const selected=await pictures.select('stable',after,bridge.lifecycle,s)
            const latest=selected[selected.length-1]
            const croppedBytes = await crop(latest.jpeg, region, s)
            s.throwIfAborted()
            const croppedFrame: VideoFrame = { ...latest, jpeg: croppedBytes }
            const result = await prepare([croppedFrame], s)
            return {
              epoch, receivedAtMs: latest.received.atMs, captureEarliestMs: latest.captureEarliestMs, region,
              attachment: await attach(croppedBytes, s),
              ...(result.kind === 'vl-fallback' ? { visionText: result.text } : {}),
            }
          },
          latestLumaGrid: () => privacyPaused ? null : pictures.latestLumaGrid(),
          isPrivacyPaused: () => privacyPaused,
          setPrivacyPaused: applyPrivacyPause,
          status:()=>({ble,rtmp:'streaming',control:route,activeInputs:[],dsh:'registered',modelLink:platform.modelLink?.(owner.id)??'unknown',
            model:platform.acceptsImages(owner.id)?'image':vision?'vl-fallback':'text',
            attitude:null,batteryPercent:null,temperatureC:null,overheat:null}),
          attitudeChanged:gui ? attitude=>{
            panel.telemetry({attitude})
            clearTimeout(poseTimer)
            poseTimer=setTimeout(()=>panel.telemetry({attitude:null}),motionLimits.telemetryAgeMs)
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
          quiet:()=>platform.quiet?.()??false,report,trace:entry=>diagnostics.trace(entry),closed:clear,profileChanged:p=>{profile=p}
        },speech,{...consent,localConsole:gui?.localConsole,controlRoute:route,existingSta,apDirect,input:config.input,
          watchOptions:config.watchOptions,profile:actualProfile,delayMs:config.delayMs??2000,jitterMs:config.jitterMs??300,
          ...(gui?.frameDelayMs !== undefined ? { frameDelayMs: gui.frameDelayMs } : {}), signal})
        owner.mounted=mounted
        if (gui) {
          off.push(panel.bindDeviceControl(async (req, s) => {
            if (req.scope === 'privacy') {
              const res = await mounted!.session.setPrivacyPause!(req.paused, s)
              return { applied: [res.paused ? 'privacy=paused' : 'privacy=resumed'], status: res.status }
            }
            if (req.scope === 'gimbal') {
              if ('action' in req && req.action === 'stop_gimbal') {
                const res = await mounted!.session.stopGimbal!({ stopTracking: req.stopTracking }, s)
                return { applied: res.applied, status: res.status }
              }
              if ('path' in req && req.path) {
                const res = await mounted!.session.runGimbalPath!(req.path, s)
                return { applied: res.applied, status: res.status }
              }
              if ('joystick' in req && req.joystick) {
                const moving = mounted!.manualJoystick(req.joystick.x, req.joystick.y)
                return { applied: [moving ? 'joystick=steer' : 'joystick=stop'], status: mounted!.session.status() }
              }
              return mounted!.session.gimbalSettings!(req.input, s)
            }
            if (req.scope === 'tracking') return mounted!.session.trackSubject!(req.input, s)
            return mounted!.session.cameraControl!(req.input, s)
          }))
        }
        diagnostics.record('info', 'session', 'session.mounted', {route, apDirect, profile:actualProfile, visionFallback:!!vision})
        if(!gui?.localConsole && !platform.acceptsImages(owner.id)&&!vision)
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
    startOnBridge:(opts:StartOptions,platform:HostPlatform,hooks:ConnectionHooks)=>activate(opts,opts,platform,hooks),
    start:(opts:StartOptions)=>activate(opts,opts),
    // The caller has already witnessed both media tracks when handing over a live session.
    attach:(opts:Activate & {link:BleLink;media:MediaListener})=>activate(opts,opts),
    session:(id?:string)=>run?.id===id ? run?.mounted?.session : undefined,
    present:(update:Parameters<Mounted['present']>[0])=>run?.mounted?.present(update),
    stop, async dispose(){disposed=true;await stop();panel.close()}
  }
}
