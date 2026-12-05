import assert from 'node:assert/strict'
import test from 'node:test'
import { createOpenAICompatibleCaption, createOpenAICompatibleSpeech } from '../lib/providers/openai-compat.js'
import { prepareVisionInput } from '../lib/vision.js'

const baseUrl = 'https://fixture.invalid/api/v1/'
const settings = { baseUrl, sttModel: 'speech-in', ttsModel: 'speech-out', voice: 'test-voice', credentialRef: 'test-ref' }
const vision = { model: 'test-vl', credentialRef: 'vision-ref' }
const signal = () => new AbortController().signal
const headers = () => ({ authorization: 'Bearer synthetic-for-test' })

test('STT snapshots interleaved PCM and posts a correct mono/stereo WAV with a fresh credential per segment', async () => {
  let calls = 0, credentials = 0
  const rates = [16000, 48000]
  const backend = createOpenAICompatibleSpeech(settings, {
    resolveCredential(ref) {
      assert.equal(ref, settings.credentialRef)
      return { Authorization: 'Bearer fixture-' + ++credentials, 'Content-Type': 'application/json' }
    },
    async fetch(url, init) {
      const channels = ++calls
      assert.equal(url, 'https://fixture.invalid/api/v1/audio/transcriptions')
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers.get('Authorization'), 'Bearer fixture-' + calls)
      assert.equal(init.headers.has('Content-Type'), false)
      const req = new Request(url, init)
      assert.match(req.headers.get('Content-Type'), /^multipart\/form-data; boundary=/)
      const form = await req.formData()
      assert.equal(form.get('model'), 'speech-in')
      const file = form.get('file')
      assert.equal(file.type, 'audio/wav')
      const bytes = new Uint8Array(await file.arrayBuffer()), view = new DataView(bytes.buffer)
      const ascii = (start, end) => new TextDecoder().decode(bytes.subarray(start, end))
      assert.equal(ascii(0, 4), 'RIFF')
      assert.equal(view.getUint32(4, true), bytes.length - 8)
      assert.equal(ascii(8, 16), 'WAVEfmt ')
      assert.equal(view.getUint32(16, true), 16)
      assert.equal(view.getUint16(20, true), 1)
      assert.equal(view.getUint16(22, true), channels)
      assert.equal(view.getUint32(24, true), rates[calls - 1])
      assert.equal(view.getUint32(28, true), rates[calls - 1] * channels * 2)
      assert.equal(view.getUint16(32, true), channels * 2)
      assert.equal(view.getUint16(34, true), 16)
      assert.equal(ascii(36, 40), 'data')
      assert.equal(view.getUint32(40, true), 8)
      assert.deepEqual([...bytes.subarray(44)], [0, 255, 2, 3, 4, 5, 6, 7])
      return Response.json({ text: '  现场短句  ' })
    },
  })
  assert.equal(credentials, 0)
  for (const [i, rate] of rates.entries()) {
    const segment = backend.openSTT(i === 0 ? 'user_mic' : 'camera_mic', { sampleRateHz: rate, channels: i + 1 }, signal())
    const backing = Uint8Array.of(99, 0, 255, 2, 3, 98)
    await segment.push(backing.subarray(1, 5))
    backing.fill(0)
    await segment.push(Uint8Array.of(4, 5, 6, 7))
    assert.equal(credentials, i)
    assert.equal(await segment.finish(), '现场短句')
    await assert.rejects(segment.finish(), /closed/)
  }
  assert.equal(credentials, 2)
})

test('cancelled STT and broken PCM inputs never reach the provider', async () => {
  const backend = createOpenAICompatibleSpeech(settings, { resolveCredential: assert.fail, fetch: assert.fail })
  const format = { sampleRateHz: 16000, channels: 1 }
  assert.throws(() => backend.openSTT('user_mic', { ...format, sampleRateHz: 44100 }, signal()), /PCM/)
  let segment = backend.openSTT('user_mic', format, signal())
  await assert.rejects(segment.finish(), /Empty/)
  segment = backend.openSTT('camera_mic', format, signal())
  await assert.rejects(segment.push(Uint8Array.of(8)), /PCM/)
  segment = backend.openSTT('camera_mic', format, signal())
  await segment.push(Uint8Array.of(8, 4))
  segment.cancel()
  await assert.rejects(segment.finish(), { name: 'AbortError' })
})

test('TTS yields complete PCM16 samples before EOF and cancels a stalled read immediately', async () => {
  let source, cancelled = 0, requestSignal
  const ctrl = new AbortController()
  const backend = createOpenAICompatibleSpeech(settings, {
    resolveCredential: headers,
    async fetch(url, init) {
      assert.equal(url, 'https://fixture.invalid/api/v1/audio/speech')
      assert.deepEqual(JSON.parse(init.body), { model: 'speech-out', voice: 'test-voice', input: '你好', response_format: 'pcm' })
      requestSignal = init.signal
      const body = new ReadableStream({
        start(controller) { source = controller; controller.enqueue(Uint8Array.of(1, 2, 3)) },
        cancel() { cancelled++ },
      })
      return new Response(body, { headers: { 'content-type': 'audio/pcm' } })
    },
  })
  assert.equal(backend.outputRateHz, 24000)
  const stream = backend.tts('你好', ctrl.signal)[Symbol.asyncIterator]()
  assert.deepEqual([...(await stream.next()).value], [1, 2])
  source.enqueue(Uint8Array.of(4, 5, 6))
  assert.deepEqual([...(await stream.next()).value], [3, 4, 5, 6])
  const waiting = stream.next()
  ctrl.abort(Error('synthetic sensitive cancellation reason'))
  await assert.rejects(waiting, { name: 'AbortError', message: 'Provider request cancelled.' })
  assert.equal(requestSignal.aborted, true)
  assert.equal(cancelled, 1)
})

