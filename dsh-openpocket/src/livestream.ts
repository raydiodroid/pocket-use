import type { BleLink, Stamp, Unsubscribe } from './bridge.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import { DumlStream, encodeDuml } from './duml.js'
import type { DumlFrame } from './duml.js'
import { StartupError, recordCoordinate, startupFailure } from './startup-diagnostics.js'
import type { DiagnosticCode, FrameCoordinate } from './startup-diagnostics.js'
import { untilAbort } from './transaction.js'

export interface DeviceConsent { execute: boolean; confirmRisk: boolean }
export type NetworkMode = 'sta' | 'ap'
export type StreamResolution = '480p' | '720p' | '1080p'
export type StreamFps = 25 | 30
export interface StreamConfig {
  receiver: string
  ssid: string
  password: string
  networkMode?: NetworkMode
  resolution: StreamResolution
  bitrateKbps?: number
  fps?: StreamFps
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  requireNewPair?: boolean
}
export type StreamState = 'idle' | 'registering' | 'pairing' | 'entering' | 'joining' | 'configuring' | 'starting' |
  'streaming' | 'stopping' | 'exiting' | 'uncertain'

const text = new TextEncoder()
const b = Uint8Array.of.bind(Uint8Array)
const register = b(65, 80, 80, 0, 0, 0, 0, 0, 2, ...new Uint8Array(8), 2, 8, ...new Uint8Array(11))
// Preserve the original API defaults when a caller omits the target. The
// workbench sends an explicit rate and can recommend a different preset.
const defaultBitrateKbps: Record<StreamResolution, number> = { '480p': 1500, '720p': 2000, '1080p': 4000 }
function targetBitrateKbps(c: StreamConfig): number {
  return c.bitrateKbps === undefined ? defaultBitrateKbps[c.resolution] : c.bitrateKbps
}

export function validBitrateKbps(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 20000
}

function stringField(value: string, limit = 255) {
  if (typeof value !== 'string') throw new Error('Invalid string field')
  const raw = text.encode(value)
  if (raw.length > limit) throw new Error('Invalid string length')
  return b(raw.length, ...raw)
}

export function validateStreamConfig(c: StreamConfig): void {
  const address = typeof c.receiver === 'string' ? c.receiver.split('.') : []
  if (address.length !== 4 || address.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255))
    throw new Error('Expected a private receiver IPv4')
  const [a, n] = address.map(Number)
  if (!(a === 10 || a === 172 && n >= 16 && n <= 31 || a === 192 && n === 168))
    throw new Error('Expected a private receiver IPv4')
  const fps = c.fps ?? 25
  if (!['480p', '720p', '1080p'].includes(c.resolution) || !validBitrateKbps(targetBitrateKbps(c)) ||
      (fps !== 25 && fps !== 30) ||
      (c.bitrateAdaptive !== undefined && typeof c.bitrateAdaptive !== 'boolean') ||
      (c.copy2Sd !== undefined && typeof c.copy2Sd !== 'boolean'))
    throw new Error('Unsupported livestream preset')
  const mode = c.networkMode ?? 'sta'
  if (mode !== 'sta' && mode !== 'ap') throw new Error('Invalid network mode')
  if (mode === 'ap') {
    if (typeof c.ssid !== 'string' || typeof c.password !== 'string' || c.ssid.length > 0 || c.password.length > 0)
      throw new Error('AP mode does not accept Wi-Fi credentials')
    return
  }
  if (typeof c.ssid !== 'string' || !c.ssid.length || text.encode(c.ssid).length > 32 ||
      typeof c.password !== 'string' || text.encode(c.password).length > 255) throw new Error('Invalid Wi-Fi configuration')
}

