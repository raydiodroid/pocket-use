import type { BleLink, CropRegion, HardwareBridge, InputMode, MediaListener, PcmChunk, Source, Stamp, VideoFrame, ViewState } from './bridge.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import type { AbsoluteGimbalTarget, CameraControlInput, FrameCompareInput, GimbalPathInput, GimbalSettingsInput, MoveGimbalOptions, Observation, Status, StopGimbalInput, TrackSubjectInput, VelocityGimbalInput } from './index.js'
import type { RecenterMode } from './commands.js'
import type { WatchOptions } from './observation.js'
import { ObservationGate } from './observation.js'
import { EchoGuard, VoicePipeline } from './speech.js'
import type { SpeechHooks, SpeechProvider } from './speech.js'
import { createPocketToolsSession } from './tools.js'
import type { DeviceTelemetrySnapshot } from './tools.js'
import { GimbalFault, manualFailure } from './gimbal.js'
import type { Motion } from './gimbal.js'
import { appPresenceFrame, openDatalink } from './datalink.js'

export interface Services extends SpeechHooks {
  // The DSH adapter resumes a bound main session and returns its decision.
  wake(frames: readonly VideoFrame[], signal: AbortSignal): Promise<'NO_OP' | { reply: AsyncIterable<string> }>
  reclaim(count: number): void
  image(view: 'stable' | 'recent', afterMs: number | null, signal: AbortSignal): Promise<Observation>
  zoomImage?(region: CropRegion, afterMs: number | null, signal: AbortSignal): Promise<Observation>
  latestLumaGrid?(): { grid: Uint8Array; atMs: number } | null
  /** One subscription owns all frame consumers, including the local preview and host extensions. */
  videoFrame?(frame: VideoFrame): void
  stopping?(): void
  isPrivacyPaused?(): boolean
  setPrivacyPaused?(paused: boolean): void
  status(): Status
  // Urgent, validated host stop if available; invalidate any unsent device write immediately.
  interruptMotion(): void
  // Complete the authorized stop/exit transaction while the live control link is available.
  stopCameraStream?(signal: AbortSignal): Promise<void>
  // Notify the BLE livestream controller that Wi-Fi STA UDP:9004 claimed DUML host 0x02.
  staControlOpened?(): void
  report(message: string, source?: 'gimbal'): void
  trace?(entry: DiagnosticRecord): void
  onOwned?(): void
  attitudeChanged?(attitude: NonNullable<Status['attitude']>): void
  deviceTelemetryChanged?(telemetry: DeviceTelemetrySnapshot): void
  closed?(): void
  profileChanged?(profile: '480p' | '720p' | '1080p'): void
  quiet(): boolean
}

