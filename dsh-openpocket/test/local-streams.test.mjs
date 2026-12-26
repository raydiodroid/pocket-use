import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { createLocalAvBridge, streamingWaveHeader, validLoopbackPort } from '../native/local-streams.mjs'
import { apply, createPocketHost, createPocketPanel, mockBridge } from '../lib/index.js'
import { createPocketConsole } from '../lib/console.js'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { loopbackHandler } from '../web/loopback.mjs'

function memoryServerFactory() {
  const servers = []
  function factory(handler) {
    const srv = new EventEmitter()
    let boundPort = 0
    let listening = false
    let boundHost = null
    srv.listen = opts => {
      boundHost = opts.host
      boundPort = opts.port === 0 ? 14500 + servers.length : opts.port
      listening = true
      queueMicrotask(() => srv.emit('listening'))
    }
    srv.address = () => ({ address: boundHost, port: boundPort })
    srv.close = cb => { listening = false; srv.closed = true; cb?.() }
    srv.closeAllConnections = () => {}
    srv.dispatch = ({ path, method = 'GET', host = `127.0.0.1:${boundPort}`, headers = {} }) => {
      if (!listening) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
      const req = new EventEmitter()
      Object.assign(req, { url: path, method, headers: { host, ...headers } })
      const res = new EventEmitter()
      const chunks = []
      let ended = false, destroyed = false
      Object.assign(res, {
        statusCode: 0,
        headers: {},
        headersSent: false,
        writableEnded: false,
        writableNeedDrain: false,
        destroyed: false,
        writeHead(status, hdrs = {}) {
          this.statusCode = status
          this.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]))
          this.headersSent = true
        },
        flushHeaders() {},
        write(chunk) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          chunks.push(buf)
          this.emit('chunk', buf)
          return true
        },
        end(chunk) {
          if (chunk) this.write(chunk)
          if (!ended) { ended = true; this.writableEnded = true; this.emit('end'); this.emit('close') }
        },
        destroy() {
          if (!destroyed) { destroyed = true; this.destroyed = true; this.emit('close') }
        },
        body() { return Buffer.concat(chunks) },
      })
      handler(req, res)
      return { req, res }
    }
    srv.isListening = () => listening
    srv.boundHost = () => boundHost
    servers.push(srv)
    return srv
  }
  return { factory, current: () => servers.at(-1), servers }
}

async function until(check, limit = 500) {
  for (let i = 0; i < limit; i++) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 10))
  }
  assert.fail('Timed out waiting for condition')
}

test('streamingWaveHeader builds valid 44-byte RIFF/WAVE PCM header and port validator enforces bounds', () => {
  const hdr = streamingWaveHeader(48000, 1)
  assert.equal(hdr.byteLength, 44)
  assert.equal(hdr.toString('ascii', 0, 4), 'RIFF')
  assert.equal(hdr.toString('ascii', 8, 16), 'WAVEfmt ')
  assert.equal(hdr.readUInt16LE(20), 1) // PCM
  assert.equal(hdr.readUInt16LE(22), 1) // mono
  assert.equal(hdr.readUInt32LE(24), 48000)
  assert.equal(hdr.readUInt32LE(28), 96000)
  assert.equal(hdr.readUInt16LE(34), 16)
  assert.equal(hdr.toString('ascii', 36, 40), 'data')

  assert.equal(validLoopbackPort(14444), true)
  assert.equal(validLoopbackPort(0), true)
  assert.equal(validLoopbackPort(80), false)
  assert.equal(validLoopbackPort(70000), false)
  assert.equal(validLoopbackPort(14444.5), false)
})

