// Web-standard APIs only. Credentials are resolved at request time, never stored in configuration.
import type { SpeechProvider } from '../speech.js'
import type { CaptionFrames } from '../vision.js'

export interface ProviderTransport {
  resolveCredential(ref: string): HeadersInit | Promise<HeadersInit>
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
}

export interface OpenAICompatibleSpeechConfig {
  baseUrl: string
  credentialRef: string
  sttModel: string
  sttMode?: 'segment' | 'stream'
  ttsModel: string
  voice: string
  /** Rate actually returned by this endpoint for mono PCM S16LE. */
  outputRateHz?: number
}

class ProviderError extends Error {}

function cancelled() {
  return new DOMException('Provider request cancelled.', 'AbortError')
}

function serviceUrl(baseUrl: string): string {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new ProviderError('Invalid provider base URL.') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) throw new ProviderError('Invalid provider base URL.')
  return url.href.replace(/\/+$/, '')
}

function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch { return false }
}

function requestTimeout(transport: ProviderTransport) {
  const ms = transport.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 0x7fffffff || typeof transport.resolveCredential !== 'function')
    throw new ProviderError('Invalid provider transport settings.')
  return ms
}

// Some host credential resolvers and custom fetch streams do not listen for cancellation.
function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled())
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

/** A single deadline covers credential lookup, response headers and body/stream consumption. */
class Request {
  readonly signal: AbortSignal
  private timer: ReturnType<typeof setTimeout>
  private timeout = new AbortController()

  constructor(parent: AbortSignal, ms: number) {
    this.signal = AbortSignal.any([parent, this.timeout.signal])
    this.timer = setTimeout(() => this.timeout.abort(), ms)
  }

  async post(url: string, credentialRef: string, body: FormData | string | ReadableStream<Uint8Array>, transport: ProviderTransport, contentType?:string) {
    if (this.signal.aborted) throw cancelled()
    const auth = credentialRef.trim()
      ? await untilAbort(Promise.resolve(transport.resolveCredential(credentialRef)), this.signal)
      : new Headers()
    if (this.signal.aborted) throw cancelled()
    const headers = new Headers(auth)
    if (contentType) headers.set('Content-Type', contentType)
    else if (typeof body === 'string') headers.set('Content-Type', 'application/json')
    else headers.delete('Content-Type') // fetch adds the multipart boundary.
    const send = transport.fetch ?? globalThis.fetch
    const response = await untilAbort(send(url, { method: 'POST', headers, body, signal: this.signal,
      ...(body instanceof ReadableStream ? {duplex:'half'} : {}),
      redirect: 'error', cache: 'no-store', credentials: 'omit' }), this.signal)
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new ProviderError('Provider HTTP ' + response.status + '.')
    }
    return response
  }

  safeError(error: unknown): Error {
    if (this.signal.aborted) return this.timeout.signal.aborted
      ? new DOMException('Provider request timed out.', 'TimeoutError') : cancelled()
    return error instanceof ProviderError ? error : new ProviderError('Provider request failed.')
  }

  close() { clearTimeout(this.timer) }
}

async function postJsonResponse(url: string, ref: string, body: FormData | string, transport: ProviderTransport,
  signal: AbortSignal, ms: number): Promise<unknown> {
  const request = new Request(signal, ms)
  try {
    const response = await request.post(url, ref, body, transport)
    return await untilAbort(response.json(), request.signal)
  } catch (error) { throw request.safeError(error) }
  finally { request.close() }
}

function waveHeader(bytes: number, rate: number, channels: number) {
  const buffer = new ArrayBuffer(44)
  const view = new DataView(buffer)
  const ascii = (at: number, text: string) => new Uint8Array(buffer).set(new TextEncoder().encode(text), at)
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + bytes, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, bytes, true)
  return buffer
}

