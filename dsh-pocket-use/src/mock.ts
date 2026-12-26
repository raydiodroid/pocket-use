import type { HardwareBridge, LifecycleEvent, PcmChunk, Stamp, UiAction, VideoFrame, ViewState } from './bridge.js'
type Listener<T> = (value: T) => void
function channel<T>() {
  const listeners = new Set<Listener<T>>()
  return {
    on(fn: Listener<T>) { listeners.add(fn); return () => { listeners.delete(fn) } },
    push(value: T) { for (const fn of [...listeners]) fn(value) },
  }
}

/** Explicit memory-only bridge fixture. No discovered system devices or automatic telemetry/ACKs. */
export function mockBridge(epoch = 'mock') {
  let ms = 0, bleOpen = false, mediaOpen = false, audioGeneration = 0
  let view: ViewState | undefined
  const writes: Uint8Array[] = []
  const now = (): Stamp => ({ epoch, atMs: ms })
  const bleRx = channel<{ bytes: Uint8Array; channel: 'FFF4' | 'FFF5' }>(), frames = channel<VideoFrame>()
  const camera = channel<PcmChunk & { source: 'camera_mic' }>()
  const mic = channel<PcmChunk & { source: 'user_mic' }>()
  const life = channel<LifecycleEvent & Stamp>(), actions = channel<UiAction>()
  const playback = channel<Stamp & { utteranceId: string; phase: 'start' | 'end'; route: 'speaker' | 'headphones' }>()
  let outputRoute: 'speaker' | 'headphones' = 'speaker'
  const bridge: HardwareBridge = {
    ble: {
      async scan(signal) { signal.throwIfAborted(); return [{ id: 'fixture', name: 'Mock Pocket' }] },
      async connect(id, signal) {
        signal.throwIfAborted()
        if (id !== 'fixture' || bleOpen) throw new Error('Mock peer unavailable.')
        bleOpen = true
        return {
          async subscribeNotifications(fn) { return bleRx.on(event => fn(event.channel, event.bytes)) },
          async armNotifications(s) { s.throwIfAborted() },
          async writeFFF5(bytes, s) { s.throwIfAborted(); if (!bleOpen) throw new Error('Closed'); writes.push(bytes.slice()) },
          async disconnect() { bleOpen = false },
        }
      },
    },
    rtmp: { async listen(_bind, s) {
      s.throwIfAborted()
      if (mediaOpen) throw new Error('Listener already active')
      mediaOpen = true
      return { previewId: 'mock-preview', onFrame: frames.on, onCameraPcm: camera.on,
        async stop() { mediaOpen = false } }
    } },
    audioOut: {
      async play(id, pcm, _rate, s) {
        s.throwIfAborted()
        const generation = ++audioGeneration
        const route = outputRoute
        let started = false
        try { for await (const part of pcm) {
          if (s.aborted || generation !== audioGeneration) break
          if (!started && part.length) {
            started = true; playback.push({ ...now(), utteranceId: id, phase: 'start', route })
          }
        } } finally {
          if (started) playback.push({ ...now(), utteranceId: id, phase: 'end', route })
        }
      }, async stop() { audioGeneration++ }, onPlayback: playback.on,
    },
    display: { update(state) { view = state }, onAction: actions.on },
    lifecycle: { now, onEvent: life.on, async openUserMic(fn, s) { s.throwIfAborted(); return mic.on(fn) } },
  }
  return { bridge, writes, get view() { return view },
    advance(delta: number) { if (!Number.isFinite(delta) || delta < 0) throw new Error('Invalid time'); ms += delta },
    notify(bytes: Uint8Array, channel: 'FFF4' | 'FFF5' = 'FFF4') { if (bleOpen) bleRx.push({ bytes, channel }) },
    frame(f: VideoFrame) { if (mediaOpen) frames.push(f) },
    pcm(c: PcmChunk) { if (c.source === 'user_mic') mic.push({ ...c, source: 'user_mic' })
      else if (mediaOpen) camera.push({ ...c, source: 'camera_mic' }) },
    lifecycle(e: LifecycleEvent) { if (e.type === 'audioRoute') outputRoute = e.output; life.push({ ...now(), ...e }) },
    action: actions.push,
  }
}