function rtmpConfig(c: StreamConfig): Uint8Array {
  const url = text.encode('rtmp://' + c.receiver + ':1935/live/pocket')
  // 08/78 carries both the u16le target (bytes 4–5) and adaptive flag (byte 7).
  const rate = targetBitrateKbps(c)
  const resByte = c.resolution === '1080p' ? 0x0a : c.resolution === '720p' ? 0x04 : 0x47
  const fovCopyByte = c.copy2Sd ? 0x03 : 0x02
  const adaptiveByte = c.bitrateAdaptive ? 0x01 : 0x00
  const fpsByte = c.fps === 30 ? 0x03 : 0x02
  return b(0, 11 + url.length, 0, resByte, rate & 255, rate >> 8, fovCopyByte, adaptiveByte, fpsByte, 0, 0, 0,
    url.length, 0, ...url)
}

function packet(receiver: number, seq: number, cmdSet: number, cmdId: number, payload: Uint8Array, flags = 0x40) {
  return encodeDuml({ sender: 2, receiver, seq, flags, cmdSet, cmdId, payload })
}

function matches(frame: DumlFrame, sender: number, cmdSet: number, cmdId: number, seq?: number, reply = true) {
  return frame.version === 1 && frame.sender === sender && frame.receiver === 2 && frame.cmdSet === cmdSet &&
    frame.cmdId === cmdId && (seq === undefined || frame.seq === seq) && Boolean(frame.flags & 0x80) === reply
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await untilAbort(new Promise<void>(resolve => { timer = setTimeout(resolve, ms) }), signal) }
  finally { clearTimeout(timer) }
}

function hexByte(value: number): string { return value.toString(16).padStart(2, '0') }
function hexCmd(set: number, id: number): string { return `${hexByte(set)}/${hexByte(id)}`.toUpperCase() }
function formatCoords(coordinates: readonly FrameCoordinate[]): string {
  return coordinates.map(c => `${hexByte(c.sender)}:${hexByte(c.cmdSet)}/${hexByte(c.cmdId)}:${hexByte(c.flags)}:${c.length}`).join(',')
}
function formatStatusHex(payload: Uint8Array): string {
  if (!payload.length) return 'empty'
  const count = Math.min(payload.length, 2)
  let out = '0x' + hexByte(payload[0])
  if (count === 2) out += ' 0x' + hexByte(payload[1])
  return out
}

