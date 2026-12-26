import type { StaLink, Stamp } from './bridge.js'
import type { DiagnosticRecord } from './diagnostic-log.js'
import { buildCommand, readQueryReply } from './commands.js'
import { DumlStream, decodeDuml, encodeDuml } from './duml.js'
import { untilAbort } from './transaction.js'
import type { DeviceConsent } from './livestream.js'
import { StartupError } from './startup-diagnostics.js'

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)
const hex8 = (n: number) => '0x' + (n & 0xff).toString(16).padStart(2, '0')
const hex16 = (n: number) => '0x' + (n & 0xffff).toString(16).padStart(4, '0')
const hexCmd = (cmdSet: number, cmdId: number) =>
  (cmdSet & 0xff).toString(16).padStart(2, '0').toUpperCase() + '/' +
  (cmdId & 0xff).toString(16).padStart(2, '0').toUpperCase()
const hexBytes = (bytes: Uint8Array, limit = 4) => {
  const parts: string[] = []
  for (let i = 0; i < Math.min(limit, bytes.length); i++) parts.push(hex8(bytes[i]))
  return parts.join(' ')
}

function envelope(kind: number, session: number, seq: number, body: Uint8Array) {
  const size = 8 + body.length
  if (size > 0x3fff || ![session, seq].every(n => Number.isInteger(n) && n >= 0 && n <= 65535))
    throw new Error('Invalid Datalink header')
  const data = new Uint8Array(size), header = view(data)
  header.setUint16(0, size | 0x8000, true)
  header.setUint16(2, session, true)
  header.setUint16(4, seq, true)
  data[6] = kind
  for (let i = 0; i < 7; i++) data[7] ^= data[i]
  data.set(body, 8)
  return data
}

export function handshakePacket(session: number) {
  // HG212 default client token 8, three 11-byte window descriptors and link tail.
  const payload = Uint8Array.of(8, 0, 100, 0, 100, 0, 192, 5, 20, 0, 0, 100, 0,
    0, 1, 144, 1, 192, 5, 20, 0, 0, 100, 0, 20, 0, 100, 0, 192, 5, 20, 0, 0, 100, 0, 1, 1, 4, 1, 2)
  return envelope(0, session, 0, payload)
}

export function ackPacket(session: number, rx2: number, rx3: number, peer: number, lastTx: number) {
  const data = new Uint8Array(26), header = view(data)
  for (const [offset, value] of [[0,rx2],[2,rx2],[8,rx3],[10,rx3],[16,peer],[18,lastTx]])
    header.setUint16(offset, value, true)
  return envelope(4, session, 0, data)
}

export function commandPacket(session: number, seq: number, peerAck: number, counter: number, frame: Uint8Array) {
  const body = new Uint8Array(12 + frame.length), routing = view(body)
  routing.setUint16(0, peerAck, true)
  routing.setUint16(2, seq, true)
  body[8] = counter
  body[9] = 1
  body.set(frame, 12)
  return envelope(5, session, seq, body)
}

/** 00/88 app-presence payload ("APP" record); also the only 00/88 payload the edge policy admits. */
export const appPresencePayload = Uint8Array.of(0x17, 0x00, 0x46, 0x23, 0x7c, 0x41, 0x50, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02)

/** 02->28 00/88 App presence frame that triggers Pocket 3 30 fps H.264 UDP:9004 liveview. */
export function appPresenceFrame(seq: number) {
  return encodeDuml({
    sender: 2, receiver: 0x28, seq: seq & 0xffff, flags: 0x40, cmdSet: 0x00, cmdId: 0x88,
    payload: appPresencePayload,
  })
}

/** Re-send the app-presence frame every `intervalMs` (next sequence each time) while `keep()` holds.
 *  Write failures are ignored; the caller decides when the link is lost. Returns the stop function. */
export function repeatAppPresence(firstSeq: number, keep: () => boolean,
                                  write: (frame: Uint8Array, seq: number) => Promise<void>, intervalMs = 1500): () => void {
  let seq = firstSeq
  const timer = setInterval(() => {
    if (!keep()) return
    seq = (seq + 1) & 0xffff
    void write(appPresenceFrame(seq), seq).catch(() => {})
  }, intervalMs)
  return () => clearInterval(timer)
}

