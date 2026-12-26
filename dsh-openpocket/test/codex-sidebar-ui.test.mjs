import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const code = await readFile(new URL('../web/codex-sidebar.mjs', import.meta.url), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))
const protocolVersion = '2026-01-26'
const grant = token => ({ method: 'ui/notifications/tool-result', params: { _meta: { openpocketSidebar: { token } } } })
const reply = (id, response) => ({ id, result: { _meta: { openpocketResponse: response } } })
const json = (id, body, headers) => reply(id, { status: 200, type: 'application/json', body: JSON.stringify(body), headers })
const post = body => ({ method: 'POST', body: JSON.stringify(body) })

// A parent frame and a deterministic clock. No ambient fetch, location or storage.
function app(origin = 'https://host.invalid') {
  const frames = [], listeners = {}, timers = new Map(), notice = {}
  const parent = { postMessage(message, target) { frames.push({ ...structuredClone(message), target }) } }
  const window = {
    parent,
    addEventListener(name, fn) { listeners[name] = fn },
    removeEventListener(name, fn) { if (listeners[name] === fn) delete listeners[name] },
  }
  const document = { hidden: false, addEventListener: window.addEventListener, getElementById: () => notice }
  let serial = 0
  const bridge = runInNewContext(code + '\ncreateSidebarBridge("1.2.3")', {
    window, document, Response, Headers, AbortController, atob,
    setTimeout(fn, ms) { timers.set(++serial, { fn, ms }); return serial },
    clearTimeout(id) { timers.delete(id) },
  })
  function receive(data, extras) {
    listeners.message?.({ source: parent, origin, data: { jsonrpc: '2.0', ...data }, ...extras })
  }
  function tick(ms) {
    assert.equal(timers.size, 1)
    const [[id, timer]] = timers
    assert.equal(timer.ms, ms)
    timers.delete(id)
    timer.fn()
  }
  async function open() {
    receive({ id: frames[0].id, result: { protocolVersion } })
    await flush()
    receive(grant('session'))
  }
  return { ...bridge, receive, frames, timers, open, tick, document, listeners, notice }
}

test('sidebar negotiates with its parent only and binds the capability to that frame and origin', async () => {
  const { frames, receive, fetch } = app()
  const init = frames[0]
  assert.equal(init.method, 'ui/initialize')
  assert.deepEqual(init.params, { appInfo: { name: 'OpenPocket', version: '1.2.3' }, appCapabilities: {}, protocolVersion })
  receive({ id: init.id, result: { protocolVersion } }, { source: {} })
  receive(grant('early'))
  await flush()
  assert.equal(frames.length, 1)
  receive({ id: init.id, result: { protocolVersion } })
  await flush()
  assert.equal(frames[1].method, 'ui/notifications/initialized')
  receive(grant('spoofed'), { origin: 'https://other.invalid' })
  receive(grant('spoofed'), { source: {} })
  receive({ method: 'ui/notifications/tool-result', params: { structuredContent: { token: 'spoofed' } } })
  await assert.rejects(fetch('api/state'))
  receive(grant('legitimate'))
  receive(grant('replayed'))
  const pending = fetch('api/state')
  const call = frames.at(-1)
  assert.equal(call.method, 'tools/call')
  assert.equal(call.target, 'https://host.invalid')
  assert.deepEqual(call.params, { name: 'pocket_panel_request',
    arguments: { token: 'legitimate', method: 'GET', path: 'api/state' } })
  receive(json(call.id, { revision: 9 }), { source: {} })
  receive(json(call.id, { revision: 8 }), { origin: 'https://other.invalid' })
  receive(json(call.id, { revision: 7 }))
  assert.deepEqual(await (await pending).json(), { revision: 7 })
})

test('sidebar enforces panel paths and keeps typed Wi-Fi credentials out of host messages', async () => {
  const { open, fetch, frames, receive } = app('null')
  await open()
  for (const path of ['https://other.invalid', '/api/state', 'api/../state', 'api/connect', 'api/events']) {
    await assert.rejects(fetch(path))
  }
  for (const path of ['api/state', 'api/debug-access', 'api/local-stream', 'api/sidebar-close']) {
    await assert.rejects(fetch(path, post({})))
  }
  const denied = await fetch('api/connect', post({ password: 'typed-secret' }))
  assert.equal(denied.status, 400)
  assert.equal((await denied.json()).code, 'WIFI_LOCAL_ONLY')
  assert.equal(frames.length, 2)
  for (const body of [{ useKeychainPassword: true, password: '' }, { useSavedWifi: true, password: '' },
    { networkMode: 'usb_webcam', webcamAudio: false, fps: 30, resolution: '720p' }]) {
    const pending = fetch('api/connect', post(body))
    const call = frames.at(-1)
    assert.equal(call.target, '*')
    assert.deepEqual(call.params.arguments, { ...post(body), path: 'api/connect', token: 'session' })
    receive(reply(call.id, { status: 204, body: '' }))
    assert.equal((await pending).status, 204)
  }
  const waiting = fetch('api/wifi-networks')
  receive(json(frames.at(-1).id, [], { 'x-openpocket-keychain-available': '0' }))
  const result = await waiting
  assert.equal(result.headers.get('X-OpenPocket-Keychain-Available'), '0')
  assert.equal(result.headers.get('Content-Type'), 'application/json')
  assert.doesNotMatch(JSON.stringify(frames), /typed-secret/)
})