test('real Node http server binds strictly 127.0.0.1 and closes cleanly on disable/stopStream', async t => {
  const av = createLocalAvBridge({ defaultPort: 0 })
  t.after(() => av.stopStream())
  assert.equal(av.status().enabled, false)
  await assert.rejects(() => av.enable(80), /1024–65535/)
  const started = await av.enable(0)
  assert.equal(started.enabled, true)
  assert.ok(started.port >= 1024 && started.port <= 65535)
  assert.equal(started.mjpegUrl, `http://127.0.0.1:${started.port}/video/mjpeg`)
  await av.stopStream()
  assert.equal(av.status().enabled, false)
  assert.equal(av.status().mjpegUrl, null)
})

test('local 127.0.0.1 AV bridge enforces Host/Origin/GET guards, streams MJPEG + snapshot + WAV/PCM, and disconnects on stopStream', async t => {
  const mem = memoryServerFactory()
  const changes = []
  const av = createLocalAvBridge({ defaultPort: 14444, onChange: s => changes.push(s), serverFactory: mem.factory })
  t.after(() => av.stopStream())

  assert.equal(av.status().enabled, false)
  assert.equal(av.status().mjpegUrl, null)

  const started = await av.enable(14444)
  const srv = mem.current()
  assert.equal(srv.boundHost(), '127.0.0.1')
  assert.equal(started.enabled, true)
  assert.equal(started.port, 14444)
  assert.equal(started.mjpegUrl, 'http://127.0.0.1:14444/video/mjpeg')
  assert.equal(started.snapshotUrl, 'http://127.0.0.1:14444/snapshot.jpg')
  assert.equal(started.wavUrl, 'http://127.0.0.1:14444/audio/wav')
  assert.equal(started.pcmUrl, 'http://127.0.0.1:14444/audio/pcm')

  // Security guards: non-loopback Host, cross-origin Origin, non-GET, unknown path
  assert.equal(srv.dispatch({ path: '/health', host: 'evil.example:14444' }).res.statusCode, 404)
  assert.equal(srv.dispatch({ path: '/health', headers: { origin: 'https://evil.example' } }).res.statusCode, 403)
  assert.equal(srv.dispatch({ path: '/video/mjpeg', headers: { 'sec-fetch-site': 'cross-site' } }).res.statusCode, 403)
  assert.equal(srv.dispatch({ path: '/audio/wav', headers: { origin: 'http://localhost:14444' } }).res.statusCode, 403)
  assert.equal(srv.dispatch({ path: '/health', method: 'POST' }).res.statusCode, 405)
  assert.equal(srv.dispatch({ path: '/missing' }).res.statusCode, 404)

  // Health & empty snapshot
  const health = srv.dispatch({ path: '/health' }).res
  assert.equal(health.statusCode, 200)
  assert.equal(JSON.parse(health.body().toString()).ok, true)
  assert.equal(srv.dispatch({ path: '/snapshot.jpg' }).res.statusCode, 503)

  // Push JPEG frame & check snapshot
  const jpeg1 = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9])
  const jpeg2 = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xcc, 0xff, 0xd9])
  av.pushFrame(jpeg1)
  const snap = srv.dispatch({ path: '/snapshot.jpg' }).res
  assert.equal(snap.statusCode, 200)
  assert.equal(snap.headers['content-type'], 'image/jpeg')
  assert.ok(snap.body().equals(jpeg1))

  // MJPEG live stream receives initial frame and subsequent pushed frames
  const mjpeg = srv.dispatch({ path: '/video/mjpeg' })
  assert.equal(mjpeg.res.statusCode, 200)
  assert.match(mjpeg.res.headers['content-type'], /^multipart\/x-mixed-replace; boundary=openpocket-frame/)
  assert.ok(mjpeg.res.body().includes(Buffer.from('--openpocket-frame\r\nContent-Type: image/jpeg')))
  assert.ok(mjpeg.res.body().includes(jpeg1))
  av.pushFrame(jpeg2)
  assert.ok(mjpeg.res.body().includes(jpeg2))

  // WAV and PCM live camera mic streams
  const wav = srv.dispatch({ path: '/audio/wav' })
  const pcm = srv.dispatch({ path: '/audio/pcm' })
  assert.equal(wav.res.statusCode, 200)
  assert.equal(wav.res.headers['content-type'], 'audio/wav')
  assert.equal(pcm.res.statusCode, 200)
  assert.equal(pcm.res.headers['content-type'], 'audio/pcm')
  assert.equal(pcm.res.headers['x-audio-format'], 's16le')

  const samplePcm = Uint8Array.from([0x10, 0x00, 0xf0, 0xff, 0x20, 0x00, 0xe0, 0xff])
  av.pushAudio({ sampleRateHz: 48000, channels: 1, pcm: samplePcm })
  const wavBytes = wav.res.body()
  const pcmBytes = pcm.res.body()

  assert.equal(wavBytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wavBytes.readUInt32LE(24), 48000)
  assert.equal(wavBytes.readUInt16LE(22), 1)
  assert.ok(wavBytes.subarray(44, 44 + samplePcm.byteLength).equals(Buffer.from(samplePcm)))
  assert.ok(pcmBytes.equals(Buffer.from(samplePcm)))

  assert.equal(av.status().videoClients, 1)
  assert.equal(av.status().audioClients, 2)

  // stopStream immediately terminates clients and closes listener
  await av.stopStream()
  assert.equal(mjpeg.res.destroyed, true)
  assert.equal(wav.res.destroyed, true)
  assert.equal(pcm.res.destroyed, true)
  assert.equal(srv.isListening(), false)
  assert.equal(av.status().enabled, false)
  assert.equal(av.status().videoClients, 0)
  assert.equal(av.status().audioClients, 0)
  assert.equal(av.status().hasVideo, false)
  assert.throws(() => srv.dispatch({ path: '/health' }), /ECONNREFUSED/)
  assert.ok(changes.length >= 2)
})