/** Owns subscriptions for one already authorized live generation or an explicitly constructed mock. */
export async function mountPocket(bridge: HardwareBridge, link: BleLink, media: MediaListener,
  services: Services, provider: SpeechProvider | undefined, options: {
    execute: boolean; confirmRisk: boolean; observe?: boolean; watchOptions?: Partial<WatchOptions>; input?: InputMode; delayMs: number; jitterMs: number
    localConsole?: boolean; controlRoute?: 'ble' | 'sta'; profile?: '480p'|'720p'|'1080p'; signal?: AbortSignal
    existingSta?: Awaited<ReturnType<typeof openDatalink>>; apDirect?: boolean; frameDelayMs?: number
  }) {
  if (options.execute !== true || options.confirmRisk !== true) throw new Error('Session requires execute and risk confirmation.')
  const epoch = bridge.lifecycle.now().epoch
  const inputMode = options.input ?? 'camera_mic'
  if (!['camera_mic', 'user_mic', 'both'].includes(inputMode)) throw new Error('Unknown microphone selection.')
  const abort = new AbortController()
  const transport = new AbortController()
  let awaitingBrake = false
  options.signal?.throwIfAborted()
  const route = options.controlRoute ?? 'ble'
  let sta: Awaited<ReturnType<typeof openDatalink>> | undefined = options.existingSta
  const gate = new ObservationGate(epoch, options.watchOptions)
  const unsubscribe: (() => void)[] = []
  if (sta) {
    unsubscribe.push(() => { void sta?.close().catch(() => services.report('STA close unconfirmed')); sta = undefined })
  }
  const taps = new Set<(bytes: Uint8Array, channel?: 'FFF4' | 'FFF5', received?: Stamp) => void>()
  let active = true, watching = options.observe === true, ticket: number | null = null
  let wakeAbort: AbortController | undefined
  const view: ViewState = { muted: false, watching, layout: 'embodied', previewVisible: true, previewId: media.previewId,
    inputMode, profile: options.profile ?? '480p', subtitle: '', expressionImage: null, cardImage: null,
    ble: options.apDirect ? 'disconnected' : 'connected', rtmp: 'streaming', sta: options.existingSta ? 'connected' : 'disconnected',
    dsh: options.localConsole ? 'disconnected' : 'connected', model: 'unknown', activeInputs: inputMode === 'both' ? ['camera_mic', 'user_mic'] : [inputMode],
    privacyPaused: services.isPrivacyPaused?.() === true }
  let resumeAfter = -Infinity
  let operatorPaused = view.privacyPaused === true
  let pausedBy: string | undefined
  const voice = new VoicePipeline(bridge, provider, {
    cameraInput: services.cameraInput,
    emit: (event, payload) => services.emit(event, payload),
    reply: (source, text, signal) => services.reply(source, text, signal),
    caption(text) { if (active) { view.subtitle = text; render(); services.caption?.(text) } },
  }, inputMode, new EchoGuard(options.delayMs, options.jitterMs))
  const raw = createPocketToolsSession({
    epoch, now: () => bridge.lifecycle.now(), status: () => services.status(),
    ...(route === 'sta' ? {
      route: 'sta' as const,
      onSta(fn: (data: Uint8Array, received?: Stamp) => void) {
        const tap = (data:Uint8Array, _channel?:string, received?:Stamp) => fn(data,received)
        taps.add(tap);return () => { taps.delete(tap) }
      },
      writeSta(bytes: Uint8Array, signal: AbortSignal) {
        if (!sta) throw new Error('Verified STA link unavailable')
        return sta.write(bytes, signal)
      },
    } : {
      onBle(fn: (data: Uint8Array, channel?: 'FFF4' | 'FFF5', received?: Stamp) => void) { taps.add(fn); return () => { taps.delete(fn) } },
      writeBle: (bytes: Uint8Array, signal: AbortSignal) => link.writeFFF5(bytes, signal),
    }),
    attitudeChanged: services.attitudeChanged,
    deviceTelemetryChanged: services.deviceTelemetryChanged,
    trace: services.trace,
    interruptMotion: () => services.interruptMotion(),
    motionMask: (moving: boolean) => gate.motion(moving, bridge.lifecycle.now().atMs),
    image: (v: 'stable' | 'recent', after: number | null, signal: AbortSignal) => services.image(v, after, signal),
    ...(services.zoomImage ? { zoomImage: (r: CropRegion, after: number | null, signal: AbortSignal) => services.zoomImage!(r, after, signal) } : {}),
    ...(services.latestLumaGrid ? { latestLumaGrid: () => services.latestLumaGrid!() } : {}),
    isPrivacyPaused: () => view.privacyPaused === true,
    setPrivacyPaused: changePrivacy,
    ...(options.frameDelayMs !== undefined ? { frameDelayMs: options.frameDelayMs } : {}),
  }, { execute: options.execute, riskConfirmed: options.confirmRisk })
  function reserveTurn(owner: number | null) {
    if (!active || (owner !== null && (owner !== ticket || !gate.reserveTurn(owner))))
      throw new Error('Autonomous motion budget exhausted or closed.')
  }
  function motionSignal(s: AbortSignal, reserve = true) {
    s.throwIfAborted()
    if (reserve) reserveTurn(ticket)
    return ticket !== null && wakeAbort ? AbortSignal.any([s, wakeAbort.signal, abort.signal]) : AbortSignal.any([s, abort.signal])
  }
  function observedMotionSignal(s: AbortSignal) {
    s.throwIfAborted()
    if (services.status().canConfirmPostMotionFrame === false)
      throw Error('接收延迟上界未标定，无法验证转稳后的新画面。本次未移动云台。请标定后重新连接，或使用工作台手动控制。')
    return motionSignal(s)
  }
  const session = {
    epoch, status: (): Status => {
      const state = raw.status()
      return active ? { ...state, activeInputs: view.activeInputs } : { ...state, ble: 'disconnected', rtmp: 'stopped', control: 'none',
        attitude: null, activeInputs: [], batteryPercent: null, batteryCharging: null, temperatureC: null, overheat: null }
    },
    look: (v: 'stable'|'recent', s: AbortSignal) => raw.look(v, AbortSignal.any([s, abort.signal])),
    zoom: (r: CropRegion, s: AbortSignal) => raw.zoom!(r, AbortSignal.any([s, abort.signal])),
    // Tool API convention: +yaw_delta_deg pans RIGHT (-dYawRel), +pitch_delta_deg tilts UP (+dLevelPitch).
    // tools.ts uses pose-aligned signs (+yaw = +dYawRel left, +pitch = +dLevelPitch up) and applies wire-sign compensation internally.
    move(y: number, p: number, s: AbortSignal, speedDegPerSec?: number, options?: MoveGimbalOptions) {
      return raw.move(-y, p, observedMotionSignal(s), speedDegPerSec, options)
    },
    moveAbsolute(target: AbsoluteGimbalTarget, s: AbortSignal) {
      return raw.moveAbsolute!(target, observedMotionSignal(s))
    },
    moveVelocity(input: VelocityGimbalInput, s: AbortSignal) {
      return raw.moveVelocity!({
        ...input,
        ...(input.yawDps !== undefined ? { yawDps: -input.yawDps } : {}),
      }, observedMotionSignal(s))
    },
    recenter(m: RecenterMode, s: AbortSignal) { return raw.recenter(m, motionSignal(s)) },
    gimbalSettings(input: GimbalSettingsInput, s: AbortSignal) {
      return raw.gimbalSettings!(input, input.preset?.action === 'goto' ? motionSignal(s) : AbortSignal.any([s, abort.signal]))
    },
    cameraControl(input: CameraControlInput, s: AbortSignal) {
      return raw.cameraControl!(input, AbortSignal.any([s, abort.signal]))
    },
    trackSubject(input: TrackSubjectInput, s: AbortSignal) {
      return raw.trackSubject!(input, input.action === 'start' ? motionSignal(s) : AbortSignal.any([s, abort.signal]))
    },
    compareFrames(input: FrameCompareInput, s: AbortSignal) {
      return raw.compareFrames!(input, AbortSignal.any([s, abort.signal]))
    },
    async setPrivacyPause(paused: boolean, s: AbortSignal, requester?: string) {
      s.throwIfAborted()
      abort.signal.throwIfAborted()
      if (!paused && view.privacyPaused && (operatorPaused || pausedBy !== requester))
        throw new Error('隐私暂停只能由发起暂停的会话或操作者在控制台恢复。')
      if (paused && !view.privacyPaused) pausedBy = requester
      changePrivacy(paused)
      return {paused, status: session.status()}
    },
    stopGimbal(input: StopGimbalInput, s: AbortSignal) {
      return raw.stopGimbal!(input, AbortSignal.any([s, abort.signal]))
    },
    runGimbalPath(input: GimbalPathInput, s: AbortSignal) {
      const owner = ticket
      return raw.runGimbalPath!(input, motionSignal(s, false), () => reserveTurn(owner))
    },
  }
  function render() {
    if (active) {
      const state = services.status()
      view.ble = state.ble; view.rtmp = state.rtmp
      view.sta = sta ? 'connected' : 'disconnected'
      view.model = state.modelLink === 'online' ? 'available' : state.modelLink === 'offline' ? 'unavailable' : 'unknown'
    }
    bridge.display.update({ ...view })
  }
  function watch(on: boolean) {
    if (on === watching || (!active && on)) return
    watching = on; view.watching = on; gate.enable(on && !view.privacyPaused)
    if (!on) wakeAbort?.abort()
    if (active) render()
  }
  function setPrivacyPaused(paused: boolean) {
    if (!active) return
    if (paused) operatorPaused = true
    changePrivacy(paused)
    if (!paused) operatorPaused = false
  }
  function changePrivacy(paused: boolean) {
    if (!active || view.privacyPaused === paused) return
    if (!paused) {
      const now = bridge.lifecycle.now()
      if (now.epoch !== epoch || !Number.isFinite(now.atMs)) throw Error('Media clock unavailable.')
      resumeAfter = now.atMs
      pausedBy = undefined
    }
    view.privacyPaused = paused
    try {
      services.setPrivacyPaused?.(paused)
      voice.setPrivacyPaused(paused)
    } catch {
      // A broken sink must not leave a partial pause or reopen the other sinks.
      void stop(true)
      throw new Error('Media pause could not be synchronized. Session stopped.')
    }
    gate.enable(watching && !paused)
    if (paused) {
      wakeAbort?.abort()
      for (const lane of jobs.values()) lane.chunks.length = 0
    }
    raw.notifyPrivacyChanged()
    render()
  }
  let closing: Promise<void> | undefined
  function stop(requestCameraStop = false): Promise<void> {
    if (!active) return closing ?? Promise.resolve()
    active = false
    try { services.stopping?.() } catch { /* Continue braking and closing all transports. */ }
    awaitingBrake = true
    const brake = raw.brakeBeforeClose()
    watch(false); abort.abort()
    voice.stop()
    for (const lane of jobs.values()) lane.chunks.length = 0
    // Keep the RTMP TCP:1935 listener open until the camera cleanly acknowledges
    // 02/8E (stop) + 02/E1 (exit); closing RTMP first triggers "直播已中断" on Pocket 3.
    closing = (async () => {
      if (brake) {
        const result = await brake.catch(() => 'unconfirmed')
        services.trace?.({ level: result === 'acked' ? 'info' : 'warn', category: 'gimbal',
          event: 'gimbal.shutdown_brake', fields: { result } })
      }
      awaitingBrake = false
      raw.stop(); raw.dispose()
      for (const off of unsubscribe.splice(0)) off()
      transport.abort()
      try {
        if (requestCameraStop && !options.apDirect) {
          if (services.stopCameraStream) await services.stopCameraStream(AbortSignal.timeout(75000))
          else services.report('Camera stream stop unconfirmed; check the camera')
        }
      } catch { services.report('Camera stream stop unconfirmed; check the camera') }
      finally {
        await media.stop().catch(() => services.report('Local receiver stop unconfirmed'))
        if (!options.apDirect) await link.disconnect().catch(() => services.report('BLE disconnect unconfirmed'))
        services.closed?.()
      }
    })()
    view.privacyPaused = true; view.watching = false; view.ble = 'disconnected'; view.rtmp = 'stopped'; view.sta = 'disconnected'; view.previewId = null; view.activeInputs = []
    render()
    return closing
  }
  // Serialize chunks per input; bound each queue and reset partial STT on overflow.
  const jobs = new Map<Source, { running: boolean; chunks: PcmChunk[] }>()
  function input(chunk: PcmChunk) {
    if (!active || view.privacyPaused || chunk.received.epoch !== epoch) return
    const duration = 1000 * chunk.pcm.byteLength / (2 * chunk.channels * chunk.sampleRateHz)
    const delay = chunk.source === 'camera_mic' ? (options.frameDelayMs ?? 0) : 0
    if (chunk.received.atMs - duration - delay <= resumeAfter) return
    let lane = jobs.get(chunk.source)
    if (!lane) { lane = { running: false, chunks: [] }; jobs.set(chunk.source, lane) }
    if (lane.chunks.length >= 32) { lane.chunks.length = 0; voice.gap(chunk.source); services.report('audio input gap') }
    lane.chunks.push(chunk)
    if (lane.running) return
    lane.running = true
    const queue = lane
    void (async () => {
      try { while (active && queue.chunks.length) await voice.input(queue.chunks.shift()!) }
      catch {
        if (active && jobs.get(chunk.source) === queue) {
          voice.gap(chunk.source)
          services.report('STT unavailable')
        }
      }
      finally { queue.running = false }
    })()
  }
  let sourceChange = 0
  let micOff: (() => void) | undefined
  let micGeneration = 0
  function invalidateMic() {
    ++micGeneration
    const off = micOff
    micOff = undefined
    off?.()
    const queue = jobs.get('user_mic')
    if (queue) queue.chunks.length = 0
    jobs.delete('user_mic')
    voice.invalidateInput('user_mic')
  }
  async function selectInput(mode: InputMode) {
    const generation = ++sourceChange
    if (mode !== 'camera_mic' && !micOff) {
      try {
        const owned = ++micGeneration
        const off = await bridge.lifecycle.openUserMic(chunk => {
          if (owned === micGeneration && micOff) input(chunk)
        }, abort.signal)
        if (!active || generation !== sourceChange) { off(); return }
        micOff = off
      } catch (err) {
        if (active && generation === sourceChange) services.report('本机/耳机麦克风不可用，已保持当前音频输入。')
        throw err
      }
    }
    if (mode === 'camera_mic' && micOff) invalidateMic()
    for (const [source, lane] of jobs) if (mode !== 'both' && source !== mode) lane.chunks.length = 0
    voice.setInputs(mode)
    view.inputMode = mode
    view.activeInputs = mode === 'both' ? ['camera_mic', 'user_mic'] : [mode]
    render()
  }
  unsubscribe.push(() => { ++sourceChange; micOff?.(); micOff = undefined })
  const externalStop = () => { void stop(true) }
  options.signal?.addEventListener('abort', externalStop, {once: true})
  unsubscribe.push(() => options.signal?.removeEventListener('abort', externalStop))
  try {
    services.onOwned?.()
    unsubscribe.push(bridge.lifecycle.onEvent(e => {
      if (!active) return
      if (e.epoch !== epoch) {
        services.trace?.({ level: 'warn', category: 'lifecycle', event: 'lifecycle.stop', fields: { reason: 'epoch_mismatch', type: e.type } })
        void stop(false)
        return
      }
      if (e.type === 'rtmpPhase' && e.phase === 'failed') {
        services.trace?.({ level: 'warn', category: 'lifecycle', event: 'lifecycle.rtmp_failed', fields: { code: e.code } })
        return
      }
      if (e.type === 'link' && !e.connected && (e.link === 'rtmp' || e.link === route)) {
        services.trace?.({
          level: 'warn', category: 'lifecycle', event: 'lifecycle.stop',
          fields: { reason: 'link_lost', link: e.link, ...(e.error?.code ? { code: e.error.code } : {}) },
        })
        const gracefulBleStop = e.link === 'sta' && !options.apDirect && services.status().ble === 'connected'
        void stop(gracefulBleStop)
        return
      }
        if (e.type === 'link' && e.link === 'ble') {
          view.ble = e.connected ? 'connected' : 'disconnected'
          render()
          return
        }
        if (e.type === 'foreground' && !e.active) {
        services.trace?.({ level: 'info', category: 'lifecycle', event: 'lifecycle.stop', fields: { reason: 'backgrounded' } })
        void stop(true)
        return
      }
      if (e.type === 'thermal') {
        services.trace?.({ level: e.level === 'critical' ? 'error' : 'warn', category: 'lifecycle', event: 'lifecycle.thermal', fields: { level: e.level } })
        if (e.level === 'critical') {
          services.trace?.({ level: 'error', category: 'lifecycle', event: 'lifecycle.stop', fields: { reason: 'thermal_critical' } })
          void stop(true)
          return
        }
        if (e.level === 'serious') {
          services.report('手机温度偏高，已自动降帧保活（不断流）')
        }
        return
      }
      if (e.type === 'memoryPressure') {
        services.trace?.({ level: 'warn', category: 'lifecycle', event: 'lifecycle.memory_pressure' })
        for (const lane of jobs.values()) lane.chunks.length = 0
        services.report('系统内存紧张，已清理缓冲并保留相机连接')
        return
      }
      if (e.type === 'micInvalidated') {
        ++sourceChange
        invalidateMic()
        view.activeInputs = view.activeInputs.filter(source => source !== 'user_mic')
        render()
        services.report('本机麦克风已中断，恢复后请重新选择音源。')
        return
      }
      if (e.type === 'audioRoute') voice.setRoute(e.output, e.atMs)
      if (e.type === 'mediaGap' && e.stream !== 'video') voice.gap(e.stream)
    }), bridge.display.onAction(action => {
      if (action === 'emergencyStop') {
        services.trace?.({ level: 'info', category: 'lifecycle', event: 'lifecycle.stop', fields: { reason: 'emergency_stop' } })
        stop(true)
        return
      }
    }))
    if (route !== 'sta' && route !== 'ble') throw new Error('Invalid control route')
    if (services.status().rtmp !== 'streaming') throw new Error('Confirmed RTMP publisher required')
    if (route === 'sta') {
      services.staControlOpened?.()
      if (options.existingSta) {
        sta = options.existingSta
        sta.setReceiver((bytes, received) => { if (active || awaitingBrake) for (const tap of taps) tap(bytes, undefined, received) })
        services.trace?.({level:'info', category:'sta', event:'sta.attached'})
        if (options.apDirect) {
          let presenceSeq = 0x7a10
          const refresh = setInterval(() => {
            if (!active || !sta || abort.signal.aborted) return
            presenceSeq = (presenceSeq + 1) & 0xffff
            void sta.write(appPresenceFrame(presenceSeq), abort.signal).catch(() => {})
          }, 1500)
          unsubscribe.push(() => clearInterval(refresh))
        }
      } else {
        if (!media.openStaControl) throw new Error('STA transport unavailable')
        const staStart = performance.now()
        services.trace?.({level:'info', category:'sta', event:'sta.open'})
        const socket = await media.openStaControl(abort.signal)
        const control = await openDatalink(socket, options, transport.signal, (bytes,received) => {
          if (active || awaitingBrake) for (const tap of taps) tap(bytes,undefined,received)
        }, () => { void stop(!options.apDirect && services.status().ble === 'connected') }, services.trace)
        if (!active) { await control.close(); abort.signal.throwIfAborted() }
        sta = control
        services.trace?.({level:'info', category:'sta', event:'sta.ready', fields:{ms:Math.round(performance.now()-staStart)}})
        unsubscribe.push(() => { void sta?.close().catch(() => services.report('STA close unconfirmed')); sta = undefined })
      }
    } else {
      if (media.verifyPublisher) await media.verifyPublisher(abort.signal)
      abort.signal.throwIfAborted()
      services.trace?.({level:'info', category:'ble', event:'control.ble_ready'})
      const endNotifications = await link.subscribeNotifications((channel, bytes, received) => {
        if (active || awaitingBrake) for (const tap of taps) tap(bytes, channel, received)
      })
      if (!active) { endNotifications(); abort.signal.throwIfAborted() }
      unsubscribe.push(endNotifications)
      await link.armNotifications(abort.signal)
    }
    abort.signal.throwIfAborted()
    gate.enable(watching && !view.privacyPaused)
    unsubscribe.push(media.onFrame(frame => {
      if (!active || view.privacyPaused || frame.received.epoch !== epoch) return
      // The bridge stamps arrival before its asynchronous dispatch queues. A calibrated
      // lower bound also excludes pictures that were in transit during the pause.
      const earliest = frame.captureEarliestMs ?? frame.received.atMs
      if (!Number.isFinite(frame.received.atMs) || !Number.isFinite(earliest) ||
        earliest > frame.received.atMs || earliest <= resumeAfter) return
      services.videoFrame?.(frame)
      if (!active || view.privacyPaused || earliest <= resumeAfter) return
      const next = gate.sample(frame, services.quiet())
      if (next === null) return
      ticket = next
      const controller = new AbortController(); wakeAbort = controller
      void Promise.resolve().then(() => controller.signal.aborted ? 'NO_OP' as const : services.wake(gate.history(), controller.signal)).then(async result => {
        if (controller.signal.aborted || ticket !== next) return
        if (result !== 'NO_OP') await voice.speak(result.reply, controller.signal)
        if (controller.signal.aborted || ticket !== next) return
        const folded = gate.finish(next, result === 'NO_OP' ? 'NO_OP' : 'SPOKE')
        if (folded) services.reclaim(folded.count)
      }).catch(() => {
        gate.finish(next, 'FAILED')
        if (active && !controller.signal.aborted) services.report('Visual observation unavailable')
      })
        .finally(() => {
          controller.abort()
          if (ticket === next) { ticket = null; wakeAbort = undefined }
        })
    }))
    unsubscribe.push(media.onCameraPcm(input))
    await selectInput(inputMode)
    abort.signal.throwIfAborted()
    const publishGimbalNotice = (notice: string) => {
      if (!active) return
      view.gimbalNotice = notice
      view.subtitle = notice
      render()
      services.report(notice, 'gimbal')
    }
    const formatSoftLimitNotice = (info: { axes: readonly ('yaw' | 'pitch' | 'roll')[]; yawRelativeDeg: number; pitchDeg: number }) => {
      const names = info.axes.map(a => a === 'yaw' ? '水平(yaw)' : a === 'pitch' ? '俯仰(pitch)' : '横滚(roll)').join('、')
      return `云台${names || ''}已到达行程边界（yaw=${info.yawRelativeDeg}°, pitch=${info.pitchDeg}°），向反方向推动即可退回。`
    }
    unsubscribe.push(bridge.display.onAction(action => {
      if (!active || action === 'emergencyStop') return
      if (action === 'interrupt') voice.interrupt()
      if (action === 'mute') { voice.setMuted(!voice.muted); view.muted = voice.muted }
      if (action === 'startWatch' || action === 'stopWatch') {
        if (options.localConsole) services.report('请在 DSH 对话中打开面板以使用主动观察。')
        else if (watching !== (action === 'startWatch')) watch(action === 'startWatch')
        return
      }
      if (action === 'toggleLayout') view.layout = view.layout === 'embodied' ? 'viewfinder' : 'embodied'
      if (action === 'togglePreview') view.previewVisible = !view.previewVisible
      if (action === 'togglePrivacy') {
        setPrivacyPaused(!view.privacyPaused)
        return
      }
      // tools.ts pose-aligned signs (+yaw = +dYawRel left, +pitch = +dLevelPitch up); wire signs are handled in tools.ts.
      const nudge = { nudgeLeft: [5, 0], nudgeRight: [-5, 0], nudgeUp: [0, 5], nudgeDown: [0, -5] }
      const steer = { steerLeft: [1, 0], steerRight: [-1, 0], steerUp: [0, 1], steerDown: [0, -1] }
      if (action === 'profile480' || action === 'profile720') {
        view.profile = action === 'profile480' ? '480p' : '720p'
        services.profileChanged?.(view.profile)
      }
      const manual = async (command: Extract<Motion, { kind: 'angle' | 'recenter' }>) => {
        let notice: string
        const started = performance.now()
        const cmdMeta = command.kind === 'recenter'
          ? {kind:'recenter', mode:command.mode, route}
          : {kind:'angle', yaw:command.yawDeg, pitch:command.pitchDeg,
            ...(command.maxRateDps !== undefined ? {rateDps:command.maxRateDps} : {}), route}
        services.trace?.({level:'info', category:'gimbal', event:'gimbal.manual_start', fields:cmdMeta})
        try {
          await raw.manualMotion(command,abort.signal)
          notice = '已从云台姿态确认动作完成并转稳。'
          services.trace?.({level:'info', category:'gimbal', event:'gimbal.manual_ok',
            fields:{...cmdMeta, ms:Math.round(performance.now()-started)}})
        } catch (error) {
          notice = manualFailure(error,command,route)
          services.trace?.({level:'warn', category:'gimbal', event:'gimbal.manual_fail',
            fields:{...cmdMeta, ms:Math.round(performance.now()-started),
              fault:error instanceof GimbalFault ? error.code : 'unknown',
              ...(error instanceof GimbalFault && error.status !== undefined
                ? {status:'0x'+error.status.toString(16).padStart(2,'0')} : {})}})
        }
        publishGimbalNotice(notice)
      }
      // Motion commands update the display on completion or failure. A held
      // button's keepalive has no view change to send to the web or native UI.
      if (action === 'center' || action === 'selfie') {
        void manual({kind:'recenter',mode:action})
        return
      }
      if (action in nudge) {
        const [y, p] = nudge[action as keyof typeof nudge]
        void manual({kind:'angle',yawDeg:y,pitchDeg:p,maxRateDps:raw.getRotationSpeed()})
        return
      }
      if (action in steer) {
        const [y, p] = steer[action as keyof typeof steer]
        try {
          raw.manualSteer(y, p, summary => {
            if (!active) return
            if (summary.fault) {
              publishGimbalNotice(manualFailure(summary.fault, {kind:'gimbalVelocity', yawDps:y, pitchDps:p, enable:true}, route))
            } else if (!summary.softLimitAxes?.length) {
              publishGimbalNotice('已请求停止云台。')
            }
          }, info => { publishGimbalNotice(formatSoftLimitNotice(info)) })
        } catch (error) {
          publishGimbalNotice(manualFailure(error, {kind:'gimbalVelocity', yawDps:y, pitchDps:p, enable:true}, route))
        }
        return
      }
      if (action === 'steerStop') {
        const summary = raw.stopSteer()
        if (summary && !summary.softLimitAxes?.length) publishGimbalNotice('已请求停止云台。')
        return
      }
      render()
    }))
    // selectInput() already delivered the initial view.
    return {
      session, stop, voice, gate, setPrivacyPaused, watch, selectInput,
      // Operator controls are independent of a concurrent model wake's turn budget.
      manualTracking: (input: TrackSubjectInput, s: AbortSignal) => raw.trackSubject!(input, AbortSignal.any([s, abort.signal])),
      manualPath: (input: GimbalPathInput, s: AbortSignal) => raw.runGimbalPath!(input, AbortSignal.any([s, abort.signal])),
      manualSettings: (input: GimbalSettingsInput, s: AbortSignal) => raw.gimbalSettings!(input, AbortSignal.any([s, abort.signal])),
      manualJoystick(x: number, y: number, request?: AbortSignal) {
        if (!active) return false
        if (Math.hypot(x, y) < 0.05) {
          raw.stopSteer('center')
          return false
        }
        // A late request may not restart motion. A release always takes effect.
        request?.throwIfAborted()
        try {
          // UI joystick: +x right (-dYawRel), +y up (+dLevelPitch); tools.ts handles wire-sign compensation.
          raw.manualSteer(-x, y, summary => {
            if (!active || !summary.fault) return
            publishGimbalNotice(manualFailure(summary.fault, { kind: 'gimbalVelocity', yawDps: -x, pitchDps: y, enable: true }, route))
          }, info => { publishGimbalNotice(formatSoftLimitNotice(info)) })
        } catch (error) {
          const msg = manualFailure(error, { kind: 'gimbalVelocity', yawDps: -x, pitchDps: y, enable: true }, route)
          publishGimbalNotice(msg)
          throw new Error(msg, { cause: error })
        }
        return true
      },
      present(update: Partial<Pick<ViewState, 'subtitle' | 'expressionImage' | 'cardImage'>>) {
        if (active) { Object.assign(view, update); render() }
      },
    }
  } catch (error) { await stop(true); throw error }
}
