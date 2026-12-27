/** Bridge v1 draft. All times in ms on one host monotonic clock, scoped by epoch. */
export type Source = 'camera_mic' | 'user_mic'
export type InputMode = 'camera_mic' | 'user_mic' | 'both'
export type Unsubscribe = () => void

export interface Stamp {
  epoch: string
  atMs: number
}

export interface VideoFrame {
  /** Receiver arrival; a buffered pre-move frame can arrive after settling. */
  received: Stamp
  ptsMs: number
  /** Earliest possible capture in received.epoch, accounting for delay and drift. */
  captureEarliestMs: number | null
  /** Downsampled row-major luma on a fixed grid for this epoch (e.g. 16 x 9). */
  lumaGrid?: Uint8Array
  jpeg: Uint8Array
}

export interface PcmChunk {
  received: Stamp
  source: Source
  sampleRateHz: 16000 | 48000
  channels: number
  /** Interleaved signed 16-bit little-endian samples. */
  pcm: Uint8Array
}

export interface BleLink {
  subscribeNotifications(receive: (channel: 'FFF4' | 'FFF5', bytes: Uint8Array, received?: Stamp) => void): Promise<Unsubscribe>
  /** Explicit GATT transport arm after subscriptions are ready; never initiated by scan/connect. */
  armNotifications(signal: AbortSignal): Promise<void>
  writeFFF5(bytes: Uint8Array, signal: AbortSignal): Promise<void>
  disconnect(): Promise<void>
}

/** Optional UDP socket bound to the current RTMP publisher's STA IP, port 9004. */
export interface StaLink {
  onDatagram(receive: (bytes: Uint8Array, received?: Stamp) => void): Unsubscribe
  send(bytes: Uint8Array, signal: AbortSignal): Promise<void>
  close(): Promise<void>
}

export interface MediaListener {
  /** Opaque local preview surface, valid only for the lifetime of this media source. */
  previewId: string
  onFrame(receive: (frame: VideoFrame) => void): Unsubscribe
  onCameraPcm(receive: (chunk: PcmChunk & { source: 'camera_mic' }) => void): Unsubscribe
  /** Admit the current media peer for BLE control without opening a UDP channel. */
  verifyPublisher?(signal: AbortSignal): Promise<void>
  openStaControl?(signal: AbortSignal): Promise<StaLink>
  stop(): Promise<void>
}

export interface CropRegion {
  x: number
  y: number
  width: number
  height: number
}

export type WebcamControl = {axis:'panTilt';pan:number;tilt:number} | {axis:'roll'|'zoom';value:number}
export type WebcamReading = Readonly<{panArcsec?:number;tiltArcsec?:number;roll?:number;zoom?:number}>
export type WebcamInfo = Readonly<{
  width:number; height:number; fps:24|25|30; audio:boolean; controls:readonly WebcamControl['axis'][]
  readback?:true
}>
export interface WebcamSource {
  readonly info: WebcamInfo
  onFrame(fn:(frame:Pick<VideoFrame,'jpeg'|'ptsMs'> & {lumaGrid:Uint8Array})=>void):Unsubscribe
  onCameraPcm(fn:(chunk:Pick<PcmChunk,'sampleRateHz'|'channels'|'pcm'>)=>void):Unsubscribe
  onClose(fn:(cause:unknown)=>void):Unsubscribe
  setPrivacyPaused(paused:boolean):Promise<void>
  setControl(command:WebcamControl,signal:AbortSignal):Promise<void>
  readControl?(signal:AbortSignal):Promise<WebcamReading>
  stop():Promise<void>
}

export type WebcamBridge = Pick<WebcamSource,'info'|'onClose'|'setPrivacyPaused'|'setControl'|'readControl'> & {
  media:MediaListener
  openTelemetry?:(signal:AbortSignal)=>Promise<import('./webcam-ble.js').WebcamBleSource>
}