// Endpoints opting in must accept chunked multipart WAV and transcription SSE.
function streamingSegment(url: string, config: OpenAICompatibleSpeechConfig, channels: number, rate: number,
    transport: ProviderTransport, parent: AbortSignal, timeout: number) {
  const cancel = new AbortController()
  const request = new Request(AbortSignal.any([parent, cancel.signal]), timeout)
  const boundary = 'openpocket-' + crypto.randomUUID()
  const encode = (s:string) => new TextEncoder().encode(s)
  let sink!: ReadableStreamDefaultController<Uint8Array>
  let complete = false, size = 0
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      sink = c
      for (const [name,value] of [['model',config.sttModel],['stream','true']]) {
        c.enqueue(encode('--'+boundary+'\r\nContent-Disposition: form-data; name="'+name+'"\r\n\r\n'+value+'\r\n'))
      }
      c.enqueue(encode('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n'))
      const header = waveHeader(0,rate,channels)
      const view = new DataView(header)
      view.setUint32(4,0xffffffff,true); view.setUint32(40,0xffffffff,true)
      c.enqueue(new Uint8Array(header))
    },
  }, {highWaterMark:1024*1024,size:chunk=>chunk.length})
  const abortUpload = () => sink.error(cancelled())
  request.signal.addEventListener('abort',abortUpload,{once:true})
  async function transcript() {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response=await request.post(url,config.credentialRef,body,transport,'multipart/form-data; boundary='+boundary)
      if (!response.body || response.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream')
        throw new ProviderError('Expected transcription event stream.')
      reader=response.body.getReader()
      const decode=new TextDecoder()
      let tail='', total=0, fields:string[]=[]
      while (true) {
        const {value,done}=await untilAbort(reader.read(),request.signal)
        if (value) total+=value.length
        if(total>2*1024*1024)throw new ProviderError('Transcription event limit exceeded.')
        tail+=decode.decode(value,{stream:!done})
        let end
        while ((end=tail.indexOf('\n'))>=0) {
          const line=tail.slice(0,end).replace(/\r$/,'');tail=tail.slice(end+1)
          if(line.startsWith('data:'))fields.push(line.slice(5).trimStart())
          if(!line && fields.length) {
            const packet=fields.join('\n');fields=[]
            if (packet==='[DONE]') continue
            const e=JSON.parse(packet)
            if (e.type==='error')throw new ProviderError('Transcription stream failed.')
            if (e.type==='transcript.text.done' && typeof e.text==='string') {
              if(!complete)throw new ProviderError('Transcription finished before the recording ended.')
              return e.text.trim()
            }
          }
        }
        if(done)throw new ProviderError('Missing final transcription event.')
      }
    } catch(err) { sink.error(cancelled()); throw request.safeError(err) }
    finally {
      if(reader) { void reader.cancel().catch(()=>{}); reader.releaseLock() }
      request.signal.removeEventListener('abort',abortUpload)
      request.close()
    }
  }
  const result=transcript()
  void result.catch(()=>{}) // VAD may still be collecting when transport fails.
  return {
    async push(pcm:Uint8Array) {
      if (complete || request.signal.aborted || !pcm.length || pcm.length%(2*channels) ||
          size+pcm.length>24*1024*1024 || (sink.desiredSize ?? 0)<pcm.length) {
        cancel.abort();throw new ProviderError('Invalid or stalled transcription upload.')
      }
      size+=pcm.length;sink.enqueue(pcm.slice())
    },
    async finish() {
      if (complete || !size) { cancel.abort();throw new ProviderError('Empty or closed transcription segment.') }
      complete=true
      if(!request.signal.aborted && sink.desiredSize!==null) {
        sink.enqueue(encode('\r\n--'+boundary+'--\r\n'));sink.close()
      }
      return result
    },
    cancel() { cancel.abort() },
  }
}

