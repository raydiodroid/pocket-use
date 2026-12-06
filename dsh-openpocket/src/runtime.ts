import type { BleLink, CropRegion, HardwareBridge, InputMode, MediaListener, PcmChunk, Source, Stamp, VideoFrame, ViewState } from './bridge.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import type { CameraControlInput, FrameCompareInput, GimbalPathInput, GimbalSettingsInput, Observation, Status, StopGimbalInput, TrackSubjectInput } from './index.js'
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
  options.signal?.throwIfAborted()
  const route = options.controlRoute ?? 'ble'
  let sta: Awaited<ReturnType<typeof openDatalink>> | undefined
  const gate = new ObservationGate(epoch, options.watchOptions)
  const unsubscribe: (() => void)[] = []
  const taps = new Set<(bytes: Uint8Array, channel?: 'FFF4' | 'FFF5', received?: Stamp) => void>()
  let active = true, watching = options.observe === true, ticket: number | null = null
  let wakeAbort: AbortController | undefined
  const view: ViewState = { muted: false, watching, layout: 'embodied', previewVisible: true, previewId: media.previewId,
    inputMode, profile: options.profile ?? '480p', subtitle: '', expressionImage: null, cardImage: null,
    ble: options.apDirect ? 'disconnected' : 'connected', rtmp: 'streaming', sta: options.existingSta ? 'connected' : 'disconnected',
    dsh: options.localConsole ? 'disconnected' : 'connected', model: 'unknown', activeInputs: inputMode === 'both' ? ['camera_mic', 'user_mic'] : [inputMode],
    privacyPaused: services.isPrivacyPaused?.() === true }
  const voice = new VoicePipeline(bridge, provider, {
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
    ...(services.isPrivacyPaused ? { isPrivacyPaused: () => services.isPrivacyPaused!() } : {}),
    ...(services.setPrivacyPaused ? { setPrivacyPaused: (paused: boolean) => services.setPrivacyPaused!(paused) } : {}),
    ...(options.frameDelayMs !== undefined ? { frameDelayMs: options.frameDelayMs } : {}),
  }, { execute: options.execute, riskConfirmed: options.confirmRisk })
  function motionSignal(s: AbortSignal) {
    if (!active || (ticket !== null && !gate.reserveTurn(ticket))) throw new Error('Autonomous motion budget exhausted or closed.')
    return ticket !== null && wakeAbort ? AbortSignal.any([s, wakeAbort.signal, abort.signal]) : AbortSignal.any([s, abort.signal])
  }
  const session = {
    epoch, status: (): Status => {
      const state = raw.status()
      return active ? { ...state, activeInputs: view.activeInputs } : { ...state, ble: 'disconnected', rtmp: 'stopped', control: 'none',
        attitude: null, activeInputs: [], batteryPercent: null, temperatureC: null, overheat: null }
    }, look: raw.look.bind(raw),
    zoom: raw.zoom ? raw.zoom.bind(raw) : undefined,
    // Pocket 3 04/14 wire signs are inverted relative to operator/camera-frame right (+yaw) and up (+pitch)
    // (confirmed live on 01.07.05.01: wire -yaw turns right, wire -pitch tilts up).
    move(y: number, p: number, s: AbortSignal, speedDegPerSec?: number) {
      return raw.move(-y, -p, motionSignal(s), speedDegPerSec)
    },
    recenter(m: 'center' | 'selfie', s: AbortSignal) { return raw.recenter(m, motionSignal(s)) },
    gimbalSettings(input: GimbalSettingsInput, s: AbortSignal) {
      return raw.gimbalSettings!(input, AbortSignal.any([s, abort.signal]))
    },
    cameraControl(input: CameraControlInput, s: AbortSignal) {
      return raw.cameraControl!(input, AbortSignal.any([s, abort.signal]))
    },
    trackSubject(input: TrackSubjectInput, s: AbortSignal) {
      return raw.trackSubject!(input, AbortSignal.any([s, abort.signal]))
    },
    compareFrames(input: FrameCompareInput, s: AbortSignal) {
      return raw.compareFrames!(input, AbortSignal.any([s, abort.signal]))
    },
    setPrivacyPause(paused: boolean, s: AbortSignal) {
      return raw.setPrivacyPause!(paused, AbortSignal.any([s, abort.signal]))
    },
    stopGimbal(input: StopGimbalInput, s: AbortSignal) {
      return raw.stopGimbal!(input, AbortSignal.any([s, abort.signal]))
    },
    runGimbalPath(input: GimbalPathInput, s: AbortSignal) {
      return raw.runGimbalPath!(input, AbortSignal.any([s, abort.signal]))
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
    watching = on; view.watching = on; gate.enable(on && !view.privacyPaused)
    if (!on) { wakeAbort?.abort() }
  }
  function setPrivacyPaused(paused: boolean) {
    if (!active) return
    view.privacyPaused = paused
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
    active = false; watch(false); abort.abort()
    raw.stop(); raw.dispose(); voice.stop()
    for (const off of unsubscribe.splice(0)) off()
    // Keep the RTMP TCP:1935 listener open until the camera cleanly acknowledges
    // 02/8E (stop) + 02/E1 (exit); closing RTMP first triggers "直播已中断" on Pocket 3.
    closing = (async () => {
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
    view.watching = false; view.ble = 'disconnected'; view.rtmp = 'stopped'; view.sta = 'disconnected'; view.previewId = null; view.activeInputs = []
    render()
    return closing
  }
  // Serialize chunks per input; bound each queue and reset partial STT on overflow.
  const jobs = new Map<Source, { running: boolean; chunks: PcmChunk[] }>()
  function input(chunk: PcmChunk) {
    if (!active || view.privacyPaused || chunk.received.epoch !== epoch) return
    let lane = jobs.get(chunk.source)
    if (!lane) { lane = { running: false, chunks: [] }; jobs.set(chunk.source, lane) }
    if (lane.chunks.length >= 32) { lane.chunks.length = 0; voice.gap(chunk.source); services.report('audio input gap') }
    lane.chunks.push(chunk)
    if (lane.running) return
    lane.running = true
    const queue = lane
    void (async () => {
      try { while (active && queue.chunks.length) await voice.input(queue.chunks.shift()!) }
      catch { voice.gap(chunk.source); services.report('STT unavailable') }
      finally { queue.running = false }
    })()
  }
  let sourceChange = 0
  let micOff: (() => void) | undefined
  async function selectInput(mode: InputMode) {
    const generation = ++sourceChange
    if (mode !== 'camera_mic' && !micOff) {
      const off = await bridge.lifecycle.openUserMic(input, abort.signal)
      if (!active || generation !== sourceChange) { off(); return }
      micOff = off
    }
    if (mode === 'camera_mic') { micOff?.(); micOff = undefined }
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
    unsubscribe.push(bridge.lifecycle.onEvent(e => {
      if (e.epoch !== epoch || (e.type === 'link' && !e.connected && (e.link === 'rtmp' || e.link === route)) || (e.type === 'foreground' && !e.active)
        || (e.type === 'thermal' && (e.level === 'critical' || e.level === 'serious')) || e.type === 'memoryPressure') {
        void stop(e.epoch === epoch && e.type !== 'link')
        return
      }
      if (e.type === 'audioRoute') voice.setRoute(e.output, e.atMs)
      if (e.type === 'mediaGap' && e.stream !== 'video') voice.gap(e.stream)
    }), bridge.display.onAction(action => {
      if (action === 'emergencyStop') { stop(true); return }
    }))
    if (route !== 'sta' && route !== 'ble') throw new Error('Invalid control route')
    if (services.status().rtmp !== 'streaming') throw new Error('Confirmed RTMP publisher required')
    if (route === 'sta') {
      services.staControlOpened?.()
      if (options.existingSta) {
        sta = options.existingSta
        sta.setReceiver((bytes, received) => { if (active) for (const tap of taps) tap(bytes, undefined, received) })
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
        unsubscribe.push(() => { void sta?.close().catch(() => services.report('STA close unconfirmed')); sta = undefined })
      } else {
        if (!media.openStaControl) throw new Error('STA transport unavailable')
        const staStart = performance.now()
        services.trace?.({level:'info', category:'sta', event:'sta.open'})
        const socket = await media.openStaControl(abort.signal)
        const control = await openDatalink(socket, options, abort.signal, (bytes,received) => {
          if (active) for (const tap of taps) tap(bytes,undefined,received)
        }, () => stop(), services.trace)
        if (!active) { await control.close(); abort.signal.throwIfAborted() }
        sta = control
        services.trace?.({level:'info', category:'sta', event:'sta.ready', fields:{ms:Math.round(performance.now()-staStart)}})
        unsubscribe.push(() => { void sta?.close().catch(() => services.report('STA close unconfirmed')); sta = undefined })
      }
    } else {
      services.trace?.({level:'info', category:'ble', event:'control.ble_ready'})
      const endNotifications = await link.subscribeNotifications((channel, bytes, received) => {
        if (active) for (const tap of taps) tap(bytes, channel, received)
      })
      if (!active) { endNotifications(); abort.signal.throwIfAborted() }
      unsubscribe.push(endNotifications)
      await link.armNotifications(abort.signal)
    }
    abort.signal.throwIfAborted()
    watch(watching)
    unsubscribe.push(media.onFrame(frame => {
      if (!active || view.privacyPaused || frame.received.epoch !== epoch) return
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
        .finally(() => { if (ticket === next) ticket = null })
    }))
    unsubscribe.push(media.onCameraPcm(input))
    await selectInput(inputMode)
    abort.signal.throwIfAborted()
    unsubscribe.push(bridge.display.onAction(action => {
      if (action === 'emergencyStop') return
      if (action === 'interrupt') voice.interrupt()
      if (action === 'mute') { voice.setMuted(!voice.muted); view.muted = voice.muted }
      if (action === 'startWatch' || action === 'stopWatch') {
        if (options.localConsole) services.report('请在 DSH 对话中打开面板以使用主动观察。')
        else watch(action === 'startWatch' || !watching)
      }
      if (action === 'toggleLayout') view.layout = view.layout === 'embodied' ? 'viewfinder' : 'embodied'
      if (action === 'togglePreview') view.previewVisible = !view.previewVisible
      if (action === 'togglePrivacy') {
        const nextPaused = !(services.isPrivacyPaused?.() ?? view.privacyPaused === true)
        if (services.setPrivacyPaused) services.setPrivacyPaused(nextPaused)
        else setPrivacyPaused(nextPaused)
        return
      }
      // Pocket 3 04/14 wire signs (live-verified on 01.07.05.01): +yaw turns left, -yaw turns right; -pitch tilts up, +pitch tilts down.
      const nudge = { nudgeLeft: [5, 0], nudgeRight: [-5, 0], nudgeUp: [0, -5], nudgeDown: [0, 5] }
      const steer = { steerLeft: [1, 0], steerRight: [-1, 0], steerUp: [0, -1], steerDown: [0, 1] }
      const source = action === 'inputCamera' ? 'camera_mic' : action === 'inputUser' ? 'user_mic' : action === 'inputBoth' ? 'both' : undefined
      if (source) { void selectInput(source).catch(() => services.report('Microphone selection unavailable')); return }
      if (action === 'profile480' || action === 'profile720') {
        view.profile = action === 'profile480' ? '480p' : '720p'
        services.profileChanged?.(view.profile)
      }
      const publishGimbalNotice = (notice: string) => {
        if (!active) return
        view.gimbalNotice = notice
        view.subtitle = notice
        render()
        services.report(notice, 'gimbal')
      }
      const manual = async (command: Motion) => {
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
      if (action === 'center' || action === 'selfie')
        void manual({kind:'recenter',mode:action})
      if (action in nudge) {
        const [y, p] = nudge[action as keyof typeof nudge]
        void manual({kind:'angle',yawDeg:y,pitchDeg:p,maxRateDps:raw.getRotationSpeed()})
      }
      if (action in steer) {
        const [y, p] = steer[action as keyof typeof steer]
        try {
          raw.manualSteer(y, p, summary => {
            if (!active) return
            publishGimbalNotice(summary.fault
              ? manualFailure(summary.fault, {kind:'angle', yawDeg:y, pitchDeg:p}, route)
              : '连续转向已停止。')
          })
        } catch (error) {
          publishGimbalNotice(manualFailure(error, {kind:'angle', yawDeg:y, pitchDeg:p}, route))
        }
      }
      if (action === 'steerStop') {
        const summary = raw.stopSteer()
        if (summary) publishGimbalNotice('连续转向已停止。')
      }
      render()
    }))
    render()
    return {
      session, stop, voice, gate, setPrivacyPaused,
      manualJoystick(x: number, y: number) {
        if (!active) return false
        if (Math.hypot(x, y) < 0.05) {
          raw.stopSteer()
          return false
        }
        // UI joystick: +x right, +y up; Pocket 3 04/14 wire signs: -yaw right, -pitch up.
        raw.manualSteer(-x, -y)
        return true
      },
      present(update: Partial<Pick<ViewState, 'subtitle' | 'expressionImage' | 'cardImage'>>) {
        if (active) { Object.assign(view, update); render() }
      },
    }
  } catch (error) { await stop(true); throw error }
}
