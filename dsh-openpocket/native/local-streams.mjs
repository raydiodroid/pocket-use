// Local-only (127.0.0.1) read-only MJPEG video and WAV/PCM camera-mic stream bridge
// for external DSH visual/audio plugins (e.g. see-on-phone) or local scripts.
import { createServer } from 'node:http'

const BOUNDARY = 'openpocket-frame'
const MAX_VIDEO_CLIENTS = 8
const MAX_AUDIO_CLIENTS = 4
const DEFAULT_PORT = 14444

export function streamingWaveHeader(sampleRateHz, channels) {
  const buf = Buffer.alloc(44)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(0xffffffff, 4)
  buf.write('WAVEfmt ', 8, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRateHz, 24)
  buf.writeUInt32LE(sampleRateHz * channels * 2, 28)
  buf.writeUInt16LE(channels * 2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(0xffffffff, 40)
  return buf
}

function safeHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  }
}

export function validLoopbackPort(port) {
  return Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))
}

export function createLocalAvBridge({ defaultPort = DEFAULT_PORT, onChange, serverFactory = createServer } = {}) {
  let server = null
  let generation = 0
  let cancelBind
  let operations = Promise.resolve()
  function serialize(fn) {
    const result = operations.then(fn)
    operations = result.catch(() => {})
    return result
  }
  let activePort = defaultPort
  let enabled = false
  let paused = false
  let latestJpeg = null
  let audioRateHz = 48000
  let audioChannels = 2
  let audioFormatKnown = false
  let lastCameraAt = null
  const formats = {
    camera_mic: { rateHz: 48000, channels: 2, known: false },
    user_mic: { rateHz: 16000, channels: 1, known: false },
  }
  const videoClients = new Set()
  const audioClients = new Set() // { res, wav, source, headerSent, rateHz, channels }

  function notify() {
    try { onChange?.(status()) } catch {}
  }

  function status() {
    const base = enabled && server ? `http://127.0.0.1:${activePort}` : null
    return {
      enabled: enabled && !!server,
      port: activePort,
      mjpegUrl: base ? `${base}/video/mjpeg` : null,
      snapshotUrl: base ? `${base}/snapshot.jpg` : null,
      wavUrl: base ? `${base}/audio/wav` : null,
      pcmUrl: base ? `${base}/audio/pcm` : null,
      videoClients: videoClients.size,
      audioClients: audioClients.size,
      hasVideo: !paused && !!latestJpeg,
      paused,
      audioRateHz: audioFormatKnown ? audioRateHz : null,
      audioChannels: audioFormatKnown ? audioChannels : null,
    }
  }

  function writeMjpegPart(res, jpeg) {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return false
    const head = Buffer.from(
      `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.byteLength}\r\n\r\n`,
      'ascii',
    )
    res.write(head)
    res.write(jpeg)
    res.write('\r\n')
    return true
  }

  function disconnectClients() {
    for (const res of [...videoClients]) {
      videoClients.delete(res)
      try { res.end(); res.destroy() } catch {}
    }
    for (const client of [...audioClients]) {
      audioClients.delete(client)
      try { client.res.end(); client.res.destroy() } catch {}
    }
  }

  function handleRequest(srv, req, res) {
    const stop = code => {
      if (!res.headersSent) res.writeHead(code, safeHeaders())
      res.end()
    }
    if (!enabled || server !== srv) return stop(503)
    const host = req.headers.host || ''
    if (host !== `127.0.0.1:${activePort}` && host !== `localhost:${activePort}`) return stop(404)
    const origin = req.headers.origin
    if (origin && origin !== `http://${host}`) return stop(403)
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin' && site !== 'none') return stop(403)
    if (req.method !== 'GET') return stop(405)

    const rawUrl = req.url || '/'
    let parsedUrl
    try { parsedUrl = new URL(rawUrl, 'http://127.0.0.1') } catch { return stop(400) }
    const path = parsedUrl.pathname

    if (path === '/health') {
      const body = JSON.stringify({ ok: true, ...status() })
      res.writeHead(200, safeHeaders({ 'Content-Type': 'application/json; charset=utf-8' }))
      res.end(body)
      return
    }

    if (paused) return stop(503)
    if (path === '/snapshot.jpg') {
      if (paused || !latestJpeg) return stop(503)
      res.writeHead(200, safeHeaders({
        'Content-Type': 'image/jpeg',
        'Content-Length': String(latestJpeg.byteLength),
      }))
      res.end(latestJpeg)
      return
    }

    if (path === '/video/mjpeg') {
      if (videoClients.size >= MAX_VIDEO_CLIENTS) return stop(429)
      res.writeHead(200, safeHeaders({
        'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        'Connection': 'keep-alive',
      }))
      res.flushHeaders?.()
      videoClients.add(res)
      const cleanup = () => {
        if (videoClients.delete(res)) notify()
      }
      req.once('close', cleanup)
      res.once('close', cleanup)
      res.once('error', cleanup)
      if (!paused && latestJpeg) writeMjpegPart(res, latestJpeg)
      notify()
      return
    }

    if (path === '/audio/pcm' || path === '/audio/wav') {
      const reqSource = parsedUrl.searchParams.get('source')
      if (reqSource !== null && reqSource !== 'camera_mic' && reqSource !== 'user_mic') return stop(400)
      const source = reqSource || 'auto'
      if (audioClients.size >= MAX_AUDIO_CLIENTS) return stop(429)
      const wav = path === '/audio/wav'
      const initialFmt = source === 'auto' ? { rateHz: audioRateHz, channels: audioChannels, known: false } : formats[source]
      res.writeHead(200, safeHeaders({
        'Content-Type': wav ? 'audio/wav' : 'audio/pcm',
        'Connection': 'keep-alive',
        ...((wav && !initialFmt.known) ? {} : {
          'X-Audio-Sample-Rate': String(initialFmt.rateHz),
          'X-Audio-Channels': String(initialFmt.channels),
        }),
        'X-Audio-Format': 's16le',
        'X-Audio-Source': source,
      }))
      res.flushHeaders?.()
      const client = {
        res, wav, source, headerSent: false,
        rateHz: initialFmt.known ? initialFmt.rateHz : null,
        channels: initialFmt.known ? initialFmt.channels : null,
      }
      if (wav && initialFmt.known) {
        res.write(streamingWaveHeader(initialFmt.rateHz, initialFmt.channels))
        client.headerSent = true
      }
      audioClients.add(client)
      const cleanup = () => {
        if (audioClients.delete(client)) notify()
      }
      req.once('close', cleanup)
      res.once('close', cleanup)
      res.once('error', cleanup)
      notify()
      return
    }

    return stop(404)
  }

  function closeServer(srv) {
    return new Promise(resolve => {
      try {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      } catch { resolve() }
    })
  }

  function resetMedia() {
    disconnectClients()
    latestJpeg = null
    audioFormatKnown = false
    lastCameraAt = null
    formats.camera_mic.known = false
    formats.user_mic.known = false
  }

  async function shutDown() {
    enabled = false
    resetMedia()
    const srv = server
    server = null
    if (srv) await closeServer(srv)
    notify()
    return status()
  }

  async function start(port, ticket) {
    if (ticket !== generation) return status()
    if (enabled && server && (port === activePort || port === 0)) return status()
    if (server) await shutDown()
    if (ticket !== generation) return status()
    const srv = serverFactory((req, res) => handleRequest(srv, req, res))
    srv.headersTimeout = 10000
    srv.requestTimeout = 0 // long-lived MJPEG & audio streams
    try {
      await new Promise((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timeout)
          srv.off('listening', onListening)
          // A pending DNS/bind callback can still publish a listener after close().
          srv.once('listening', () => { void closeServer(srv) })
          reject(new Error('Listen timed out'))
        }
        const timeout = setTimeout(cancel, 10000)
        cancelBind = cancel
        const onListening = () => { clearTimeout(timeout); srv.off('error', onError); resolve() }
        const onError = err => { clearTimeout(timeout); srv.off('listening', onListening); reject(err) }
        srv.once('listening', onListening)
        srv.once('error', onError)
        try { srv.listen({ host: '127.0.0.1', port, exclusive: true }) } catch (err) { onError(err) }
      })
    } catch (err) {
      try { srv.close() } catch {}
      if (ticket !== generation) return status()
      const code = err?.code === 'EADDRINUSE' ? '所选本机端口已被占用，请更换端口后重试。' : '无法启动本机 127.0.0.1 流输出端口。'
      throw new Error(code)
    } finally {
      cancelBind = undefined
    }
    if (ticket !== generation) {
      await closeServer(srv)
      return status()
    }
    const addr = srv.address()
    activePort = typeof addr === 'object' && addr ? addr.port : port
    server = srv
    enabled = true
    notify()
    return status()
  }

  async function enable(port = activePort) {
    if (!validLoopbackPort(port)) throw new Error('端口需为 1024–65535 的整数。')
    const ticket = generation
    return serialize(() => start(port, ticket))
  }

  function disable() {
    // Revoke synchronously, including any in-flight or queued listen operation.
    generation++
    enabled = false
    cancelBind?.()
    resetMedia()
    return serialize(shutDown)
  }

  function pushFrame(jpeg) {
    if (paused || !enabled) return
    if (!jpeg || !jpeg.byteLength || jpeg.byteLength > 4 * 1024 * 1024) return
    const copy = Buffer.from(jpeg)
    latestJpeg = copy
    if (!enabled || !videoClients.size) return
    for (const res of [...videoClients]) {
      try { writeMjpegPart(res, copy) } catch {
        videoClients.delete(res)
        try { res.destroy() } catch {}
      }
    }
  }

  function pushAudio(chunk) {
    if (paused || !enabled) return
    if (!chunk?.pcm?.byteLength || ![16000, 48000].includes(chunk.sampleRateHz) || ![1, 2].includes(chunk.channels)) return
    const chunkSource = chunk.source === 'user_mic' ? 'user_mic' : 'camera_mic'
    const hadCameraRecent = chunkSource === 'camera_mic' || (lastCameraAt !== null && Date.now() - lastCameraAt < 1000)
    if (chunkSource === 'camera_mic') lastCameraAt = Date.now()
    formats[chunkSource] = { rateHz: chunk.sampleRateHz, channels: chunk.channels, known: true }
    if (chunkSource === 'camera_mic' || !hadCameraRecent) {
      audioRateHz = chunk.sampleRateHz
      audioChannels = chunk.channels
      audioFormatKnown = true
    }
    if (!enabled || !audioClients.size) return
    const data = Buffer.from(chunk.pcm.buffer, chunk.pcm.byteOffset, chunk.pcm.byteLength)
    for (const client of [...audioClients]) {
      if (client.source === 'user_mic' && chunkSource !== 'user_mic') continue
      if (client.source === 'camera_mic' && chunkSource !== 'camera_mic') continue
      if (client.source === 'auto' && chunkSource === 'user_mic' && hadCameraRecent) continue
      const { res } = client
      if (client.rateHz !== null && (client.rateHz !== chunk.sampleRateHz || client.channels !== chunk.channels)) {
        audioClients.delete(client)
        try { res.end(); res.destroy() } catch {}
        notify()
        continue
      }
      client.rateHz = chunk.sampleRateHz
      client.channels = chunk.channels
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) continue
      try {
        if (client.wav && !client.headerSent) {
          res.write(streamingWaveHeader(chunk.sampleRateHz, chunk.channels))
          client.headerSent = true
        }
        res.write(data)
      } catch {
        audioClients.delete(client)
        try { res.destroy() } catch {}
      }
    }
  }

  function setPaused(nextPaused) {
    const flag = nextPaused === true
    if (paused === flag) return status()
    paused = flag
    if (paused) resetMedia()
    notify()
    return status()
  }

  async function stopStream() {
    paused = false
    await disable()
  }

  return {
    status,
    enable,
    disable,
    setPaused,
    pushFrame,
    pushAudio,
    stopStream,
    close: stopStream,
  }
}
