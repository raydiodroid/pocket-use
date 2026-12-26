import type { HardwareBridge, InputMode, PcmChunk, Source } from './bridge.js'

import { untilAbort } from './transaction.js'

export interface SpeechProvider {
  // Implementations use the host's credential service. No key is part of a device event.
  openSTT(source: Source, format: { sampleRateHz: number; channels: number }, signal: AbortSignal):
    { push(pcm: Uint8Array): Promise<void>; finish(): Promise<string>; cancel(): void }
  tts(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>
  outputRateHz: number
}
export interface SpeechHooks {
  /** Validated camera audio for the workbench, independent of the host's STT source. */
  cameraInput?(chunk: PcmChunk): void
  emit(event: 'input' | 'output', payload: object): void
  caption?(text: string): void
  onActivity?(state: 'idle' | 'listening' | 'thinking' | 'speaking'): void
  // Stream only the visible assistant reply from the current DSH conversation.
  reply(source: Source, transcript: string, signal: AbortSignal): AsyncIterable<string>
}

export function pcmRms(chunk: PcmChunk) {
  if (!chunk.pcm.length || chunk.pcm.byteLength % (2 * chunk.channels)) return 0
  const data = new DataView(chunk.pcm.buffer, chunk.pcm.byteOffset, chunk.pcm.byteLength)
  let sum = 0
  for (let i = 0; i < data.byteLength; i += 2) sum += (data.getInt16(i, true) / 32768) ** 2
  return Math.sqrt(sum / (data.byteLength / 2))
}

function normalized(text: string) { return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') }

export class EchoGuard {
  private tailMs: number
  private playing = new Set<string>()
  private protectedUntil = -Infinity
  private spoken: { text: string; at: number }[] = []
  constructor(measuredDelayMs: number, jitterMs: number) {
    if (![measuredDelayMs, jitterMs].every(v => Number.isFinite(v) && v >= 0))
      throw new Error('A measured audio delay and jitter margin are required.')
    this.tailMs = measuredDelayMs + jitterMs
  }
  audible(id: string, phase: 'start' | 'end', atMs: number, text?: string) {
    if (phase === 'start') this.playing.add(id)
    else { this.playing.delete(id); this.protectedUntil = Math.max(this.protectedUntil, atMs + this.tailMs) }
    if (text) {
      this.spoken.push({ text: normalized(text), at: atMs })
      this.spoken = this.spoken.slice(-16)
    }
  }
  blocks(atMs: number) { return this.playing.size > 0 || atMs <= this.protectedUntil }
  matches(text: string, atMs: number) {
    const value = normalized(text)
    return value.length > 0 && this.spoken.some(s => atMs >= s.at && atMs - s.at <= this.tailMs + 5000 &&
      (value === s.text || (Math.min(value.length, s.text.length) >= 4 &&
        Math.min(value.length, s.text.length) / Math.max(value.length, s.text.length) >= 0.75 &&
        (s.text.includes(value) || value.includes(s.text)))))
  }
}

// Removes fenced code across token boundaries; speaks complete clauses without waiting for the whole turn.
export async function* sentences(tokens: AsyncIterable<string>): AsyncGenerator<string> {
  let inCode = false, ticks = 0, buffer = ''
  for await (const token of tokens) {
    for (const char of token) {
      if (char === '`') {
        if (++ticks === 3) { inCode = !inCode; ticks = 0 }
        continue
      }
      ticks = 0
      if (inCode) continue
      if (!'*_#>|'.includes(char)) buffer += char
      if (/[。！？.!?\n]/u.test(char) || buffer.length >= 240) {
        const part = buffer.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
        buffer = ''
        if (part) yield part
      }
    }
  }
  const rest = buffer.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
  if (rest) yield rest
}

type Segment = { stream: ReturnType<SpeechProvider['openSTT']>; abort: AbortController;
  owner: AbortSignal; started: number; lastVoice: number; rate: number; channels: number }

export class VoicePipeline {
  private lanes = new Map<Source, Segment>()
  private finalizers = new Map<Source, {jobs: Set<Segment>; tail: Promise<void>}>()
  private owners = {camera_mic: new AbortController(), user_mic: new AbortController()}
  private audible = new Map<string, string>()
  private last = new Map<Source, number>()
  private output: Promise<void> = Promise.resolve()
  private generation = 0
  private speakerIds = new Set<string>()
  private playback?: AbortController
  private speaking?: AbortController
  private current?: AbortController
  private utterance = 0
  private text = new Map<string, string>()
  private unsub: () => void
  private active = true
  private privacyPaused = false
  private pending: Promise<void> = Promise.resolve()
  private queuedTurns = 0
  private bridge: HardwareBridge
  private provider: SpeechProvider | undefined
  private hooks: SpeechHooks
  private epoch: string
  private mode: InputMode
  private guard: EchoGuard
  private outputRoute: 'speaker' | 'headphones' = 'speaker'
  get route() { return this.outputRoute }
  set route(value: 'speaker' | 'headphones') { this.setRoute(value, this.bridge.lifecycle.now().atMs) }
  setRoute(value: 'speaker' | 'headphones', atMs: number) {
    if (value === this.outputRoute) return
    this.outputRoute = value
    for (const [id, text] of this.audible) {
      if (value === 'speaker' && !this.speakerIds.has(id)) {
        this.speakerIds.add(id)
        this.guard.audible(id, 'start', atMs, text)
      } else if (value === 'headphones' && this.speakerIds.delete(id)) {
        this.guard.audible(id, 'end', atMs, text)
      }
    }
  }
  muted = false

  constructor(bridge: HardwareBridge, provider: SpeechProvider | undefined, hooks: SpeechHooks,
    mode: InputMode, guard: EchoGuard) {
    this.bridge = bridge; this.provider = provider; this.hooks = hooks
    this.epoch = bridge.lifecycle.now().epoch; this.mode = mode; this.guard = guard
    this.unsub = bridge.audioOut.onPlayback(event => {
      if (event.epoch !== this.epoch) return
      const id = event.utteranceId
      if (event.phase === 'start') {
        const text = this.text.get(id)
        if (!text || this.audible.has(id)) return
        this.audible.set(id, text)
        if (event.route === 'speaker') {
          this.speakerIds.add(id)
          this.guard.audible(id, 'start', event.atMs, text)
        }
      } else {
        if (!this.audible.has(id)) return
        if (this.speakerIds.delete(id)) this.guard.audible(id, 'end', event.atMs, this.audible.get(id))
        this.audible.delete(id)
      }
      this.hooks.emit('output', event)
    })
  }

  setProvider(next: SpeechProvider | undefined) {
    if (this.provider === next) return
    this.interrupt()
    this.revoke('camera_mic')
    this.revoke('user_mic')
    this.provider = next
  }
  setPrivacyPaused(paused: boolean) {
    if (this.privacyPaused === paused) return
    this.privacyPaused = paused
    if (paused) {
      // Invalidate queued turns before aborting STT, including providers already in finish().
      this.interrupt()
      this.revoke('camera_mic')
      this.revoke('user_mic')
    }
  }
  notifyExternalPlayback(playing: boolean, atMs?: number, text?: string) {
    const stamp = atMs ?? this.bridge.lifecycle.now().atMs
    this.guard.audible('external-playback', playing ? 'start' : 'end', stamp, text)
  }

  private reset(source: Source) {
    const old = this.lanes.get(source)
    this.lanes.delete(source)
    if (old) {
      old.abort.abort()
      try { old.stream.cancel() } catch { /* Continue revoking the other source and queued segments. */ }
      if (!this.lanes.size && !this.speaking && !this.current) this.hooks.onActivity?.('idle')
    }
  }
  setInputs(mode: InputMode) {
    this.mode = mode
    for (const src of ['camera_mic', 'user_mic'] as const) {
      if (mode !== 'both' && src !== mode) this.revoke(src)
    }
  }
  private revoke(source: Source) {
    this.owners[source].abort()
    this.owners[source] = new AbortController()
    this.reset(source)
    for (const seg of this.finalizers.get(source)?.jobs ?? []) seg.abort.abort()
  }
  gap(source: Source) { this.reset(source) }
  invalidateInput(source: Source) {
    this.revoke(source)
    this.last.delete(source)
  }

  // One serial producer per source; the two sources are independent.
  async input(chunk: PcmChunk) {
    const { source, received, channels, sampleRateHz } = chunk
    if (!this.active || this.privacyPaused || received.epoch !== this.epoch || !Number.isFinite(received.atMs) ||
      received.atMs <= (this.last.get(source) ?? -Infinity) ||
      ![1, 2].includes(channels)
      || ![16000, 48000].includes(sampleRateHz) || !chunk.pcm.length || chunk.pcm.length % (2 * channels)) return
    this.last.set(source, received.atMs)
    if (source === 'camera_mic') this.hooks.cameraInput?.(chunk)
    if (this.mode !== 'both' && source !== this.mode) return
    const owner = this.owners[source].signal
    this.hooks.emit('input', chunk)
    if (!this.provider || owner.aborted) return
    if ((source === 'camera_mic' || this.route === 'speaker') && this.guard.blocks(received.atMs)) { this.reset(source); return }
    const voiced = pcmRms(chunk) >= 0.018
    let seg = this.lanes.get(source)
    if (seg && (seg.rate !== sampleRateHz || seg.channels !== channels)) { this.reset(source); seg = undefined }
    if (!seg && voiced) {
      if (source === 'user_mic' && this.route === 'headphones' && (this.speaking || this.current)) this.interrupt()
      const abort = new AbortController()
      seg = { abort, owner, started: received.atMs, lastVoice: received.atMs, rate: sampleRateHz, channels,
        stream: this.provider.openSTT(source, { channels, sampleRateHz }, abort.signal) }
      this.lanes.set(source, seg)
      this.hooks.onActivity?.('listening')
    }
    if (!seg) return
    if (voiced) seg.lastVoice = received.atMs
    try {
      await untilAbort(seg.stream.push(chunk.pcm), seg.abort.signal)
      if (this.lanes.get(source) !== seg) return
      if (received.atMs - seg.lastVoice < 450 && received.atMs - seg.started < 15_000) return
      this.lanes.delete(source)
      this.seal(source, seg, received.atMs)
    } catch (error) {
      if (this.lanes.get(source) === seg) { this.reset(source); throw error }
    }
  }

  private seal(source: Source, seg: Segment, atMs: number) {
    const lane = this.finalizers.get(source) ?? {jobs: new Set<Segment>(), tail: Promise.resolve()}
    this.finalizers.set(source, lane)
    if (lane.jobs.size >= 2) {
      seg.abort.abort(); seg.stream.cancel()
      this.hooks.emit('output', {phase: 'transcription-dropped', source})
      return
    }
    lane.jobs.add(seg)
    const mayEcho = source === 'camera_mic' || this.route === 'speaker'
    const signal = AbortSignal.any([seg.abort.signal, seg.owner])
    const generation = this.generation
    lane.tail = lane.tail.then(async () => {
      signal.throwIfAborted()
      const transcript = (await untilAbort(seg.stream.finish(), signal)).trim()
      if (!this.active || signal.aborted || !transcript || generation !== this.generation ||
          (mayEcho && this.guard.matches(transcript, atMs)) || this.queuedTurns >= 4) return
      this.queuedTurns++
      this.pending = this.pending.then(async () => {
        if (!this.active || seg.owner.aborted || generation !== this.generation) return
        const abort = new AbortController()
        this.current = abort
        const turn = AbortSignal.any([abort.signal, seg.owner])
        this.hooks.onActivity?.('thinking')
        try {
          turn.throwIfAborted()
          await this.speak(this.hooks.reply(source, transcript, turn), turn)
        }
        finally {
          if (this.current === abort) this.current = undefined
          if (!this.speaking && !this.lanes.size) this.hooks.onActivity?.('idle')
        }
      }).catch(() => { if (this.active && !seg.owner.aborted) this.hooks.emit('output', {phase:'turn-failed', source}) })
        .finally(() => { this.queuedTurns-- })
    }).catch(() => { if (this.active && !signal.aborted) this.hooks.emit('output', {phase:'transcription-failed', source}) })
      .finally(() => { lane.jobs.delete(seg); seg.stream.cancel() })
  }
  speak(tokens: AsyncIterable<string>, signal: AbortSignal): Promise<void> {
    const generation = this.generation
    const play = this.output.then(async () => {
      if (!this.active || this.privacyPaused || signal.aborted || generation !== this.generation) return
      const controller = new AbortController()
      this.speaking = controller
      this.hooks.onActivity?.('speaking')
      try { await this.playTokens(tokens, AbortSignal.any([signal, controller.signal])) }
      finally {
        if (this.speaking === controller) this.speaking = undefined
        if (!this.current && !this.lanes.size) this.hooks.onActivity?.('idle')
      }
    })
    this.output = play.catch(() => {})
    return play
  }
  private async playTokens(tokens: AsyncIterable<string>, signal: AbortSignal) {
    for await (const text of sentences(tokens)) {
      if (!this.active || signal.aborted) return
      this.hooks.caption?.(text)
      if (this.muted || !this.provider) continue
      const id = this.epoch + '-' + ++this.utterance
      this.text.set(id, text)
      const playback = new AbortController()
      this.playback = playback
      const playSignal = AbortSignal.any([signal, playback.signal])
      const hooks = this.hooks, rate = this.provider.outputRateHz, clock = this.bridge.lifecycle
      const provider = this.provider
      async function* output() {
        for await (const pcm of provider.tts(text, playSignal)) {
          playSignal.throwIfAborted()
          hooks.emit('output', { phase: 'pcm', utteranceId: id, received: clock.now(), sampleRateHz: rate, pcm })
          yield pcm
        }
      }
      try { await this.bridge.audioOut.play(id, output(), rate, playSignal) }
      catch (error) { if (!playback.signal.aborted || signal.aborted) throw error }
      finally { this.playback = undefined; this.text.delete(id) }
    }
  }
  setMuted(on: boolean) {
    this.muted = on
    if (on) {
      this.playback?.abort()
      void this.bridge.audioOut.stop().catch(() => {})
    }
  }
  async drained() {
    await Promise.all([...this.finalizers.values()].map(lane => lane.tail))
    await this.pending
  }
  interrupt() {
    this.generation++
    this.speaking?.abort()
    this.current?.abort()
    void this.bridge.audioOut.stop().catch(() => {})
    this.hooks.onActivity?.('idle')
  }
  stop() {
    this.active = false
    this.interrupt(); this.unsub()
    this.revoke('camera_mic'); this.revoke('user_mic')
  }
}

export interface SpeechConfig {
  provider: string
  credentialRef: string
  sttModel: string
  ttsModel: string
  voice: string
}
// The DSH service binds an authenticated transport for the credential reference;
// the plugin neither retrieves nor serializes the underlying secret.
export function configuredSpeech(config: SpeechConfig,
  providers: ReadonlyMap<string, (settings: Readonly<SpeechConfig>) => SpeechProvider>): SpeechProvider {
  const factory = providers.get(config.provider)
  if (!factory || !config.credentialRef || !config.sttModel || !config.ttsModel || !config.voice)
    throw new Error('Incomplete DSH speech provider configuration.')
  return factory(Object.freeze({ ...config }))
}

export function cordisSpeechHooks(
  context: { emit(event: string, payload: object): unknown },
  reply: SpeechHooks['reply'],
): SpeechHooks {
  return { reply, emit(type, payload) { context.emit('pocket-use/audio-' + type, payload) } }
}