/** 02->48 00/81 (flags=0xC0) APP_IDENTITY_RECORD reply to Pocket 3's 1 Hz UDP:9004 identity poll. */
export const appIdentityReplyPayload = Uint8Array.of(
  0x00, 0x41, 0x50, 0x50, ...new Uint8Array(37), 0x02, ...new Uint8Array(8), 0x02, 0x08, ...new Uint8Array(10),
)

export function appIdentityReplyFrame(seq: number) {
  return encodeDuml({
    sender: 2, receiver: 0x48, seq: seq & 0xffff, flags: 0xc0, cmdSet: 0x00, cmdId: 0x81,
    payload: appIdentityReplyPayload,
  })
}

export function parseDatagram(data: Uint8Array) {
  if (data.length < 8) return null
  const header = view(data), size = header.getUint16(0, true)
  if (size >>> 14 !== 2 || (size & 0x3fff) !== data.length || data.subarray(0, 8).reduce((a, b) => a ^ b) !== 0)
    return null
  const kind = data[6], baseKind = kind & 0x7f, session = header.getUint16(2, true), seq = header.getUint16(4, true)
  let content = data.subarray(8), peer: number | undefined, peerHead: number | undefined, nakBits: number | undefined
  if (baseKind === 1 || baseKind === 4) {
    if (data.length < 34) return null
    const bits = header.getUint16(28, true), offset = 32 + Math.ceil(bits / 4)
    if (bits > 20 || offset + 2 > data.length || header.getUint16(offset, true) + offset + 2 !== data.length) return null
    peer = header.getUint16(24, true)
    peerHead = header.getUint16(26, true)
    nakBits = bits
    content = data.subarray(offset + 2)
  } else if (baseKind !== 0) {
    if (data.length < 20) return null
    content = data.subarray(20)
  }
  return { kind, baseKind, seq, session, peer, peerHead, nakBits, content }
}

interface PendingTx {
  raw: Uint8Array
  owner: AbortSignal
  detach?: () => void
  sentAt: number
  retries: number
  cmdSet?: number
  cmdId?: number
  dSeq?: number
  rcv?: number
}

/** The socket must be scoped by the bridge to this publisher's address and UDP 9004.
 * The adapter becomes available only after the directed model query succeeds. */