test('panel /api/local-stream respects loopback guards, body limits and hides status from non-local handle', async t => {
  const origin = 'http://127.0.0.1:31001', prefix = '/p/' + 'b'.repeat(64) + '/'
  const mem = memoryServerFactory()
  const av = createLocalAvBridge({ defaultPort: 14444, serverFactory: mem.factory })
  const panel = createPocketPanel()
  t.after(async () => { await av.stopStream(); panel.close() })
  panel.bindConnection({
    interfaces: async () => [],
    scan: async () => [],
    connect: async () => {},
    stop: async () => {},
    getLocalStream: () => av.status(),
    setLocalStream: async ({ enabled, port }) => enabled ? av.enable(port ?? 14444) : av.disable(),
  })

  const adapter = loopbackHandler(panel.handleLoopback, () => origin, prefix)
  async function send(route, { method = 'POST', body = '{}', originHeader = origin, host = origin.slice(7) } = {}) {
    const req = Readable.from(method === 'POST' ? [Buffer.from(body)] : [])
    Object.assign(req, { url: prefix + route, method, headers: { host, origin: originHeader, 'content-type': 'application/json', 'x-openpocket-action': '1' } })
    const res = Object.assign(new EventEmitter(), {
      status: 0, chunks: [],
      writeHead(s) { this.status = s },
      write(c) { this.chunks.push(Buffer.from(c)); return true },
      end() {},
    })
    await adapter(req, res)
    return { status: res.status, body: Buffer.concat(res.chunks).toString() }
  }

  // Non-local handle never gets localStream or /api/local-stream
  const nonLocalState = await (await panel.handle(new Request(origin + '/api/state'))).json()
  assert.equal(nonLocalState.localStream, undefined)
  assert.equal((await panel.handle(new Request(origin + '/api/local-stream'))).status, 403)

  // Origin guard and size guard (512B max for api/local-stream)
  assert.equal((await send('api/local-stream', { originHeader: 'https://evil.invalid', body: '{"enabled":true}' })).status, 403)
  assert.equal((await send('api/local-stream', { body: 'x'.repeat(513) })).status, 413)
  assert.equal((await send('api/local-stream', { body: JSON.stringify({ enabled: true, port: 80 }) })).status, 400)

  // Toggle ON
  const on = await send('api/local-stream', { body: JSON.stringify({ enabled: true, port: 14455 }) })
  assert.equal(on.status, 200)
  const onState = JSON.parse(on.body)
  assert.equal(onState.enabled, true)
  assert.equal(onState.mjpegUrl, 'http://127.0.0.1:14455/video/mjpeg')

  // Toggle OFF
  const off = await send('api/local-stream', { body: JSON.stringify({ enabled: false }) })
  assert.equal(off.status, 200)
  assert.equal(JSON.parse(off.body).enabled, false)
})