/** Each call owns exactly one GATT subscription. No scan, connect or network effects at construction. */
export function createLivestream(link: BleLink, progress?: (state: StreamState) => void,
                                 {pause = delay, alreadyStreaming = false, trace}: {
                                   pause?: typeof delay; alreadyStreaming?: boolean
                                   trace?: (entry: DiagnosticRecord) => void
                                 } = {}) {
  let state: StreamState = alreadyStreaming ? 'streaming' : 'idle'
  // Once a write is dispatched it may have taken effect even if its receipt is lost.
  let needsExit = alreadyStreaming
  let needsStreamStop = alreadyStreaming
  let pairedOnLink = false
  let pairedAt = 0
  let firstOperation = true
  let busy: Promise<void> | undefined
  let controller: AbortController | undefined
  let operation: 'start' | 'stop' | undefined
  let startReceipt: Stamp | undefined
  function run(config: StreamConfig | null, consent: DeviceConsent, parent: AbortSignal): Promise<void> {
    if (consent?.execute !== true || consent.confirmRisk !== true) return Promise.reject(new Error('Device confirmation required'))
    if (parent.aborted) return Promise.reject(new Error('Device operation cancelled'))
    if (busy) {
      if (!config && operation === 'stop') return busy
      if (!config) { controller?.abort(); return busy.catch(() => {}).then(() => run(null, consent, parent)) }
      return Promise.reject(new Error('Device transaction in progress'))
    }
    if (config && state !== 'idle') return Promise.reject(new Error('Stop the previous stream before startup'))
    if (config) validateStreamConfig(config)
    // A standalone stop may be taking over a stream started by another controller.
    if (!config && firstOperation) { needsStreamStop = true; needsExit = true }
    firstOperation = false
    if (!config && !needsExit && !needsStreamStop) { state = 'idle'; return Promise.resolve() }
    controller = new AbortController()
    const signal = AbortSignal.any([parent, controller.signal])
    operation = config ? 'start' : 'stop'
    busy = transact(config, signal).finally(() => { busy = undefined; operation = undefined; controller = undefined })
    return busy
  }
  async function transact(config: StreamConfig | null, signal: AbortSignal) {
    let live = true
    let phase: DiagnosticCode = 'BLE_NOTIFY_FAILED'
    let unsubscribe: Unsubscribe | undefined
    const frames: DumlFrame[] = []
    let coordinates: FrameCoordinate[] = []
    let firstJoinDeadline: number | undefined
    let firstJoinWasFast = false
    const receivedAt = new WeakMap<DumlFrame, Stamp>()
    const channels = { FFF4: new DumlStream(), FFF5: new DumlStream() }
    let accept: (frame: DumlFrame) => boolean = () => false
    let wake: (() => void) | undefined
    const next = async (match: (f: DumlFrame) => boolean, wait: AbortSignal) => {
      try {
        for (;;) {
          wait.throwIfAborted()
          const i = frames.findIndex(match)
          if (i >= 0) return frames.splice(i, 1)[0]
          await untilAbort(new Promise<void>(resolve => { wake = resolve }), wait)
        }
      } catch (error) {
        if (signal.aborted) throw new StartupError('START_CANCELLED')
        if (wait.aborted) throw new StartupError(phase, {reason:'timeout', coordinates})
        throw error
      }
    }
    const send = async (raw: Uint8Array, s: AbortSignal) => {
      s.throwIfAborted()
      const deadline = AbortSignal.any([s, AbortSignal.timeout(8000)])
      try { await untilAbort(link.writeFFF5(raw, deadline), deadline) }
      catch (error) {
        if (signal.aborted) throw new StartupError('START_CANCELLED')
        const command=[raw[9],raw[10]].map(x=>x.toString(16).padStart(2,'0')).join('/').toUpperCase()
        const failure=startupFailure(error,phase)
        throw new StartupError(failure.code,{...failure.detail,command,reason:'write'})
      }
    }
    async function step(label: StreamState, code: DiagnosticCode, addr: number, seq: number, set: number, id: number,
                        payload: Uint8Array, wifi = false, meta?: Record<string, string | number | boolean>,
                        timeoutMs = wifi ? 45000 : 20000) {
      state = label
      phase = code
      progress?.(label)
      frames.length = 0
      coordinates = []
      accept = f => matches(f, addr, set, id, seq)
      const wait = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      wait.throwIfAborted()
      if (label === 'entering') needsExit = true
      if (label === 'starting') needsStreamStop = true
      const raw = packet(addr, seq, set, id, payload)
      const cmd = hexCmd(set, id)
      const seqHex = '0x' + seq.toString(16).padStart(4, '0')
      const started = performance.now()
      if (wifi && seq === 0x8c01) firstJoinDeadline = started + 5000
      trace?.({level:'info', category:wifi ? 'wifi' : 'duml', event:'duml.tx',
        fields:{step:label, cmd, receiver:'0x'+hexByte(addr), seq:seqHex, frameBytes:raw.length, payloadBytes:payload.length, ...meta}})
      let frame: DumlFrame
      try {
        await send(raw, wait)
        frame = await next(accept, wait)
      } catch (error) {
        const rttMs = Math.round(performance.now() - started)
        const failure = error instanceof StartupError ? error : startupFailure(error, code)
        trace?.({level:'error', category:wifi ? 'wifi' : 'duml', event:'duml.fail',
          fields:{step:label, cmd, seq:seqHex, code:failure.code, reason:failure.detail.reason ?? 'unknown', rttMs,
            seenCoords:coordinates.length ? formatCoords(coordinates) : 'none', ...meta}})
        throw error
      }
      const rttMs = Math.round(performance.now() - started)
      const got = frame.payload
      const statusHex = formatStatusHex(got)
      // A SET echo must contain the exact operation, count, parameter ID, length and requested value.
      const setEcho = set === 2 && id === 0x8e && got.length === 1+payload.length &&
        payload.every((byte,i)=>got[i+1]===byte)
      if (got[0] === 0 && (wifi ? got.length===2 && got[1]===0 : got.length===1 || setEcho)) {
        trace?.({level:'info', category:wifi ? 'wifi' : 'duml', event:'duml.rx',
          fields:{step:label, cmd, sender:'0x'+hexByte(frame.sender), seq:seqHex, len:got.length, statusHex, rttMs, ok:true, ...meta}})
        if(label==='starting') startReceipt=receivedAt.get(frame)
        return
      }
      const hasStatus = !wifi || got.length === 2
      const statusFailure = hasStatus && (got[0] > 0 || wifi && got[1] > 0)
      trace?.({level:'warn', category:wifi ? 'wifi' : 'duml', event:'duml.rx',
        fields:{step:label, cmd, sender:'0x'+hexByte(frame.sender), seq:seqHex, len:got.length, statusHex, rttMs, ok:false,
          reason:statusFailure ? 'status' : 'shape', seenCoords:coordinates.length ? formatCoords(coordinates) : 'none', ...meta}})
      throw new StartupError(code, {reason:statusFailure ? 'status' : 'shape', length:got.length,
        status:hasStatus ? got[0] : undefined, substatus:got.length === 2 ? got[1] : undefined})
    }
    async function pair(registerPauseMs = 200) {
      progress?.('registering')
      phase='PAIR_WAKE'
      trace?.({level:'info', category:'duml', event:'duml.tx', fields:{step:'registering', cmd:'00/2B', receiver:'0xf0', seq:'0x802b'}})
      await send(packet(0xf0, 0x802b, 0, 0x2b, b(4, 0)), signal)
      await pause(200, signal)
      phase='PAIR_REGISTER'
      trace?.({level:'info', category:'duml', event:'duml.tx', fields:{step:'registering', cmd:'00/81', receiver:'0x48', seq:'0x8081'}})
      await send(packet(0x48, 0x8081, 0, 0x81, register), signal)
      await pause(registerPauseMs, signal)
      const approval = (f: DumlFrame) => matches(f, 7, 7, 0x46, undefined, false)
      const result = (f: DumlFrame) => matches(f, 7, 7, 0x45, 0x8092)
      accept = f => approval(f) || result(f)
      coordinates = []
      phase='PAIR_RESULT'
      const pairStart = performance.now()
      trace?.({level:'info', category:'duml', event:'duml.tx', fields:{step:'pairing', cmd:'07/45', receiver:'0x07', seq:'0x8092'}})
      await send(packet(7, 0x8092, 7, 0x45, b(...stringField('dsh-openpocket'), ...stringField('osmo'))), signal)
      const resp = (await next(result, AbortSignal.any([signal, AbortSignal.timeout(15000)]))).payload
      trace?.({level:'info', category:'duml', event:'duml.rx',
        fields:{step:'pairing', cmd:'07/45', len:resp.length, statusHex:formatStatusHex(resp), rttMs:Math.round(performance.now()-pairStart)}})
      if (resp.length !== 2 || resp[0] !== 0 || ![1, 2].includes(resp[1])) throw new StartupError('PAIR_RESULT',
        {reason:resp.length === 2 ? 'status' : 'shape', length:resp.length, status:resp[0], substatus:resp.length === 2 ? resp[1] : undefined})
      if (resp[1] === 2) {
        phase='PAIR_APPROVAL'
        coordinates = []
        progress?.('pairing')
        const approveStart = performance.now()
        const f = await next(approval, AbortSignal.any([signal, AbortSignal.timeout(25000)]))
        trace?.({level:'info', category:'duml', event:'duml.rx',
          fields:{step:'approval', cmd:'07/46', seq:'0x'+f.seq.toString(16).padStart(4,'0'), len:f.payload.length,
            statusHex:formatStatusHex(f.payload), rttMs:Math.round(performance.now()-approveStart)}})
        if (f.payload.length !== 1 || f.payload[0] !== 1 ||
            frames.some(extra => approval(extra) && (extra.seq !== f.seq || extra.payload.length !== 1 || extra.payload[0] !== 1)))
          throw new StartupError('PAIR_APPROVAL',{reason:f.payload.length===1?'status':'shape',length:f.payload.length,status:f.payload[0]})
        await send(packet(7, f.seq, 7, 0x46, b(0), 0xc0), signal)
      } else if (config?.requireNewPair || frames.some(approval)) throw new StartupError(config?.requireNewPair?'PAIR_REQUIRED':'PAIR_RESULT')
      pairedOnLink = true
      pairedAt = performance.now()
    }
    try {
      state = 'pairing'
      const setup = AbortSignal.any([signal, AbortSignal.timeout(10000)])
      setup.throwIfAborted()
      startReceipt=undefined
      const sub = link.subscribeNotifications((channel, bytes, stamp) => {
        if (!live) return
        for (const f of channels[channel].push(bytes)) {
          recordCoordinate(coordinates, {sender:f.sender, cmdSet:f.cmdSet, cmdId:f.cmdId, flags:f.flags, length:f.payload.length})
          if (accept(f) && frames.length < 16) {
            if (firstJoinDeadline !== undefined) {
              firstJoinWasFast = performance.now() <= firstJoinDeadline
              firstJoinDeadline = undefined
            }
            if(stamp && Number.isFinite(stamp.atMs)) receivedAt.set(f,stamp)
            frames.push(f); wake?.(); wake = undefined
          }
        }
      }).then(off => { if (live) unsubscribe = off; else off() })
      await untilAbort(sub, setup)
      setup.throwIfAborted()
      phase='BLE_ARM_FAILED'
      await untilAbort(link.armNotifications(setup), setup)
      // Pocket 3 routes logical host 0x02 across BLE or Wi-Fi STA. Once STA UDP:9004 opens
      // (invalidatePairing) or the BLE pairing ages out (>60 s), BLE silently ignores 02/8E
      // until 00/2B + 00/81 + 07/45 re-claims BLE (~485 ms). Skip re-pair only when BLE
      // pairing is still fresh and uninvalidated.
      const pairingFresh = pairedOnLink && performance.now() - pairedAt < 60_000
      if (!config) {
        trace?.({level:'info', category:'duml', event:'stream.stop',
          fields:{needsStreamStop, needsExit, pairedOnLink, pairingFresh}})
      }
      if (config || ((needsStreamStop || needsExit) && !pairingFresh)) await pair(config ? 200 : 400)
      if (config) {
        await step('entering', 'STREAM_ENTER', 8, 0x8c00, 2, 0xe1, b(0x1a))
        await pause(300, signal)
        if ((config.networkMode ?? 'sta') === 'ap') {
          trace?.({level:'info', category:'wifi', event:'wifi.skip_ap', fields:{networkMode:'ap'}})
        } else {
          const ssidField = stringField(config.ssid, 32)
          const pwdField = stringField(config.password)
          const ssidBytes = ssidField[0]
          const pwdBytes = pwdField[0]
          const credentials = b(...ssidField, ...pwdField)
          ssidField.fill(0); pwdField.fill(0)
          const join = (seq: number, attempt: number) => step('joining', 'WIFI_JOIN', 7, seq, 7, 0x47, credentials, true,
            {attempt, ssidBytes, pwdBytes})
          try { await join(0x8c01, 1) }
          catch (error) {
            signal.throwIfAborted()
            const willRetry = error instanceof StartupError && error.code === 'WIFI_JOIN' &&
              error.detail.reason === 'status' && error.detail.status === 1 && firstJoinWasFast
            trace?.({level:willRetry ? 'warn' : 'error', category:'wifi', event:'wifi.retry',
              fields:{willRetry, fastWindow:firstJoinWasFast, ssidBytes, pwdBytes,
                code:error instanceof StartupError ? error.code : 'UNKNOWN',
                reason:error instanceof StartupError ? error.detail.reason ?? 'unknown' : 'unknown',
                status:error instanceof StartupError && error.detail.status !== undefined ? '0x'+hexByte(error.detail.status) : 'n/a',
                substatus:error instanceof StartupError && error.detail.substatus !== undefined ? '0x'+hexByte(error.detail.substatus) : 'n/a'}})
            if (!willRetry) throw error
            await pause(1500, signal)
            await join(0x8c04, 2)
          } finally { credentials.fill(0) }
        }
        await step('configuring', 'RTMP_CONFIG', 8, 0x8c02, 8, 0x78, rtmpConfig(config))
        await step('starting', 'STREAM_START', 8, 0x8c03, 2, 0x8e, b(1, 1, 0x1a, 0, 1, 1))
        state = 'streaming'
      } else {
        let stopFailure: unknown
        async function stopStreamWithRetry(timeouts: readonly number[]) {
          let lastError: unknown
          for (let i = 0; i < timeouts.length; i++) {
            try {
              await step('stopping', 'STREAM_STOP', 8, 0x8c00, 2, 0x8e, b(1, 1, 0x1a, 0, 1, 0), false,
                i > 0 ? { attempt: i + 1 } : undefined, timeouts[i])
              return
            } catch (error) {
              lastError = error
              const isTimeout = error instanceof StartupError && error.detail.reason === 'timeout'
              if (!isTimeout || signal.aborted || i === timeouts.length - 1) throw error
            }
          }
          throw lastError
        }
        if (needsStreamStop) {
          try {
            // When skipping re-pair on a fresh BLE link, bound the direct 02/8E probe to 2 s
            // (normal RTT is ~100 ms) so a stale BLE control session falls back immediately.
            // After re-pair, retry on short timeouts (1.8 s -> 3 s -> 8 s) because DM368
            // may still be migrating host 0x02 back from Wi-Fi STA to BLE.
            if (pairingFresh) {
              await step('stopping', 'STREAM_STOP', 8, 0x8c00, 2, 0x8e, b(1, 1, 0x1a, 0, 1, 0), false, undefined, 2000)
            } else {
              await stopStreamWithRetry([1800, 3000, 8000])
            }
            needsStreamStop = false
          } catch (error) {
            if (pairingFresh && !signal.aborted) {
              // If the camera dropped its BLE pairing session during the stream, re-pair once and retry stop.
              pairedOnLink = false
              pairedAt = 0
              try {
                await pair(400)
                await stopStreamWithRetry([1800, 3000, 8000])
                needsStreamStop = false
              } catch (retryError) { stopFailure = retryError }
            } else {
              stopFailure = error
            }
          }
        }
        if (needsExit) {
          try {
            await step('exiting', 'STREAM_EXIT', 8, 0x8c01, 2, 0xe1, b(1))
            needsExit = false
          } catch (error) { throw stopFailure ?? error }
        }
        if (stopFailure) throw stopFailure
        state = 'idle'
      }
    } catch (error) {
      state = 'uncertain'
      if (error instanceof StartupError) throw error
      if (signal.aborted) throw new StartupError('START_CANCELLED')
      throw startupFailure(error,phase)
    } finally {
      if (config) { config.ssid = ''; config.password = '' }
      live = false
      frames.length = 0
      try { unsubscribe?.() } catch { /* local callbacks are already invalidated */ }
    }
  }
  return {
    get startReceipt() { return startReceipt },
    get needsStop() { return needsExit || needsStreamStop },
    get state() { return state },
    start: (config: StreamConfig, consent: DeviceConsent, signal: AbortSignal) => run({...config}, consent, signal),
    stop: (consent: DeviceConsent, signal: AbortSignal) => run(null, consent, signal),
    invalidatePairing() { pairedOnLink = false; pairedAt = 0 },
  }
}

