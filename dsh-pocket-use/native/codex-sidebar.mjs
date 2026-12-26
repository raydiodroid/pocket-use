import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { buildId, version } from '../lib/release.js'
import { readPanelAsset } from './panel-assets.mjs'

const resource = {
  uri: 'ui://pocket-use/panel-' + buildId + '.html',
  mimeType: 'text/html;profile=mcp-app',
  name: 'PocketUse',
}
const reads = ['api/state', 'api/interfaces', 'api/wifi-networks', 'api/diagnostics', 'api/preview']
const writes = ['api/scan', 'api/connect', 'api/reconnect', 'api/stop', 'api/auto-recover',
  'api/device-control', 'api/action', 'api/saved-wifi', 'api/diagnostics/clear', 'api/sidebar-close']
const exposedHeaders = [
  'preview-version', 'preview-epoch', 'preview-generation', 'wifi-current-hidden',
  'wifi-security', 'keychain-available', 'auto-wifi-available',
].map(name => 'x-pocket-use-' + name)

const relay = {
  name: 'pocket_panel_request',
  description: 'Handle an authenticated request from the embedded PocketUse panel.',
  _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['token', 'method', 'path'],
    properties: {
      token: { type: 'string' }, method: { type: 'string', enum: ['GET', 'POST'] },
      path: { type: 'string', enum: [...reads, ...writes] }, body: { type: 'string', maxLength: 2048 },
    },
  },
}

async function renderPanel() {
  const [html, css, panel, bridge] = await Promise.all([
    readPanelAsset('index.html'), readPanelAsset('panel.css'), readPanelAsset('panel.mjs'),
    readFile(new URL('../web/codex-sidebar.mjs', import.meta.url), 'utf8'),
  ])
  const styleTag = '<link rel="stylesheet" href="panel.css">'
  const scriptTag = '<script type="module" src="panel.mjs"></script>'
  if (!html.includes(styleTag) || !html.includes(scriptTag) || /<\/style/i.test(css) || /<\/script/i.test(panel + bridge)) {
    throw Error('Unexpected PocketUse panel template')
  }
  // Lexical bindings leave the host and other workbench clients untouched.
  const script = bridge + '\nconst { fetch, EventSource } = createSidebarBridge(' + JSON.stringify(version) + ')\n' + panel
  return html.replace('<html ', '<html data-codex-sidebar ')
    .replace(styleTag, () => '<style>\n' + css + '\n</style>')
    .replace(scriptTag, () => '<script type="module">\n' + script + '\n</script>')
}

const empty = status => ({ status, type: 'text/plain', body: '' })

async function encode(path, reply) {
  const type = reply.headers.get('content-type') || 'text/plain'
  const headers = {}
  for (const key of exposedHeaders) if (reply.headers.has(key)) headers[key] = reply.headers.get(key)
  const bytes = Buffer.from(await reply.arrayBuffer())
  const result = { status: reply.status, type, headers }
  if (type === 'image/jpeg' && path === 'api/preview') {
    return bytes.length <= 2 * 1024 * 1024
      ? { ...result, body: bytes.toString('base64'), base64: true } : empty(413)
  }
  if (bytes.length > 512 * 1024) return empty(413)
  let body = bytes.toString('utf8')
  if (path === 'api/state' && reply.ok) {
    const state = JSON.parse(body)
    delete state.debugAccess
    delete state.localStream
    if (state.connection.capabilities) state.connection.capabilities.debugAccess = false
    body = JSON.stringify(state)
  }
  return { ...result, body }
}

export function createCodexSidebar(panel) {
  let html
  const tabs = new Map()
  function release(token) {
    const tab = tabs.get(token)
    tabs.delete(token)
    tab?.abort()
  }
  return {
    relay, resource,
    isUrgent({ token, method, path, body }) {
      if (!tabs.has(token) || method !== 'POST') return false
      if (path === 'api/stop' || path === 'api/sidebar-close') return true
      if (typeof body !== 'string' || body.length > 2048) return false
      try {
        const data = JSON.parse(body)
        if (path === 'api/action') return ['emergencyStop', 'steerStop'].includes(data.action)
        return path === 'api/device-control' && (data.scope === 'privacy' && data.paused === true ||
          data.scope === 'gimbal' && (data.action === 'stop_gimbal' || data.joystick?.x === 0 && data.joystick?.y === 0))
      } catch { return false }
    },
    async read() {
      html ??= renderPanel()
      return {
        uri: resource.uri, mimeType: resource.mimeType, text: await html,
        _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } },
      }
    },
    open() {
      const token = randomBytes(32).toString('base64url')
      // A discarded frame may never have delivered its teardown notification.
      // Never evict a tab currently driving an in-flight scan or connection.
      if (tabs.size >= 16) {
        let victim = tabs.keys().next().value
        for (const [candidate, controller] of tabs) {
          if (!panel.isEmbeddedOwner?.(controller.signal)) {
            victim = candidate
            break
          }
        }
        if (victim !== undefined) release(victim)
      }
      tabs.set(token, new AbortController())
      return { token }
    },
    releaseToken(token) {
      release(token)
    },
    async request(args, signal) {
      const { token, method, path, body } = args
      const tab = tabs.get(token)
      if (!tab) return empty(403)
      if (Object.keys(args).some(key => !['token', 'method', 'path', 'body'].includes(key))) return empty(400)
      if (method === 'POST' && writes.includes(path)) {
        if (typeof body !== 'string' || Buffer.byteLength(body) > 2048) return empty(400)
        let data
        try { data = JSON.parse(body) } catch { return empty(400) }
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            (data.password !== undefined && data.password !== '')) return empty(400)
        if (path === 'api/sidebar-close') {
          release(token)
          return empty(204)
        }
      } else if (method !== 'GET' || !reads.includes(path) || body !== undefined) return empty(400)

      tabs.delete(token)
      tabs.set(token, tab)
      // A Request value for the existing validated router. No socket, forwarded
      // URL, cookies or host-supplied headers are involved.
      const origin = 'http://127.0.0.1'
      const request = new Request(origin + '/' + path, {
        method, body, signal: AbortSignal.any([signal, tab.signal]),
        headers: { origin, 'content-type': 'application/json', 'x-pocket-use-action': '1' },
      })
      signal.throwIfAborted()
      if (tab.signal.aborted) return empty(409)
      let reply
      try {
        reply = await panel.handleEmbedded(request, tab.signal)
      } catch (err) {
        signal.throwIfAborted()
        if (tab.signal.aborted) return empty(409)
        throw err
      }
      const result = await encode(path, reply)
      signal.throwIfAborted()
      return tab.signal.aborted ? empty(409) : result
    },
    close() {
      for (const token of tabs.keys()) release(token)
    },
  }
}