test('mac-console leaves uncalibrated maximumDelayMs unknown, pipes live frames/audio into local AV bridge, and closes bridge on stop', async t => {
  const origin = 'http://127.0.0.1:39199'
  const target = '00000000-0000-4000-8000-000000000099'
  const mem = memoryServerFactory()
  const mock = mockBridge('av-console'), { bridge } = mock
  const open = bridge.ble.connect
  let approve, paired = false
  bridge.ble.connect = async (_id, signal) => {
    const link = await open('fixture', signal)
    return {
      ...link,
      async writeFFF5(bytes, s) {
        await link.writeFFF5(bytes, s)
        const f = decodeDuml(bytes)
        const reply = (value, patch = {}) => mock.notify(encodeDuml({
          ...f, sender: f.receiver, receiver: 2, flags: 0xc0, payload: Uint8Array.from(value), ...patch,
        }))
        if (f.cmdSet === 7 && f.cmdId === 0x45) {
          reply([0, paired ? 1 : 2])
          if (!paired) approve = () => { paired = true; reply([1], { flags: 0x40, cmdId: 0x46, seq: 29 }) }
        } else if (f.cmdId === 0x47) reply([0, 0])
        else if ([0xe1, 0x78, 0x8e].includes(f.cmdId)) reply([0])
      },
    }
  }

  let capturedLaunchChoice
  const host = createPocketHost({})
  const gui = await createPocketConsole(host, { sessionId: 'av-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    createLocalAvBridge: opts => createLocalAvBridge({ ...opts, serverFactory: mem.factory }),
    interfaces: () => [{ name: 'en0', address: '172.20.10.2' }],
    discover: async () => [{ id: target, name: 'Pocket 3', rssi: -45 }],
    launch: async (_path, choice) => {
      capturedLaunchChoice = choice
      return { bridge, async close() {} }
    },
    listen: async () => ({ url: origin + '/fixture', async close() {} }),
  })
  t.after(async () => { await gui.close(); await host.dispose() })

  const post = (path, obj) => host.panel.handleLoopback(new Request(origin + '/api/' + path, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify(obj),
  }))
  const getState = async () => (await host.panel.handleLoopback(new Request(origin + '/api/state'))).json()

  // Enable local AV stream on default port 14444
  const enableRes = await post('local-stream', { enabled: true, port: 14444 })
  assert.equal(enableRes.status, 200)
  const ls = await enableRes.json()
  assert.equal(ls.enabled, true)
  const srv = mem.current()

  // No calibrated maximumDelayMs is available.
  const scan = await (await post('scan', { generation: 0 })).json()
  const connecting = post('connect', {
    generation: scan.generation, scanGeneration: scan.scanGeneration,
    deviceId: target, localAddress: '172.20.10.2', resolution: '480p', controlRoute: 'ble',
    ssid: 'synthetic-wifi', password: 'synthetic-password', requireNewPairing: true,
  })
  await until(async () => (await getState()).connection.stage === 'pairing')
  assert.equal(capturedLaunchChoice.maximumDelayMs, undefined)
  approve()
  await until(async () => (await getState()).connection.stage === 'waiting')

  const jpeg = Uint8Array.of(0xff, 0xd8, 0x42, 0x43, 0xff, 0xd9)
  const pcm = Uint8Array.of(0x01, 0x02, 0x03, 0x04)
  mock.frame({ received: bridge.lifecycle.now(), captureEarliestMs: 0, ptsMs: 0, jpeg })
  mock.pcm({ received: bridge.lifecycle.now(), source: 'camera_mic', channels: 1, sampleRateHz: 48000, pcm })
  assert.equal((await connecting).status, 204)

  // Now streaming: open MJPEG & WAV consumers and verify live camera data flows through
  const mjpeg = srv.dispatch({ path: '/video/mjpeg' })
  const wav = srv.dispatch({ path: '/audio/wav' })
  mock.advance(200)
  mock.frame({ received: bridge.lifecycle.now(), captureEarliestMs: 100, ptsMs: 200, jpeg })
  mock.pcm({ received: bridge.lifecycle.now(), source: 'camera_mic', channels: 1, sampleRateHz: 48000, pcm })

  const snap = srv.dispatch({ path: '/snapshot.jpg' }).res
  assert.equal(snap.statusCode, 200)
  assert.ok(snap.body().equals(Buffer.from(jpeg)))
  assert.ok(mjpeg.res.body().includes(Buffer.from(jpeg)))
  const wavData = wav.res.body()
  assert.equal(wavData.toString('ascii', 0, 4), 'RIFF')
  assert.ok(wavData.subarray(44, 44 + pcm.byteLength).equals(Buffer.from(pcm)))

  // Stop camera streaming -> local AV stream disconnects all clients and closes port immediately
  assert.equal((await post('stop', {})).status, 204)
  assert.equal(mjpeg.res.destroyed, true)
  assert.equal(wav.res.destroyed, true)
  assert.equal(srv.isListening(), false)
  assert.equal((await getState()).localStream.enabled, false)
})