/** Read Pocket 3's own AP SSID and password over BLE (07/45 pair -> 07/48 AP -> 07/07 & 07/0E). */
export async function readCameraApCredentials(
  link: BleLink,
  signal: AbortSignal,
  { pause = delay, progress, trace }: {
    pause?: typeof delay
    progress?: (state: 'registering' | 'pairing') => void
    trace?: (entry: DiagnosticRecord) => void
  } = {},
): Promise<{ ssid: string; password: string }> {
  let live = true
  let unsubscribe: Unsubscribe | undefined
  const frames: DumlFrame[] = []
  const channels = { FFF4: new DumlStream(), FFF5: new DumlStream() }
  let accept: (frame: DumlFrame) => boolean = () => false
  let wake: (() => void) | undefined
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const next = async (match: (f: DumlFrame) => boolean, wait: AbortSignal, code: DiagnosticCode) => {
    try {
      for (;;) {
        wait.throwIfAborted()
        const i = frames.findIndex(match)
        if (i >= 0) return frames.splice(i, 1)[0]
        await untilAbort(new Promise<void>(resolve => { wake = resolve }), wait)
      }
    } catch (error) {
      if (signal.aborted) throw new StartupError('START_CANCELLED')
      if (wait.aborted) throw new StartupError(code, { reason: 'timeout' })
      throw error
    }
  }
  const send = async (raw: Uint8Array, s: AbortSignal, code: DiagnosticCode) => {
    s.throwIfAborted()
    const deadline = AbortSignal.any([s, AbortSignal.timeout(8000)])
    try { await untilAbort(link.writeFFF5(raw, deadline), deadline) }
    catch (error) {
      if (signal.aborted) throw new StartupError('START_CANCELLED')
      throw startupFailure(error, code)
    }
  }
  const readStringField = async (cmdId: number, seqBase: number, label: string): Promise<string> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const seq = seqBase + attempt * 2
      frames.length = 0
      accept = f => matches(f, 7, 7, cmdId, seq) || matches(f, 7, 7, cmdId)
      const started = performance.now()
      trace?.({ level: 'info', category: 'duml', event: 'duml.tx', fields: { step: label, cmd: hexCmd(7, cmdId), seq: '0x' + seq.toString(16).padStart(4, '0'), attempt: attempt + 1 } })
      await send(packet(7, seq, 7, cmdId, new Uint8Array(0)), signal, 'AP_CREDS_FAILED')
      try {
        const reply = await next(accept, AbortSignal.any([signal, AbortSignal.timeout(6000)]), 'AP_CREDS_FAILED')
        const p = reply.payload
        const rttMs = Math.round(performance.now() - started)
        if (p.length >= 2 && p[0] === 0 && p.length >= 2 + p[1]) {
          const textValue = decoder.decode(p.subarray(2, 2 + p[1]))
          trace?.({ level: 'info', category: 'duml', event: 'duml.rx', fields: { step: label, cmd: hexCmd(7, cmdId), ok: true, valueBytes: p[1], rttMs } })
          return textValue
        }
        trace?.({ level: 'warn', category: 'duml', event: 'duml.rx', fields: { step: label, cmd: hexCmd(7, cmdId), ok: false, len: p.length, statusHex: formatStatusHex(p), rttMs } })
      } catch (error) {
        if (signal.aborted || attempt === 1) throw error
      }
      await pause(800, signal)
    }
    throw new StartupError('AP_CREDS_FAILED')
  }
  try {
    const setup = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    setup.throwIfAborted()
    const sub = link.subscribeNotifications((channel, bytes) => {
      if (!live) return
      for (const f of channels[channel].push(bytes)) {
        if (accept(f) && frames.length < 16) {
          frames.push(f); wake?.(); wake = undefined
        }
      }
    }).then(off => { if (live) unsubscribe = off; else off() })
    await untilAbort(sub, setup)
    await untilAbort(link.armNotifications(setup), setup)

    progress?.('registering')
    await send(packet(0xf0, 0x802b, 0, 0x2b, b(4, 0)), signal, 'PAIR_WAKE')
    await pause(200, signal)
    await send(packet(0x48, 0x8081, 0, 0x81, register), signal, 'PAIR_REGISTER')
    await pause(200, signal)
    const approval = (f: DumlFrame) => matches(f, 7, 7, 0x46, undefined, false)
    const result = (f: DumlFrame) => matches(f, 7, 7, 0x45, 0x8092)
    accept = f => approval(f) || result(f)
    await send(packet(7, 0x8092, 7, 0x45, b(...stringField('dsh-openpocket'), ...stringField('osmo'))), signal, 'PAIR_RESULT')
    const resp = (await next(result, AbortSignal.any([signal, AbortSignal.timeout(15000)]), 'PAIR_RESULT')).payload
    if (resp.length !== 2 || resp[0] !== 0 || ![1, 2].includes(resp[1])) {
      throw new StartupError('PAIR_RESULT', { reason: resp.length === 2 ? 'status' : 'shape', length: resp.length, status: resp[0], substatus: resp.length === 2 ? resp[1] : undefined })
    }
    if (resp[1] === 2) {
      progress?.('pairing')
      const f = await next(approval, AbortSignal.any([signal, AbortSignal.timeout(25000)]), 'PAIR_APPROVAL')
      if (f.payload.length !== 1 || f.payload[0] !== 1) throw new StartupError('PAIR_APPROVAL', { reason: 'status', length: f.payload.length, status: f.payload[0] })
      await send(packet(7, f.seq, 7, 0x46, b(0), 0xc0), signal, 'PAIR_APPROVAL')
      await pause(400, signal)
    }

    // Best-effort switch camera to AP mode (07/48 payload=00) before reading AP SSID/password.
    frames.length = 0
    accept = f => matches(f, 7, 7, 0x48, 0x8500)
    trace?.({ level: 'info', category: 'wifi', event: 'duml.tx', fields: { step: 'ap-mode', cmd: '07/48', seq: '0x8500' } })
    try {
      await send(packet(7, 0x8500, 7, 0x48, b(0)), signal, 'AP_CREDS_FAILED')
      const apReply = await next(accept, AbortSignal.any([signal, AbortSignal.timeout(4000)]), 'AP_CREDS_FAILED')
      trace?.({ level: 'info', category: 'wifi', event: 'duml.rx', fields: { step: 'ap-mode', cmd: '07/48', statusHex: formatStatusHex(apReply.payload) } })
    } catch {
      signal.throwIfAborted()
      trace?.({ level: 'warn', category: 'wifi', event: 'ap.mode_switch_unconfirmed' })
    }
    await pause(500, signal)

    const ssid = await readStringField(0x07, 0x8501, 'ap-ssid')
    const password = await readStringField(0x0e, 0x8502, 'ap-password')
    if (!ssid || text.encode(ssid).length > 32) throw new StartupError('AP_CREDS_FAILED')
    return { ssid, password }
  } catch (error) {
    if (error instanceof StartupError) throw error
    if (signal.aborted) throw new StartupError('START_CANCELLED')
    throw startupFailure(error, 'AP_CREDS_FAILED')
  } finally {
    live = false
    frames.length = 0
    try { unsubscribe?.() } catch {}
  }
}
