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
    ...extra,
  }
}

export function validLoopbackPort(port) {
  return Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))
}

export function createLocalAvBridge({ defaultPort = DEFAULT_PORT, onChange, serverFactory = createServer } = {}) {
  let server = null
  let activePort = defaultPort
  let enabled = false
  let paused = false
  let latestJpeg = null
  let audioRateHz = 48000
  let audioChannels = 2
  let audioFormatKnown = false
  const videoClients = new Set()
  const audioClients = new Set() // { res, wav, headerSent }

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

  function handleRequest(req, res) {
    const stop = code => {
      if (!res.headersSent) res.writeHead(code, safeHeaders())
      res.end()
    }
    const host = req.headers.host || ''
    if (host !== `127.0.0.1:${activePort}` && host !== `localhost:${activePort}`) return stop(404)
    const origin = req.headers.origin
    if (origin && origin !== `http://127.0.0.1:${activePort}` && origin !== `http://localhost:${activePort}`) {
      return stop(403)
    }
    if (req.method !== 'GET') return stop(405)

    const rawUrl = req.url || '/'
    const path = rawUrl.split('?')[0]

    if (path === '/health') {
      const body = JSON.stringify({ ok: true, ...status() })
      res.writeHead(200, safeHeaders({ 'Content-Type': 'application/json; charset=utf-8' }))
      res.end(body)
      return
    }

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
      if (audioClients.size >= MAX_AUDIO_CLIENTS) return stop(429)
      const wav = path === '/audio/wav'
      res.writeHead(200, safeHeaders({
        'Content-Type': wav ? 'audio/wav' : 'audio/pcm',
        'Connection': 'keep-alive',
        'X-Audio-Sample-Rate': String(audioRateHz),
        'X-Audio-Channels': String(audioChannels),
        'X-Audio-Format': 's16le',
      }))
      res.flushHeaders?.()
      const client = { res, wav, headerSent: false }
      if (wav && audioFormatKnown) {
        res.write(streamingWaveHeader(audioRateHz, audioChannels))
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

  async function enable(port = activePort) {
    if (!validLoopbackPort(port)) throw new Error('端口需为 1024–65535 的整数。')
    if (enabled && server && (port === activePort || port === 0)) return status()
    if (server) await disable()
    const srv = serverFactory(handleRequest)
    srv.headersTimeout = 10000
    srv.requestTimeout = 0 // long-lived MJPEG & audio streams
    try {
      await new Promise((resolve, reject) => {
        const onListening = () => { srv.off('error', onError); resolve() }
        const onError = err => { srv.off('listening', onListening); reject(err) }
        srv.once('listening', onListening)
        srv.once('error', onError)
        srv.listen({ host: '127.0.0.1', port, exclusive: true })
      })
    } catch (err) {
      try { srv.close() } catch {}
      const code = err?.code === 'EADDRINUSE' ? '所选本机端口已被占用，请更换端口后重试。' : '无法启动本机 127.0.0.1 流输出端口。'
      throw new Error(code)
    }
    const addr = srv.address()
    activePort = typeof addr === 'object' && addr ? addr.port : port
    server = srv
    enabled = true
    notify()
    return status()
  }

  async function disable() {
    enabled = false
    disconnectClients()
    const srv = server
    server = null
    if (srv) {
      await new Promise(resolve => {
        try {
          srv.close(() => resolve())
          srv.closeAllConnections?.()
        } catch { resolve() }
      })
    }
    notify()
    return status()
  }

  function pushFrame(jpeg) {
    if (paused) return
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
    if (paused) return
    if (!chunk?.pcm?.byteLength || ![16000, 48000].includes(chunk.sampleRateHz) || ![1, 2].includes(chunk.channels)) return
    audioRateHz = chunk.sampleRateHz
    audioChannels = chunk.channels
    audioFormatKnown = true
    if (!enabled || !audioClients.size) return
    const data = Buffer.from(chunk.pcm.buffer, chunk.pcm.byteOffset, chunk.pcm.byteLength)
    for (const client of [...audioClients]) {
      const { res } = client
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) continue
      try {
        if (client.wav && !client.headerSent) {
          res.write(streamingWaveHeader(audioRateHz, audioChannels))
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
    if (paused) latestJpeg = null
    notify()
    return status()
  }

  async function stopStream() {
    paused = false
    latestJpeg = null
    audioFormatKnown = false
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