export function createOpenAICompatibleSpeech(config: OpenAICompatibleSpeechConfig,
  transport: ProviderTransport): SpeechProvider {
  const base = serviceUrl(config.baseUrl)
  const loopback = isLoopbackUrl(base)
  const ms = requestTimeout(transport)
  const { sttModel, ttsModel, voice, credentialRef, outputRateHz = 24000 } = config
  if (!['stream','segment'].includes(config.sttMode ?? 'segment') ||
      ![sttModel, ttsModel, voice].every(s => typeof s === 'string' && s.trim()) ||
      typeof credentialRef !== 'string' || (!credentialRef.trim() && !loopback) ||
      !Number.isSafeInteger(outputRateHz) || outputRateHz <= 0 || outputRateHz > 192000)
    throw new ProviderError('Invalid speech provider settings.')

  return {
    outputRateHz,
    openSTT(_source, { channels, sampleRateHz }, parent) {
      if (![16000, 48000].includes(sampleRateHz) || ![1, 2].includes(channels))
        throw new ProviderError('Expected mono or stereo 16/48 kHz PCM16.')
      if (parent.aborted) throw cancelled()
      if (config.sttMode === 'stream') return streamingSegment(base + '/audio/transcriptions',config,channels,sampleRateHz,transport,parent,ms)
      const cancel = new AbortController()
      const signal = AbortSignal.any([parent, cancel.signal])
      const parts: ArrayBuffer[] = []
      let size = 0, closed = false
      const discard = () => { parts.length = 0; size = 0; closed = true }
      signal.addEventListener('abort', discard, { once: true })
      const checkOpen = () => {
        if (signal.aborted) throw cancelled()
        if (closed) throw new ProviderError('Transcription segment is closed.')
      }
      return {
        async push(pcm) {
          checkOpen()
          if (!pcm.length || pcm.length % (2 * channels) || size + pcm.length > 24 * 1024 * 1024) {
            cancel.abort()
            throw new ProviderError('Invalid or oversized PCM segment.')
          }
          parts.push(new Uint8Array(pcm).buffer)
          size += pcm.length
        },
        async finish() {
          checkOpen()
          const byteLength = size
          const file = new Blob([waveHeader(size, sampleRateHz, channels), ...parts], { type: 'audio/wav' })
          discard()
          signal.removeEventListener('abort', discard)
          if (!byteLength) throw new ProviderError('Empty transcription segment.')
          const form = new FormData()
          form.set('model', sttModel)
          form.set('file', file, 'speech.wav')
          const data = await postJsonResponse(base + '/audio/transcriptions', credentialRef, form, transport, signal, ms)
          if (!data || typeof data !== 'object' || !('text' in data) || typeof data.text !== 'string')
            throw new ProviderError('Invalid transcription response.')
          return data.text.trim()
        },
        cancel() { cancel.abort() },
      }
    },
    async *tts(text, signal) {
      if (!text.trim()) return
      const request = new Request(signal, ms)
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      const stopReader = () => { void reader?.cancel().catch(() => {}) }
      try {
        const body = JSON.stringify({ model: ttsModel, voice, input: text, response_format: 'pcm' })
        const response = await request.post(base + '/audio/speech', credentialRef, body, transport)
        if (!response.body) throw new ProviderError('Missing PCM response.')
        reader = response.body.getReader()
        const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (contentType && !['audio/pcm', 'audio/x-pcm', 'audio/raw', 'application/octet-stream'].includes(contentType))
          throw new ProviderError('Expected raw PCM audio.')
        request.signal.addEventListener('abort', stopReader, { once: true })
        let pending: number | undefined, emitted = false
        while (true) {
          if (request.signal.aborted) throw cancelled()
          const { value, done } = await untilAbort(reader.read(), request.signal)
          if (request.signal.aborted) throw cancelled()
          if (done) break
          if (!value.length) continue
          let bytes = value
          if (pending !== undefined) {
            bytes = new Uint8Array(value.length + 1)
            bytes[0] = pending
            bytes.set(value, 1)
          }
          const end = bytes.length - bytes.length % 2
          pending = end < bytes.length ? bytes[end] : undefined
          if (end) { emitted = true; yield bytes.subarray(0, end) }
        }
        if (!emitted || pending !== undefined) throw new ProviderError('Incomplete PCM response.')
      } catch (error) { throw request.safeError(error) }
      finally {
        request.close()
        request.signal.removeEventListener('abort', stopReader)
        stopReader()
        reader?.releaseLock()
      }
    },
  }
}

function jpegUrl(bytes: Uint8Array) {
  // Bound each call's argument count. Multiples of three permit concatenating base64 pieces.
  const blockSize = 3 * 4096
  const parts = ['data:image/jpeg;base64,']
  for (let i = 0; i < bytes.length; i += blockSize)
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + blockSize))))
  return parts.join('')
}

export function createOpenAICompatibleCaption(baseUrl: string, transport: ProviderTransport): CaptionFrames {
  const base = serviceUrl(baseUrl)
  const loopback = isLoopbackUrl(base)
  const url = base + '/chat/completions'
  const ms = requestTimeout(transport)
  return async ({ model, credentialRef }, frames, signal) => {
    if (signal.aborted) throw cancelled()
    if (!model?.trim() || (!credentialRef?.trim() && !loopback) || !frames.length || frames.length > 8 ||
        frames.some(f => !f.jpeg.byteLength)) throw new ProviderError('Invalid vision input.')
    const content = [
      { type: 'text', text: '按顺序简要描述这些画面中的可见内容与变化。' },
      ...frames.map(frame => ({ type: 'image_url', image_url: { url: jpegUrl(frame.jpeg) } })),
    ]
    const body = JSON.stringify({ model, messages: [{ role: 'user', content }] })
    const data = await postJsonResponse(url, credentialRef, body, transport, signal, ms) as
      { choices?: { message?: { content?: unknown } }[] } | null
    const caption = data?.choices?.[0]?.message?.content
    if (typeof caption !== 'string' || !caption.trim()) throw new ProviderError('Invalid vision response.')
    return caption.trim()
  }
}
