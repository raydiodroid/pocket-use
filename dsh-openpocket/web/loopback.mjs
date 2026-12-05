// Node-only HTTP adapter. The web asset router serves an explicit allowlist.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'

// Testing this handler with memory request/response streams exercises admission without binding a port.
export function loopbackHandler(handle, getOrigin, prefix) {
  return async (req, res) => {
    const origin=getOrigin()
    function stop(status) {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      res.end()
    }
    if (!origin || req.headers.host !== origin.slice(7) || !req.url?.startsWith(prefix)) return stop(404)
    if ((req.headers.origin && req.headers.origin !== origin) ||
        (req.method === 'POST' && req.headers.origin !== origin)) return stop(403)
    if (req.method !== 'GET' && req.method !== 'POST') return stop(405)
    const suffix = req.url.slice(prefix.length)
    if (!/^(?:[a-zA-Z0-9./_-]*)(?:\?[^#]*)?$/.test(suffix) || suffix.includes('..') || suffix.includes('//')) return stop(404)
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    let reader
    try {
      let body
      if (req.method === 'POST') {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          const limit = suffix === 'api/connect' ? 2048 : suffix === 'api/local-stream' ? 512 : 256
          if (size > limit) return stop(413)
          chunks.push(chunk)
        }
        body = Buffer.concat(chunks)
      }
      const request = new Request(origin + '/' + suffix, {
        method: req.method, body, signal: abort.signal, headers: {
          Origin: req.headers.origin || '',
          'Content-Type': req.headers['content-type'] || '',
          'X-OpenPocket-Action': req.headers['x-openpocket-action'] || '',
        },
      })
      const out = await handle(request)
      res.writeHead(out.status, Object.fromEntries(out.headers))
      if (out.body) {
        reader = out.body.getReader()
        while (!abort.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          if (!res.write(value)) await once(res, 'drain', { signal: abort.signal })
        }
      }
      res.end()
    } catch {
      if (!res.headersSent && !abort.signal.aborted) stop(500)
      else res.destroy()
    } finally {
      if (reader) await reader.cancel().catch(() => {})
    }
  }
}
export async function listen(handle, port) {
  const prefix = '/p/' + randomBytes(32).toString('hex') + '/'
  const host = '127.0.0.1'
  let origin
  const server = createServer(loopbackHandler(handle,()=>origin,prefix))
  server.headersTimeout = 10000
  server.requestTimeout = 15000
  const ready = once(server, 'listening')
  server.listen(port, host)
  await ready
  origin = 'http://' + host + ':' + server.address().port
  let closing
  return { url: origin + prefix, close() {
    if (!closing) {
      closing = new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
      server.closeAllConnections()
    }
    return closing
  } }
}