test('pocket_zoom invokes platform cropImage and slim console HTML contains only pure device controls', async () => {
  const fake = mockBridge('zoom-test'), signal = new AbortController().signal
  let host, off, croppedRegion
  const tools = new Map()
  const croppedJpeg = Uint8Array.of(0xff, 0xd8, 0x99, 0x88, 0xff, 0xd9)
  const provider = { outputRateHz: 24000, openSTT() { throw Error('unused') }, async *tts() {} }
  const ctx = {
    provide(_name, value) { host = value },
    on(_name, fn) { off = fn },
    tools: { register: t => tools.set(t.name, t) },
    attachments: { async saveImage({ data }) { return { attachmentId: 'crop-1', mediaType: 'image/jpeg', bytes: data.length, width: 320, height: 180 } } },
    openpocketPlatform: {
      bridge: fake.bridge,
      acceptsImages: () => true,
      speechProvider: provider,
      resolveCredential() { throw Error('unused') },
      async cropImage(_jpeg, region) { croppedRegion = region; return croppedJpeg },
    },
  }
  apply(ctx)
  assert.deepEqual([...tools.keys()].sort(), [
    'pocket_camera_control', 'pocket_compare_frames', 'pocket_diagnostics', 'pocket_fetch_media', 'pocket_gimbal_path',
    'pocket_gimbal_settings', 'pocket_look', 'pocket_move_gimbal', 'pocket_privacy_pause',
    'pocket_recenter', 'pocket_reconnect', 'pocket_status', 'pocket_stop_gimbal',
    'pocket_track_subject', 'pocket_zoom',
  ])
  const link = await fake.bridge.ble.connect('fixture', signal)
  const media = await fake.bridge.rtmp.listen({}, signal)
  await host.attach({ sessionId: 'main', link, media, execute: true, confirmRisk: true })
  fake.advance(10)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 10, ptsMs: 10, jpeg: Uint8Array.of(0xff, 0xd8, 0x11, 0xff, 0xd9) })

  const res = await tools.get('pocket_zoom').execute({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, { signal, agent: { id: 'main' } })
  assert.deepEqual(croppedRegion, { x: 0.25, y: 0.25, width: 0.5, height: 0.5 })
  assert.equal(res.attachment.attachmentId, 'crop-1')
  assert.equal(res.attachment.bytes, croppedJpeg.length)
  fake.lifecycle({ type: 'link', link: 'rtmp', connected: false })
  await new Promise(r => setImmediate(r))
  await off()

  // Verify Round 16 slimmed sidebar UI has pure device console controls and zero companion/avatar/TTS drawers
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')
  for (const requiredId of ['id="wizard"', 'id="advanced-connect"', 'id="preview"', 'id="camera-controls"', 'id="battery"', 'id="local-stream-card"', 'id="local-stream-toggle"', 'id="stream-stop"', 'id="diagnostics"', '<option value="sta" selected>']) {
    assert.ok(html.includes(requiredId), `Expected ${requiredId} in web/index.html`)
  }
  for (const forbidden of ['companion-settings', 'companion-pill', 'watch-focus-form', 'test-tts', 'set-voice-mode', 'data-action="toggleLayout"', 'data-action="mute"', 'data-action="interrupt"', 'data-action="stopWatch"', 'id="source"', 'id="profile"']) {
    assert.ok(!html.includes(forbidden), `Did not expect removed companion control ${forbidden} in web/index.html`)
  }
})