test('sidebar uses individual JPEGs, strips cache queries and keeps privacy generation headers', async () => {
  const { open, fetch, frames, receive } = app()
  await open()
  assert.equal((await fetch('api/preview-stream?e=3&g=2')).status, 501)
  assert.equal(frames.length, 2)
  const pending = fetch('api/preview?v=2')
  const call = frames.at(-1)
  assert.equal(call.params.arguments.path, 'api/preview')
  receive(reply(call.id, { status: 200, type: 'image/jpeg', base64: true, body: '/9j/2Q==',
    headers: { 'X-OpenPocket-Preview-Generation': '6' } }))
  const image = await pending
  assert.equal(image.headers.get('content-type'), 'image/jpeg')
  assert.equal(image.headers.get('x-openpocket-preview-generation'), '6')
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [255, 216, 255, 217])
})

test('sidebar view polling is serial, backs off at idle, and drops late snapshots after hide or teardown', async () => {
  const { EventSource, frames, open, timers, tick, receive, document, listeners } = app()
  const stream = new EventSource('api/events')
  const views = []
  stream.addEventListener('view', event => views.push(JSON.parse(event.data).revision))
  let failures = 0
  stream.onerror = () => failures++
  await open()
  tick(0)
  assert.equal(timers.size, 1)
  assert.equal(frames.at(-1).params.arguments.path, 'api/state')
  receive(json(frames.at(-1).id, { connection: { stage: 'idle' }, revision: 1 }))
  await flush()
  tick(1500)
  receive(json(frames.at(-1).id, { connection: { stage: 'connected' }, revision: 2,
    hasPreview: true, view: { previewVisible: true, privacyPaused: false } }))
  await flush()
  tick(100)
  const stale = frames.at(-1)
  document.hidden = true
  listeners.visibilitychange()
  assert.equal(frames.at(-1).method, 'notifications/cancelled')
  assert.equal(frames.at(-1).params.requestId, stale.id)
  receive(json(stale.id, { connection: { stage: 'connected' }, revision: 3 }))
  await flush()
  assert.equal(timers.size, 0)
  assert.deepEqual(views, [1, 2])
  assert.equal(failures, 0)
  document.hidden = false
  listeners.visibilitychange()
  tick(0)
  const last = frames.at(-1)
  receive({ id: 'bye', method: 'ui/resource-teardown', params: {} })
  assert.deepEqual(frames.at(-2).params.arguments, { token: 'session', method: 'POST', path: 'api/sidebar-close', body: '{}' })
  assert.deepEqual(frames.at(-1).result, {})
  assert.equal(frames.at(-1).id, 'bye')
  receive(json(last.id, { connection: { stage: 'connected' }, revision: 4 }))
  await flush()
  assert.equal(failures, 1)
  assert.deepEqual(views, [1, 2])
  assert.equal(timers.size, 0)
})

test('sidebar aborts and times out writes without retransmitting, and discards delayed results', async () => {
  const { frames, receive, open, fetch, timers, tick } = app()
  await open()
  const control = new AbortController()
  const pending = fetch('api/action', { ...post({ action: 'steerStop' }), signal: control.signal })
  const call = frames.at(-1)
  control.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  receive(json(call.id, {}))
  const next = fetch('api/stop', post({}))
  tick(240000)
  await assert.rejects(next)
  assert.equal(timers.size, 0)
  assert.deepEqual(frames.slice(2).map(f => f.method),
    ['tools/call', 'notifications/cancelled', 'tools/call', 'notifications/cancelled'])
})

test('a revoked sidebar clears the shared panel preview and stops polling', async () => {
  const { document, EventSource, fetch, frames, open, tick, receive, timers } = app()
  const nodes = new Map(), revoked = []
  class Element {
    dataset = {}
    parentElement = { after() {} }
    prepend() {}
    value = ''
    addEventListener() {}
    setAttribute() {}
    removeAttribute(key) { delete this[key] }
    querySelectorAll() { return [] }
  }
  document.getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, new Element())
    return nodes.get(id)
  }
  document.querySelectorAll = () => []
  document.documentElement = { dataset: { codexSidebar: '' }, hasAttribute: () => true }
  const panel = await readFile(new URL('../web/panel.mjs', import.meta.url), 'utf8')
  runInNewContext(panel + `
    connected = true
    latest = { connection: { stage: 'connected' }, view: { previewVisible: true, rtmp: 'streaming' } }
    preview.hidden = false
    preview.src = activeObjectUrl = 'blob:fixture'
  `, { document, EventSource, fetch, URL: { revokeObjectURL(url) { revoked.push(url) } } })
  await open()
  tick(0)
  receive(reply(frames.at(-1).id, { status: 403 }))
  await flush()
  assert.deepEqual(revoked, ['blob:fixture'])
  assert.equal(nodes.get('preview').src, undefined)
  assert.equal(nodes.get('preview').hidden, true)
  assert.match(nodes.get('notice').textContent, /重新打开侧栏/)
  assert.equal(timers.size, 0)
})

test('a missing grant or unsupported protocol leaves the sidebar closed with a local recovery hint', async () => {
  for (const version of [protocolVersion, 'unsupported']) {
    const { frames, receive, fetch, timers, tick, notice } = app()
    receive({ id: frames[0].id, result: { protocolVersion: version } })
    await flush()
    if (version === protocolVersion) tick(15000)
    receive(grant('expired'))
    await assert.rejects(fetch('api/state'))
    assert.match(notice.textContent, /重新打开侧栏/)
    assert.equal(timers.size, 0)
    assert.ok(frames.every(f => f.method !== 'tools/call'))
  }
})