test('TTS rejects an odd final PCM byte and frees the body when the caller stops between chunks', async () => {
  let cancelled = 0
  const backend = createOpenAICompatibleSpeech(settings, { resolveCredential: headers,
    async fetch() {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Uint8Array.of(9, 10)) },
        cancel() { cancelled++ },
      }))
    },
  })
  for await (const chunk of backend.tts('a', signal())) { assert.equal(chunk.length, 2); break }
  assert.equal(cancelled, 1)
  const odd = createOpenAICompatibleSpeech(settings, { resolveCredential: headers,
    async fetch() { return new Response(Uint8Array.of(1)) } })
  await assert.rejects(odd.tts('a', signal())[Symbol.asyncIterator]().next(), /Incomplete PCM/)
})

test('VL uses chat completions and the VL credential only for a text-only main model', async () => {
  const frames = [Uint8Array.from({ length: 20000 }, (_, i) => i % 253), Uint8Array.of(255,216,255,217)].map(jpeg => ({ jpeg }))
  let calls = 0
  const caption = createOpenAICompatibleCaption(baseUrl, {
    resolveCredential(ref) { assert.equal(ref, vision.credentialRef); calls++; return headers() },
    async fetch(url, init) {
      assert.equal(url, 'https://fixture.invalid/api/v1/chat/completions')
      const { model, messages } = JSON.parse(init.body)
      assert.equal(model, vision.model)
      assert.equal(messages[0].role, 'user')
      assert.equal(messages[0].content[0].type, 'text')
      for (const [i, block] of messages[0].content.slice(1).entries())
        assert.deepEqual(block, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + Buffer.from(frames[i].jpeg).toString('base64') } })
      return Response.json({ choices: [{ message: { content: '两帧均有蓝杯。' } }] })
    },
  })
  assert.equal((await prepareVisionInput(frames, true, vision, caption, signal())).kind, 'image')
  assert.equal(calls, 0)
  assert.deepEqual(await prepareVisionInput(frames, false, vision, caption, signal()), { kind: 'vl-fallback', text: '两帧均有蓝杯。' })
  assert.equal(calls, 1)
})

test('HTTP errors, rejected credential lookups and invalid endpoint URLs never echo secrets', async () => {
  const privateText = 'synthetic-private-text'
  for (const [transport, expected] of [
    [{ resolveCredential: headers, async fetch() { return new Response(privateText, { status: 429, statusText: privateText }) } }, 'Provider HTTP 429.'],
    [{ resolveCredential() { throw Error(privateText) }, fetch: assert.fail }, 'Provider request failed.'],
    [{ resolveCredential: headers, async fetch() { throw Error(privateText) } }, 'Provider request failed.'],
    [{ resolveCredential: headers, async fetch() { return new Response(privateText, { headers: { 'content-type': 'application/json' } }) } }, 'Expected raw PCM audio.'],
  ]) {
    const backend = createOpenAICompatibleSpeech(settings, transport)
    await assert.rejects(backend.tts(privateText, signal())[Symbol.asyncIterator]().next(), { message: expected })
  }
  assert.throws(() => createOpenAICompatibleCaption('https://user:' + privateText + '@fixture.invalid/', { resolveCredential: headers }),
    { message: 'Invalid provider base URL.' })
})

test('deadlines cover credential resolution, ignored fetch signals and stalled stream bodies', async () => {
  const hang = () => new Promise(() => {})
  let bodyCancelled = false
  for (const [resolveCredential, fetch] of [
    [hang, assert.fail], [headers, hang], [headers, async () => new Response(new ReadableStream({ cancel() { bodyCancelled = true } }))],
  ]) {
    const backend = createOpenAICompatibleSpeech(settings, { resolveCredential, fetch, timeoutMs: 25 })
    await assert.rejects(backend.tts('t', signal())[Symbol.asyncIterator]().next(), { name: 'TimeoutError' })
  }
  assert.equal(bodyCancelled, true)
})

test('stream mode uploads PCM before VAD closes and accepts only an explicit final SSE transcript', async()=>{
  let early
  const first=new Promise(ok=>{early=ok})
  const backend=createOpenAICompatibleSpeech({...settings,sttMode:'stream'},{
    resolveCredential:headers, async fetch(url,init) {
      const reader=init.body.getReader(), chunks=[]
      while(true){
        const {value,done}=await reader.read()
        if(done)break
        chunks.push(Buffer.from(value))
        if (value.length===4 && value[0]===77)early()
      }
      const req=new Request(url,{...init,body:Buffer.concat(chunks)})
      const form=await req.formData()
      assert.equal(form.get('stream'),'true')
      const wav=Buffer.from(await form.get('file').arrayBuffer())
      assert.equal(wav.readUInt32LE(40),0xffffffff)
      assert.deepEqual([...wav.subarray(44)],[77,0,66,0])
      return new Response(new ReadableStream({start(c){
        const bytes=Buffer.from('data: {"type":"transcript.text.delta","delta":"草"}\r\n\r\ndata: {"type":"transcript.text.done","text":"完成"}\r\n\r\n')
        for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close()
      }}),{headers:{'content-type':'text/event-stream'}})
    }})
  const segment=backend.openSTT('camera_mic',{channels:1,sampleRateHz:48000},signal())
  await segment.push(Uint8Array.of(77,0,66,0))
  await first
  assert.equal(await segment.finish(),'完成')
})