test('local AV bridge filters ?source=user_mic and cleanly closes WAV clients on sample-rate switch', async t => {
  const mem = memoryServerFactory()
  const av = createLocalAvBridge({ defaultPort: 14446, serverFactory: mem.factory })
  t.after(() => av.stopStream())
  await av.enable(14446)
  const srv = mem.current()

  // Invalid source query rejected with 400
  assert.equal(srv.dispatch({ path: '/audio/wav?source=other' }).res.statusCode, 400)

  const userWav = srv.dispatch({ path: '/audio/wav?source=user_mic' })
  const autoWav = srv.dispatch({ path: '/audio/wav' })
  const camPcm = Uint8Array.of(0x11, 0x22, 0x33, 0x44)
  const micPcm = Uint8Array.of(0x55, 0x66)

  av.pushAudio({ source: 'camera_mic', channels: 2, sampleRateHz: 48000, pcm: camPcm })
  av.pushAudio({ source: 'user_mic', channels: 1, sampleRateHz: 16000, pcm: micPcm })

  assert.equal(userWav.res.statusCode, 200)
  const userBody = userWav.res.body()
  assert.equal(userBody.readUInt16LE(22), 1)
  assert.equal(userBody.readUInt32LE(24), 16000)
  assert.ok(userBody.subarray(44).equals(Buffer.from(micPcm)))

  // In dual mode, 'auto' stays locked to 48kHz stereo camera_mic and ignores simultaneous 16kHz user_mic.
  const autoBody = autoWav.res.body()
  assert.equal(autoBody.readUInt16LE(22), 2)
  assert.equal(autoBody.readUInt32LE(24), 48000)
  assert.ok(autoBody.subarray(44).equals(Buffer.from(camPcm)))

  // Explicit ?source=camera_mic receiving a new format resets cleanly so consumer re-reads RIFF header.
  const camWav = srv.dispatch({ path: '/audio/wav?source=camera_mic' })
  av.pushAudio({ source: 'camera_mic', channels: 1, sampleRateHz: 16000, pcm: micPcm })
  assert.equal(camWav.res.destroyed, true)
})