export interface ViewState {
  webcam?: WebcamInfo
  webcamState?: import('./webcam.js').WebcamState
  webcamTelemetry?: import('./webcam-telemetry.js').WebcamTelemetry
  networkMode?: import('./stream-config.js').NetworkMode
  muted: boolean
  watching: boolean
  layout: 'embodied' | 'viewfinder'
  previewVisible: boolean
  subtitle: string
  gimbalNotice?: string
  /** Host-managed local references for the expression/status and pushed image. */
  expressionImage: string | null
  cardImage: string | null
  previewId: string | null
  ble: 'disconnected' | 'connected'
  rtmp: 'stopped' | 'listening' | 'streaming'
  dsh: 'connected' | 'disconnected'
  model: 'unknown' | 'available' | 'unavailable'
  activeInputs: readonly Source[]
  sta?: 'connected' | 'disconnected'
  inputMode?: InputMode
  /** Selected stream profile for the next start. */
  profile?: '480p' | '720p' | '1080p'
  /** Soft privacy pause: suspends A/V ingestion and output while keeping links alive. */
  privacyPaused?: boolean
}

export type UiAction = 'emergencyStop' | 'mute' | 'stopWatch' | 'startWatch' | 'center' | 'interrupt'
  | 'toggleLayout' | 'togglePreview' | 'togglePrivacy' | 'nudgeLeft' | 'nudgeRight' | 'nudgeUp' | 'nudgeDown'
  | 'steerLeft' | 'steerRight' | 'steerUp' | 'steerDown' | 'steerStop'
  | 'selfie' | 'profile480' | 'profile720'

export type LifecycleEvent =
  | { type: 'rtmpPhase'; phase: 'tcp' | 'published' }
  | { type: 'rtmpPhase'; phase: 'failed'; code: string }
  | { type: 'foreground'; active: boolean }
  | { type: 'thermal'; level: 'normal' | 'serious' | 'critical' | 'unknown' }
  | { type: 'memoryPressure' }
  | { type: 'mediaGap'; stream: 'video' | Source; dropped: number }
  | { type: 'link'; link: 'ble' | 'rtmp' | 'sta'; connected: boolean; error?: {code:string} }
  | { type: 'micInvalidated' }
  | { type: 'audioRoute'; output: 'speaker' | 'headphones'; userMic: 'handset' | 'headset' | 'unavailable' }

export interface HardwareBridge {
  webcam?: WebcamBridge
  ble: {
    scan(signal: AbortSignal): Promise<readonly { id: string; name: string | null }[]>
    connect(id: string, signal: AbortSignal): Promise<BleLink>
  }
  rtmp: {
    /** Resolve when bound and ready to accept a publisher. Publisher state arrives separately. */
    listen(bind: { localAddress: string; port: number; app: string; streamKey: string },
      signal: AbortSignal): Promise<MediaListener>
  }
  /** Direct UDP:9004 Datalink. AP defaults to liveview, a wired session uses control only. */
  ap?: {
    open(signal: AbortSignal, peer?: import('./stream-config.js').DirectPeer): Promise<MediaListener>
  }
  audioOut: {
    /** Resolve only once audio drains or stops. Events mark audible playback, including interruptions. */
    play(utteranceId: string, pcm: AsyncIterable<Uint8Array>, sampleRateHz: number,
      signal: AbortSignal): Promise<void>
    stop(): Promise<void>
    onPlayback(receive: (event: Stamp & {
      utteranceId: string; phase: 'start' | 'end'; route: 'speaker' | 'headphones'
    }) => void): Unsubscribe
  }
  display: {
    composeMontage?(frames: readonly VideoFrame[], signal: AbortSignal): Promise<Uint8Array>
    cropImage?(jpeg: Uint8Array, region: CropRegion, signal: AbortSignal): Promise<Uint8Array>
    update(state: ViewState): void
    onAction(receive: (action: UiAction) => void): Unsubscribe
  }
  lifecycle: {
    now(): Stamp
    onEvent(receive: (event: LifecycleEvent & Stamp) => void): Unsubscribe
    /** Host input-device lifecycle; may run concurrently with RTMP camera PCM. */
    openUserMic(receive: (chunk: PcmChunk & { source: 'user_mic' }) => void,
      signal: AbortSignal): Promise<Unsubscribe>
  }
}