export async function openDatalink(socket: StaLink, consent: DeviceConsent, parent: AbortSignal,
  receive: (frame: Uint8Array, received?: Stamp) => void, lost: () => void,
  trace?: (entry: DiagnosticRecord) => void) {
  if (consent?.execute !== true || consent.confirmRisk !== true) throw new Error('STA control requires confirmation')
  const random = crypto.getRandomValues(new Uint16Array(2))
  let id = random[0] || 1, identitySeq = random[1]
  let rx2 = 8, rx3 = 8, peer = 8, lastTx = 8, counter = 0, nextAckMs = -Infinity
  let hasRx2 = false, hasRx3 = false
  let stage: 'handshake' | 'identity' | 'ready' | 'closed' = 'handshake'
  let startupCode: 'STA_HANDSHAKE'|'STA_IDENTITY' = 'STA_HANDSHAKE'
  const lifetime = new AbortController(), signal = AbortSignal.any([parent, lifetime.signal])
  let resolve!: () => void, reject!: (e: Error) => void
  const ready = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
  // Wake errors may arrive synchronously from in-memory or co-located bridges.
  void ready.catch(() => {})
  let off: (() => void) | undefined
  let closing: Promise<void> | undefined
  let keepalive: ReturnType<typeof setInterval> | undefined
  let retryHandshake: ReturnType<typeof setInterval> | undefined
  let resyncTimer: ReturnType<typeof setTimeout> | undefined
  let resyncing: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } | undefined
  let lastPeerProgressMs = performance.now()
  let lastResyncAt = -Infinity
  let onReceive = receive
  const unacked = new Map<number, PendingTx>()
  function retire(seq: number) {
    unacked.get(seq)?.detach?.()
    unacked.delete(seq)
  }
  function retireAll() {
    for (const seq of unacked.keys()) retire(seq)
  }
  let lastLoggedPeer = -1, lastLoggedNak = -1, lastPeerLogMs = -Infinity, peerLogCount = 0
  let rxReplyLogCount = 0, txErrLogCount = 0, identityReplyCount = 0, lastIdentityPollSeq = -1
  let identityInFlight = false
  let ackSendFailures = 0
  const close = () => {
    if (!closing) {
      stage = 'closed'; lifetime.abort(); clearInterval(keepalive); clearInterval(retryHandshake); clearTimeout(resyncTimer)
      resyncing?.reject(new Error('STA link closed')); resyncing = undefined
      retireAll()
      off?.(); parent.removeEventListener('abort', fail)
      closing = Promise.resolve().then(() => socket.close())
    }
    return closing
  }
  function fail() {
    const wasReady = stage === 'ready' || !!resyncing
    reject(new Error('STA identity or transport unavailable'))
    resyncing?.reject(new Error('STA identity or transport unavailable'))
    resyncing = undefined
    void close().catch(() => {})
    if (wasReady) lost()
  }
  let txChain: Promise<void> = Promise.resolve()
  // A co-located peer can acknowledge DUML before socket.send has resolved.
  let inflight: { cmdSet: number; cmdId: number; seq: number; receiver: number; acknowledged: boolean } | undefined
  function isPermanentSendError(error: unknown) {
    if (!(error instanceof Error)) return false
    const code = (error as { code?: unknown }).code
    return code === 'NATIVE_REJECTED' ||
      error.message.includes('NATIVE_REJECTED') ||
      error.message.includes('outside the native bridge scope')
  }
  function recordTxError(error: unknown, cmd?: string, udpSeq?: number) {
    if (signal.aborted || txErrLogCount >= 20) return
    txErrLogCount++
    trace?.({
      level: 'warn', category: 'sta', event: 'sta.tx_err',
      fields: {
        ...(cmd ? { cmd } : {}),
        ...(udpSeq !== undefined ? { udpSeq: hex16(udpSeq) } : {}),
        peer: hex16(peer), lastTx: hex16(lastTx),
        reason: error instanceof Error ? error.message.slice(0, 80) : 'send_failed',
      },
    })
  }
  async function send(data: Uint8Array, s = signal) {
    s.throwIfAborted()
    const bounded = AbortSignal.any([s, signal, AbortSignal.timeout(3000)])
    try { await untilAbort(socket.send(data, bounded), bounded) }
    catch (error) {
      // untilAbort uses a generic error. Preserve the cancellation or timeout here,
      // since it determines whether this UDP slot remains safe to reuse.
      bounded.throwIfAborted()
      throw error
    }
  }
  function sendKeepaliveAck() {
    if (signal.aborted || stage === 'closed') return
    void send(ackPacket(id, rx2, rx3, peer, lastTx)).then(() => {
      ackSendFailures = 0
    }, error => {
      if (signal.aborted || stage === 'closed') return
      ackSendFailures++
      recordTxError(error, 'ack')
      if (isPermanentSendError(error) || ackSendFailures >= 5) fail()
    })
  }
  function preparePacket(frame: Uint8Array) {
    const seq = (lastTx + 8) & 65535
    const c = (counter + 1) & 255
    // SW_Pro_Gnd pktType=5 routing[0..1] carries the uplink stream's peerAck cursor (peer),
    // never the camera's downlink pktType=3 cursor (rx3). Passing rx3 caused Pocket 3 to drop
    // every command whenever unsolicited pktType=3 traffic advanced rx3 >= seq.
    return { seq, counter: c, raw: commandPacket(id, seq, peer, c, frame) }
  }
  function sendCommand(frame: Uint8Array, s = signal, recordTx = true): Promise<void> {
    const txSessionId = id
    const run = async () => {
      if (signal.aborted || txSessionId !== id || (stage !== 'ready' && stage !== 'identity')) {
        throw new Error('Verified STA session unavailable')
      }
      s.throwIfAborted()
      let meta: { cmdSet: number; cmdId: number; seq: number; receiver: number; flags: number } | undefined
      try { meta = decodeDuml(frame) } catch { /* opaque frame */ }
      const built = preparePacket(frame)
      if (recordTx) {
        trace?.({
          level: 'info', category: 'sta', event: 'sta.tx',
          fields: {
            udpSeq: hex16(built.seq), peer: hex16(peer), rx3: hex16(rx3), counter: built.counter, retries: 0,
            ...(meta ? { cmd: hexCmd(meta.cmdSet, meta.cmdId), dSeq: hex16(meta.seq), rcv: hex8(meta.receiver) } : {}),
          },
        })
      }
      inflight = meta ? { ...meta, acknowledged: false } : undefined
      let acknowledged = false
      let sendFailure: { reason: unknown } | undefined
      try {
        await send(built.raw, s)
      } catch (error) {
        // A local rejection consumes no slot. On cancellation or transport timeout,
        // delivery is uncertain. An ACK can even precede a failed IPC completion.
        recordTxError(error, meta ? hexCmd(meta.cmdSet, meta.cmdId) : undefined, built.seq)
        const timedOut = error instanceof Error && error.name === 'TimeoutError'
        const delivered = inflight?.acknowledged || ((peer - built.seq) & 65535) < 32768
        if (s === signal || signal.aborted || txSessionId !== id || (!s.aborted && !timedOut && !delivered)) throw error
        sendFailure = { reason: error }
      } finally {
        acknowledged = inflight?.acknowledged === true
        inflight = undefined
      }
      // Closing the session aborts its lifetime signal, including while send() is pending.
      if (id !== txSessionId || signal.aborted) return
      lastTx = built.seq
      counter = built.counter
      const alreadyAcked = ((peer - built.seq) & 65535) < 32768
      if (peer === lastTx) lastPeerProgressMs = performance.now()
      if (alreadyAcked || acknowledged) {
        if (sendFailure) throw sendFailure.reason
        return s.throwIfAborted()
      }
      if (unacked.size >= 16) {
        // Never evict the head-of-window entry blocking Pocket 3's in-order receive window.
        // Drop redundant periodic 00/81 identity replies first; otherwise keep head intact.
        let evicted = false
        for (const [seqKey, entry] of unacked) {
          if (entry.cmdSet === 0 && entry.cmdId === 0x81) {
            retire(seqKey); evicted = true; break
          }
        }
        if (!evicted) {
          const keys = [...unacked.keys()]
          if (keys.length > 1) retire(keys[keys.length - 1])
        }
      }
      if (unacked.size === 0) lastPeerProgressMs = performance.now()
      const entry: PendingTx = {
        raw: built.raw, owner: s, sentAt: performance.now(), retries: 0,
        cmdSet: meta?.cmdSet, cmdId: meta?.cmdId, dSeq: meta?.seq, rcv: meta?.receiver,
      }
      unacked.set(built.seq, entry)
      if (s === signal) return
      // The camera expects consecutive UDP slots. Never retry a cancelled command, and
      // never skip its slot either. A read-only version query can fill a missing slot
      // without moving the gimbal or applying a stale camera setting.
      const cancel = () => {
        if (signal.aborted || id !== txSessionId || unacked.get(built.seq) !== entry) return
        const seq = meta?.seq ?? built.seq
        const query = buildCommand({ kind: 'readCameraVersion' }, seq)
        const raw = commandPacket(id, built.seq, peer, built.counter, query)
        unacked.set(built.seq, { raw, owner: signal, sentAt: performance.now(), retries: 0,
          cmdSet: 0, cmdId: 1, dSeq: seq, rcv: 1 })
        void send(raw).catch(error => recordTxError(error, '00/01', built.seq))
      }
      if (s.aborted || sendFailure) {
        cancel()
        throw sendFailure?.reason ?? s.reason
      }
      entry.detach = () => s.removeEventListener('abort', cancel)
      s.addEventListener('abort', cancel, { once: true })
    }
    const next = txChain.then(run, run)
    txChain = next.then(() => {}, () => {})
    return next
  }
  function retransmitPending(urgent: boolean) {
    if ((stage !== 'ready' && stage !== 'identity') || signal.aborted || !unacked.size) return
    const now = performance.now()
    for (const [udpSeq, entry] of unacked) {
      // Never retire an in-order UDP slot before the 3 s resync threshold, which would leave a sequence gap.
      if (entry.retries >= 24) { retire(udpSeq); continue }
      const minAge = entry.retries < 3 ? (urgent ? 60 : 180) : entry.retries < 6 ? 150 : 300
      if (now - entry.sentAt < minAge) continue
      entry.retries++
      entry.sentAt = now
      trace?.({
        level: 'info', category: 'sta', event: 'sta.tx',
        fields: {
          udpSeq: hex16(udpSeq), peer: hex16(peer), rx3: hex16(rx3), retries: entry.retries, urgent,
          ...(entry.cmdSet !== undefined && entry.cmdId !== undefined ? { cmd: hexCmd(entry.cmdSet, entry.cmdId) } : {}),
          ...(entry.dSeq !== undefined ? { dSeq: hex16(entry.dSeq) } : {}),
          ...(entry.rcv !== undefined ? { rcv: hex8(entry.rcv) } : {}),
        },
      })
      const cmdLabel = entry.cmdSet !== undefined && entry.cmdId !== undefined ? hexCmd(entry.cmdSet, entry.cmdId) : undefined
      void send(entry.raw, entry.owner).catch(error => {
        if (unacked.get(udpSeq) !== entry || entry.owner.aborted) return
        if (isPermanentSendError(error)) retire(udpSeq)
        recordTxError(error, cmdLabel, udpSeq)
      })
    }
  }
  function startResync() {
    if (stage !== 'ready' || resyncing || signal.aborted) return
    const now = performance.now()
    if (now - lastResyncAt < 4000) return
    lastResyncAt = now
    const lagSlots = (((lastTx - peer) & 65535) >>> 3)
    trace?.({
      level: 'warn', category: 'sta', event: 'sta.resync',
      fields: { oldId: hex16(id), peer: hex16(peer), lastTx: hex16(lastTx), lagSlots, pending: unacked.size },
    })
    let res!: () => void, rej!: (e: Error) => void
    const promise = new Promise<void>((ok, err) => { res = ok; rej = err })
    void promise.catch(() => {})
    resyncing = { promise, resolve: res, reject: rej }
    const fresh = crypto.getRandomValues(new Uint16Array(2))
    let nextId = fresh[0] || 1
    if (nextId === id) nextId = ((nextId + 1) & 0xffff) || 1
    id = nextId
    identitySeq = fresh[1]
    rx2 = 8; rx3 = 8; peer = 8; lastTx = 8; counter = 0
    hasRx2 = false; hasRx3 = false; nextAckMs = -Infinity
    lastIdentityPollSeq = -1; lastLoggedPeer = -1; lastLoggedNak = -1
    retireAll()
    stage = 'handshake'
    clearInterval(retryHandshake)
    clearTimeout(resyncTimer)
    void send(handshakePacket(id)).catch(fail)
    retryHandshake = setInterval(() => {
      if (stage === 'handshake' && !signal.aborted) void send(handshakePacket(id)).catch(fail)
    }, 400)
    resyncTimer = setTimeout(() => {
      if (resyncing && stage !== 'ready' && !signal.aborted) fail()
    }, 4000)
  }
  function ensureKeepalive() {
    if (keepalive) return
    keepalive = setInterval(() => {
      if (signal.aborted) return
      if (stage === 'identity') { retransmitPending(false); return }
      if (stage === 'ready') {
        const nowTick = performance.now()
        const lag = (lastTx - peer) & 65535
        if (lag > 0 && lag < 32768 && nowTick - lastPeerProgressMs >= 3000) {
          startResync()
          return
        }
        retransmitPending(false)
        if (nowTick >= nextAckMs) {
          nextAckMs = nowTick + 80
          sendKeepaliveAck()
        }
      }
    }, 100)
  }
  function incoming(data: Uint8Array, received?: Stamp) {
    const d = parseDatagram(data)
    if (!d || d.session !== id || signal.aborted) return
    ackSendFailures = 0
    if (d.baseKind === 0) {
      if (stage !== 'handshake' || d.seq !== 0) return
      if (d.content.length !== 1 || d.content[0] !== 1) { fail(); return }
      clearInterval(retryHandshake); retryHandshake = undefined
      stage = 'identity'
      startupCode = 'STA_IDENTITY'
      ensureKeepalive()
      void sendCommand(buildCommand({ kind: 'readCameraVersion' }, identitySeq), signal, false).catch(fail)
      return
    }
    if (stage === 'handshake' || stage === 'closed') return
    let rx3Advanced = false
    if (d.baseKind === 1 && d.peer !== undefined) {
      const prevPeer = peer
      const peerAdvance = (d.peer - peer) & 65535
      if (peerAdvance > 0 && peerAdvance < 32768) {
        peer = d.peer
        lastPeerProgressMs = performance.now()
      } else if (d.peer === lastTx && peer === lastTx) {
        lastPeerProgressMs = performance.now()
      }
      for (const udpSeq of [...unacked.keys()]) {
        if (((peer - udpSeq) & 65535) < 32768) retire(udpSeq)
      }
      if (peer === lastTx && prevPeer !== peer) lastPeerProgressMs = performance.now()
      const nak = d.nakBits ?? 0
      const nowLog = performance.now()
      const shouldLogPeer = stage === 'ready' && peerLogCount < 30 && (
        (peerLogCount === 0 && peer !== lastLoggedPeer) ||
        (nak > 0 && (nak !== lastLoggedNak || peer !== lastLoggedPeer || nowLog - lastPeerLogMs >= 1000))
      )
      if (shouldLogPeer) {
        lastLoggedPeer = peer
        lastLoggedNak = nak
        lastPeerLogMs = nowLog
        peerLogCount++
        trace?.({
          level: nak > 0 ? 'warn' : 'info', category: 'sta', event: 'sta.peer',
          fields: {
            peer: hex16(peer), head: hex16(d.peerHead ?? peer), nakBits: nak,
            rx3: hex16(rx3), lastTx: hex16(lastTx), pending: unacked.size,
          },
        })
      }
      if (nak > 0 && unacked.size > 0) retransmitPending(true)
    }
    if (d.baseKind === 2 && (!hasRx2 || ((d.seq - rx2) & 65535) < 32768)) { rx2 = d.seq; hasRx2 = true }
    if (d.baseKind === 3 && (!hasRx3 || ((d.seq - rx3) & 65535) < 32768)) { rx3 = d.seq; hasRx3 = true; rx3Advanced = true }
    if ([1, 3, 5].includes(d.baseKind)) {
      // Each UDP delivery is independent. A discarded fragment cannot be joined to a later datagram.
      for (const f of new DumlStream().push(d.content)) {
        if (f.version === 1 && f.receiver === 2 && (f.flags & 0x80) !== 0) {
          if (inflight?.receiver === f.sender && inflight.cmdSet === f.cmdSet &&
              inflight.cmdId === f.cmdId && inflight.seq === f.seq) inflight.acknowledged = true
          for (const [udpSeq, entry] of unacked) {
            if (entry.rcv === f.sender && entry.cmdSet === f.cmdSet && entry.cmdId === f.cmdId && entry.dSeq === f.seq) retire(udpSeq)
          }
        }
        if (stage === 'identity' && f.version === 1 && f.sender === 1 && f.receiver === 2 && f.cmdSet === 0 &&
            f.cmdId === 1 && f.seq === identitySeq && (f.flags & 0x80)) {
          const parsed = readQueryReply('readCameraVersion', identitySeq, f)
          if (parsed?.kind !== 'version' || parsed.model !== 'PP-101') { fail(); return }
          stage = 'ready'
          lastPeerProgressMs = performance.now()
          clearTimeout(resyncTimer); resyncTimer = undefined
          const finishedResync = resyncing
          resyncing = undefined
          trace?.({
            level: 'info', category: 'sta', event: finishedResync ? 'sta.resync_ok' : 'sta.link_up',
            fields: { id: hex16(id), peer: hex16(peer), rx3: hex16(rx3), lastTx: hex16(lastTx), pending: unacked.size },
          })
          ensureKeepalive()
          finishedResync?.resolve()
          resolve()
        } else if (stage === 'ready') {
          if (f.version === 1 && f.sender === 0x48 && f.receiver === 2 && f.cmdSet === 0 && f.cmdId === 0x81 &&
              (f.flags & 0xc0) === 0x40) {
            if (f.seq !== lastIdentityPollSeq) {
              lastIdentityPollSeq = f.seq
              const rawLag = (lastTx - peer) & 65535
              const lag = rawLag < 32768 ? rawLag : 0
              let hasPendingIdentity = identityInFlight
              if (!hasPendingIdentity) {
                for (const entry of unacked.values()) {
                  if (entry.cmdSet === 0 && entry.cmdId === 0x81) {
                    hasPendingIdentity = true
                    break
                  }
                }
              }
              // Keep at most one 00/81 identity reply in flight and skip while uplink lag exceeds 2 slots (16)
              // so transient Wi-Fi jitter cannot pile up redundant reliable slots and trigger a resync storm.
              if (!hasPendingIdentity && lag <= 16) {
                identityInFlight = true
                identityReplyCount++
                if (identityReplyCount === 1 || identityReplyCount % 10 === 0) {
                  trace?.({
                    level: 'info', category: 'sta', event: 'sta.id_reply',
                    fields: { seq: hex16(f.seq), count: identityReplyCount },
                  })
                }
                void sendCommand(appIdentityReplyFrame(f.seq), signal, false).catch(() => {}).finally(() => {
                  identityInFlight = false
                })
              }
            }
          } else if ((f.flags & 0x80) !== 0 && !(f.cmdSet === 0xee && f.cmdId === 0x03) && rxReplyLogCount < 40) {
            rxReplyLogCount++
            trace?.({
              level: 'info', category: 'sta', event: 'sta.rx_reply',
              fields: {
                kind: d.kind, sender: hex8(f.sender), cmd: hexCmd(f.cmdSet, f.cmdId),
                seq: hex16(f.seq), flags: hex8(f.flags), len: f.payload.length,
                ...(f.payload.length ? { statusHex: hexBytes(f.payload, 4) } : {}),
              },
            })
          }
          onReceive(encodeDuml(f), received)
        }
      }
    }
    const now = performance.now()
    if ((now >= nextAckMs || (rx3Advanced && now >= nextAckMs - 60)) && !signal.aborted) {
      nextAckMs = now + 80
      sendKeepaliveAck()
    }
  }
  try {
    parent.throwIfAborted()
    parent.addEventListener('abort', fail, { once: true })
    off = socket.onDatagram(incoming)
    await send(handshakePacket(id))
    retryHandshake = setInterval(() => {
      if (stage === 'handshake' && !signal.aborted) void send(handshakePacket(id)).catch(fail)
    }, 400)
    await untilAbort(ready, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
    return {
      close,
      setReceiver(fn: (frame: Uint8Array, received?: Stamp) => void) { onReceive = fn },
      async write(frame: Uint8Array, s: AbortSignal) {
        s.throwIfAborted()
        if (signal.aborted) throw new Error('Verified STA session unavailable')
        if (resyncing) {
          await untilAbort(resyncing.promise, AbortSignal.any([s, signal, AbortSignal.timeout(2500)]))
        }
        s.throwIfAborted()
        if (stage !== 'ready' || signal.aborted) throw new Error('Verified STA session unavailable')
        await sendCommand(frame, s, true)
      },
    }
  } catch {
    await close().catch(() => {})
    throw new StartupError(parent.aborted ? 'START_CANCELLED' : startupCode)
  }
}