test('concurrent local AV port changes leave one listener and never revive disabled or paused snapshots', async t => {
  const mem = memoryServerFactory()
  const av = createLocalAvBridge({serverFactory:mem.factory})
  t.after(()=>av.stopStream())
  await Promise.all([av.enable(14446),av.enable(14447)])
  assert.equal(mem.servers.filter(s=>s.isListening()).length,1)
  assert.equal(av.status().port,14447)
  const jpeg=Buffer.from([255,216,255,217])
  av.pushFrame(jpeg)
  assert.equal(av.status().hasVideo,true)
  const stop=av.disable()
  assert.equal(mem.current().dispatch({path:'/snapshot.jpg'}).res.statusCode,503)
  await stop
  av.pushFrame(jpeg)
  await av.enable(14446)
  const srv=mem.current()
  assert.equal(srv.dispatch({path:'/snapshot.jpg'}).res.statusCode,503)
  av.pushFrame(jpeg)
  const mjpeg=srv.dispatch({path:'/video/mjpeg'}).res
  av.setPaused(true)
  assert.equal(mjpeg.destroyed,true)
  assert.equal(srv.dispatch({path:'/video/mjpeg'}).res.statusCode,503)
  av.pushFrame(jpeg)
  av.setPaused(false)
  assert.equal(srv.dispatch({path:'/snapshot.jpg'}).res.statusCode,503)
})

test('stopping during a delayed bind revokes both the pending listener and queued restart',async()=>{
  const mem=memoryServerFactory()
  const bound=Promise.withResolvers(),resume=Promise.withResolvers()
  const av=createLocalAvBridge({serverFactory(handler){
    const srv=mem.factory(handler),listen=srv.listen
    srv.listen=async opts=>{bound.resolve();await resume.promise;listen(opts)}
    return srv
  }})
  const first=av.enable(14444)
  await bound.promise
  const second=av.enable(14445),stop=av.stopStream()
  const [a,b]=await Promise.all([first,second,stop])
  resume.resolve()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(a.enabled,false)
  assert.equal(b.enabled,false)
  assert.equal(mem.servers.length,1)
  assert.equal(mem.current().isListening(),false)
})

test('auto WAV derives its format from the first selected block when both microphones alternate',async t=>{
  const mem=memoryServerFactory(),av=createLocalAvBridge({serverFactory:mem.factory})
  t.after(()=>av.stopStream())
  await av.enable()
  const camera={source:'camera_mic',sampleRateHz:48000,channels:2,pcm:Buffer.from([1,0,2,0])}
  const user={source:'user_mic',sampleRateHz:16000,channels:1,pcm:Buffer.from([3,0])}
  av.pushAudio(camera)
  av.pushAudio(user)
  const wav=mem.current().dispatch({path:'/audio/wav'}).res
  av.pushAudio(user)
  assert.equal(wav.body().length,0)
  assert.equal(wav.headers['x-audio-sample-rate'],undefined)
  av.pushAudio(camera)
  assert.equal(wav.body().readUInt32LE(24),48000)
  assert.equal(wav.body().readUInt16LE(22),2)
  assert.deepEqual(wav.body().subarray(44),camera.pcm)
  assert.equal(wav.destroyed,false)
  av.setPaused(true)
  assert.equal(wav.destroyed,true)
  assert.equal(av.status().audioRateHz,null)
})

test('timed-out local AV bind cannot become active after recovery',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const mem=memoryServerFactory()
  let lateBind
  const av=createLocalAvBridge({serverFactory(handler){
    const srv=mem.factory(handler),listen=srv.listen
    if(!lateBind) srv.listen=opts=>{lateBind=()=>listen(opts)}
    return srv
  }})
  t.after(()=>av.stopStream())
  const first=av.enable(14444)
  await Promise.resolve()
  t.mock.timers.tick(10001)
  await assert.rejects(first,/无法启动/)
  assert.equal(av.status().enabled,false)
  await av.enable(14445)
  lateBind()
  await Promise.resolve()
  assert.equal(mem.servers[0].isListening(),false)
  assert.equal(av.status().port,14445)
  assert.equal(mem.current().isListening(),true)
})
