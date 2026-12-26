// Inlined with panel.mjs. Its fetch and EventSource bindings are local to the
// module, so panel requests never leave this frame through a network API.
function createSidebarBridge(version) {
  const parent = window.parent
  const pending = new Map()
  let serial = 0, origin, initialized = false, token, closed = false
  let stream, pollTimer, poll, hidden = document.hidden, tokenTimer
  const unavailable = () => new Error('OpenPocket sidebar unavailable')
  const reads = new Set(['api/state', 'api/interfaces', 'api/wifi-networks', 'api/diagnostics', 'api/preview'])
  const writes = new Set(['api/scan', 'api/connect', 'api/reconnect', 'api/stop', 'api/auto-recover',
    'api/action', 'api/device-control', 'api/saved-wifi', 'api/diagnostics/clear'])

  function post(message) {
    // A sandbox proxy may have an opaque origin. Always check event.source.
    parent.postMessage({ jsonrpc: '2.0', ...message }, origin && origin !== 'null' ? origin : '*')
  }

  function request(method, params, timeout, signal) {
    return new Promise((resolve, reject) => {
      if (closed || parent === window) return reject(unavailable())
      signal?.throwIfAborted()
      const id = ++serial
      const finish = (error, result) => {
        pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(result)
      }
      const abort = () => {
        finish(signal?.reason || unavailable())
        if (initialized) post({ method: 'notifications/cancelled', params: { requestId: id } })
      }
      const timer = setTimeout(abort, timeout)
      signal?.addEventListener('abort', abort, { once: true })
      pending.set(id, { finish, abort })
      try { post({ id, method, params }) }
      catch { finish(unavailable()) }
    })
  }

  const tool = args => ({ name: 'pocket_panel_request', arguments: { token, ...args } })
  async function panelFetch(url, { method = 'GET', body, signal } = {}) {
    signal?.throwIfAborted()
    const path = url.split('?', 1)[0]
    if (path === 'api/preview-stream') return new Response(null, { status: 501 })
    if (!token || closed) throw unavailable()
    if (method === 'GET' && reads.has(path) && body === undefined) {
      if (hidden && path === 'api/preview') throw unavailable()
    } else if (method === 'POST' && writes.has(path) && typeof body === 'string') {
      // Only the local credential lookup and saved network flow belong here.
      // Reject typed secrets before constructing any host message.
      const data = JSON.parse(body)
      if (data.password !== undefined && data.password !== '') {
        return Response.json({ stage: 'form', code: 'WIFI_LOCAL_ONLY',
          message: '侧栏仅支持已保存的密码或系统授权读取。' }, { status: 400 })
      }
      body = JSON.stringify(data)
    } else throw unavailable()

    const args = { method, path, ...(body === undefined ? {} : { body }) }
    const timeout = path === 'api/state' ? 5000 : method === 'POST' ? 240000 : 15000
    const result = await request('tools/call', tool(args), timeout, signal)
    signal?.throwIfAborted()
    const reply = result?._meta?.openpocketResponse
    if (path === 'api/state' && (result?.isError || reply?.status === 403 || reply?.status === 401)) {
      token = undefined
      failed()
      throw unavailable()
    }
    if (closed || result?.isError || !Number.isInteger(reply?.status)) throw unavailable()
    const headers = new Headers(reply.headers)
    if (reply.type) headers.set('Content-Type', reply.type)
    let bytes = reply.body || null
    if (reply.base64) {
      if (hidden || path !== 'api/preview' || reply.type !== 'image/jpeg') throw unavailable()
      const jpeg = atob(reply.body)
      bytes = new Uint8Array(jpeg.length)
      for (let i = 0; i < bytes.length; i++) bytes[i] = jpeg.charCodeAt(i)
    }
    return new Response(bytes, { status: reply.status, headers })
  }

  // MCP Apps carries bounded replies. Drive the workbench's view listener with
  // complete snapshots, never queuing another poll behind a slow host.
  function schedule(delay = 0) {
    clearTimeout(pollTimer)
    if (token && stream && !poll && !hidden && !closed) pollTimer = setTimeout(refresh, delay)
  }
  async function refresh() {
    const current = poll = new AbortController()
    let delay = 2000
    try {
      const reply = await panelFetch('api/state', { signal: current.signal })
      if (!reply.ok) throw unavailable()
      const data = await reply.text()
      if (current.signal.aborted) return
      const state = JSON.parse(data)
      const live = state.hasPreview && state.view.previewVisible && !state.view.privacyPaused
      delay = live ? 100 : ['idle', 'error'].includes(state.connection.stage) ? 1500 : 350
      stream.view({ data })
    } catch {
      if (!current.signal.aborted) stream.onerror?.()
    } finally {
      if (poll === current) { poll = undefined; schedule(delay) }
    }
  }
  function visibility(hide) {
    hidden = hide
    if (hide) { poll?.abort(); poll = undefined }
    schedule()
  }
  function close() {
    if (closed) return
    closed = true
    clearTimeout(tokenTimer)
    visibility(true)
    for (const job of pending.values()) job.abort()
    if (token) {
      post({ id: ++serial, method: 'tools/call', params: tool({ method: 'POST', path: 'api/sidebar-close', body: '{}' }) })
      token = undefined
    }
    stream?.onerror?.()
    window.removeEventListener('message', receive)
  }
  function failed() {
    if (closed) return
    close()
    const notice = document.getElementById('notice')
    if (notice) notice.textContent = '未连接到 OpenPocket。请关闭并重新打开侧栏。'
  }

  function receive(event) {
    const msg = event.data
    if (closed || event.source !== parent || parent === window || msg?.jsonrpc !== '2.0' ||
        (origin !== undefined && origin !== event.origin)) return
    if (msg.method === undefined) {
      const job = pending.get(msg.id)
      if (!job) return
      origin = event.origin
      job.finish(msg.error ? unavailable() : null, msg.result)
    } else if (msg.method === 'ui/resource-teardown') {
      close()
      if (msg.id !== undefined) post({ id: msg.id, result: {} })
    } else if (msg.method === 'ping' && msg.id !== undefined) {
      post({ id: msg.id, result: {} })
    } else if (initialized && !token && msg.method === 'ui/notifications/tool-result' && msg.id === undefined) {
      const next = msg.params?._meta?.openpocketSidebar?.token
      if (msg.params?.isError || typeof next !== 'string' || !next || next.length > 256) return
      clearTimeout(tokenTimer)
      token = next
      schedule()
    }
  }
  window.addEventListener('message', receive)
  document.addEventListener('visibilitychange', () => visibility(document.hidden))
  window.addEventListener('pagehide', event => event.persisted ? visibility(true) : close())
  window.addEventListener('pageshow', () => visibility(document.hidden))
  const protocolVersion = '2026-01-26'
  request('ui/initialize', { protocolVersion, appInfo: { name: 'OpenPocket', version }, appCapabilities: {} }, 10000)
    .then(result => {
      if (closed || result?.protocolVersion !== protocolVersion) return failed()
      initialized = true
      tokenTimer = setTimeout(failed, 15000)
      post({ method: 'ui/notifications/initialized', params: {} })
    }).catch(failed)

  return {
    fetch: panelFetch,
    EventSource: class {
      constructor(path) {
        if (path !== 'api/events' || stream) throw unavailable()
        stream = this
      }
      addEventListener(type, fn) {
        if (type === 'view') { this.view = fn; schedule() }
      }
    },
  }
}
