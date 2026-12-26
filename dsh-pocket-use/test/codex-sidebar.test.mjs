import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPocketConsole } from '../lib/console.js'
import { buildId } from '../lib/release.js'
import { parseMcpCliArgs, startPocketUseMcp } from '../bin/pocket-use-mcp.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const image = Uint8Array.of(255, 216, 3, 255, 217)

async function setup(t, overrides = {}) {
  const starts = [], stops = [], pauses = [], unexpected = []
  const forbid = () => { unexpected.push(true); throw Error('Forbidden during sidebar test') }
  const frames = new Set()
  let counter = 0
  const frame = () => {
    for (const callback of frames) callback({ ptsMs: ++counter, jpeg: image, lumaGrid: new Uint8Array(144) })
  }
  const io = {
    defaultHelper: () => '/fixture/worker', interfaces: () => [], usbInterfaces: () => [],
    listen: forbid, discover: forbid, launch: forbid, wifiNetworks: forbid,
    createDebugLeaseStore: forbid, createLocalAvBridge: forbid,
    async openWebcam(_, profile) {
      starts.push(profile)
      setImmediate(frame)
      return {
        info: { width: 1280, height: 720, fps: 30, audio: false, controls: [] },
        onFrame(fn) { frames.add(fn); return () => frames.delete(fn) },
        onCameraPcm: () => () => {}, onClose: () => () => {},
        async setPrivacyPaused(value) { pauses.push(value) },
        async stop() { stops.push(true) },
      }
    },
    ...overrides,
  }
  const runtime = await startPocketUseMcp({ codexSidebar: true }, {
    log() {}, openBrowser: forbid,
    createConsole: (host, options) => createPocketConsole(host, options, io),
  })
  t.after(async () => {
    await runtime.close()
    assert.deepEqual(unexpected, [])
    assert.equal(frames.size, 0)
    assert.equal(stops.length, starts.length)
  })
  let serial = 0
  const rpc = (method, params) => runtime.server.handleMessage({ jsonrpc: '2.0', id: ++serial, method, params })
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result
  const open = async () => {
    const result = await call('pocket_console')
    const token = result._meta.pocketUseSidebar.token
    assert.match(token, /^[A-Za-z0-9_-]{43}$/)
    assert.ok(!JSON.stringify(result.content).includes(token))
    assert.doesNotMatch(JSON.stringify(result.content), /127\.0\.0\.1|https?:|url/)
    return token
  }
  const api = async (token, path, data, extra) => {
    const reply = await call('pocket_panel_request', {
      token, method: data === undefined ? 'GET' : 'POST', path: 'api/' + path,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }), ...extra,
    })
    assert.deepEqual(reply.content, [])
    assert.equal(reply.structuredContent, undefined)
    return reply._meta.pocketUseResponse
  }
  const state = async token => JSON.parse((await api(token, 'state')).body)
  return { runtime, starts, stops, pauses, frame, rpc, call, open, api, state }
}

test('Codex opts in to one versioned thread resource without changing ordinary MCP launches', async t => {
  assert.equal(parseMcpCliArgs(['--codex-sidebar']).codexSidebar, true)
  for (const args of [['--no-console'], ['--open'], ['--console-state-file', '/fixture/url']]) {
    assert.throws(() => parseMcpCliArgs(['--codex-sidebar', ...args]))
  }
  const { rpc, runtime, starts } = await setup(t)
  assert.equal(runtime.consoleUrl, null)
  assert.deepEqual((await rpc('initialize')).result.capabilities.resources, { listChanged: false })
  const tools = (await rpc('tools/list')).result.tools
  assert.equal(tools.length, 17)
  const entry = tools.find(t => t.name === 'pocket_console')
  assert.equal(entry.title, 'PocketUse')
  assert.deepEqual(entry._meta['openai/ui'].entrypoints, [{ type: 'thread' }])
  assert.deepEqual(tools.find(t => t.name === 'pocket_panel_request')._meta.ui.visibility, ['app'])
  const uri = entry._meta.ui.resourceUri
  assert.equal(uri, 'ui://pocket-use/panel-' + buildId + '.html')
  assert.equal((await rpc('resources/list')).result.resources[0].uri, uri)
  assert.deepEqual((await rpc('resources/templates/list')).result.resourceTemplates, [])
  assert.equal((await rpc('resources/read', { uri: uri + '?q' })).error.code, -32002)
  const [resource] = (await rpc('resources/read', { uri })).result.contents
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app')
  assert.deepEqual(resource._meta.ui.csp, { connectDomains: [], resourceDomains: [] })
  assert.match(resource.text, /<html data-codex-sidebar /)
  assert.match(resource.text, /id="webcam-option"/)
  assert.doesNotMatch(resource.text, /<script[^>]+src=|<link[^>]+stylesheet|\/p\/[a-f0-9]{16,}/)
  const [script] = [...resource.text.matchAll(/<script type="module">([\s\S]+?)<\/script>/g)]
  assert.match(script[1], /ui\/initialize/)
  assert.doesNotThrow(() => new Function(script[1]))
  assert.deepEqual(starts, [])
})

test('sidebar grants are opaque, instance-bound, revocable and limited to known panel requests', async t => {
  const { runtime, open, api, state, starts } = await setup(t)
  const token = await open()
  const other = await setup(t)
  assert.equal((await other.api(token, 'state')).status, 403)
  assert.equal((await api('', 'state')).status, 403)
  for (const path of ['debug-access', 'local-stream', 'events', '../api/state', 'preview?x', 'state#x', 'connect']) {
    assert.equal((await api(token, path)).status, 400)
  }
  for (const path of ['debug-access', 'local-stream', 'state', 'preview']) {
    assert.equal((await api(token, path, {})).status, 400)
  }
  assert.equal((await api(token, 'connect', { password: 'fixture' })).status, 400)
  for (const body of ['null', '[]', '{', 'x'.repeat(2049)]) {
    assert.equal((await api(token, 'connect', {}, { body })).status, 400)
  }
  assert.equal((await api(token, 'state', undefined, { origin: 'fixture' })).status, 400)
  runtime.host.panel.setLocalStream({ enabled: true, mjpegUrl: 'private-stream' })
  const view = await state(token)
  assert.equal(view.connection.capabilities.debugAccess, false)
  assert.equal(view.localStream, undefined)
  assert.equal(view.debugAccess, undefined)
  assert.deepEqual(starts, [])
  assert.equal((await api(token, 'sidebar-close', {})).status, 204)
  assert.equal((await api(token, 'state')).status, 403)
  const last = await open()
  runtime.server.cancelAll()
  assert.equal((await api(last, 'state')).status, 403)
})

test('Codex defers saved network access until a wireless action and never opens the local stream or debug service', async t => {
  let lookups = 0
  const { open, api, state } = await setup(t, {
    createSavedWifiStore: () => ({
      async loadMeta() { lookups++; return { ssid: 'fixture', hasPassword: true, savedAt: '2026-01-01T00:00:00Z' } },
      readPassword() { throw Error('Not expected') },
    }),
    wifiNetworks: async () => [],
  })
  const token = await open()
  assert.equal((await state(token)).savedWifi, null)
  assert.equal(lookups, 0)
  await Promise.all([api(token, 'wifi-networks'), api(token, 'wifi-networks')])
  assert.equal(lookups, 1)
  assert.equal((await state(token)).savedWifi.ssid, 'fixture')
})

test('an in-flight sidebar scan can be stopped when normal tool capacity is exhausted', async t => {
  let release, entered, cancelled = false
  const pending = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { entered = resolve })
  const { open, api, state } = await setup(t, {
    discover: async (_, signal) => {
      entered()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      cancelled = true
      return []
    },
    wifiNetworks: async () => { await pending; return [] },
  })
  const token = await open()
  const scan = api(token, 'scan', { generation: (await state(token)).connection.generation })
  await ready
  const requests = Array.from({ length: 7 }, () => api(token, 'wifi-networks'))
  try {
    assert.equal((await api(token, 'stop', {})).status, 204)
    assert.equal(cancelled, true)
  } finally {
    release()
    await Promise.all([...requests, scan])
  }
})

test('MCP and the sidebar share a mock Webcam, frame identities, privacy and owner teardown', async t => {
  const { open, api, state, starts, stops, call, frame, pauses } = await setup(t)
  const owner = await open()
  const view = await state(owner)
  assert.equal(view.connection.capabilities.usbWebcam, true)
  assert.equal((await api(owner, 'connect', { generation: view.connection.generation,
    networkMode: 'usb_webcam', resolution: '720p', fps: 30, webcamAudio: false })).status, 204)
  assert.deepEqual(starts, [{ resolution: '720p', fps: 30, audio: false }])
  const live = await state(owner)
  assert.equal(live.connection.stage, 'connected')
  assert.equal(JSON.parse((await call('pocket_console')).content[0].text).connected, true)
  assert.match((await call('pocket_status')).content[0].text, /usb_webcam/)
  const guest = await open()
  assert.equal((await api(guest, 'sidebar-close', {})).status, 204)
  assert.equal(stops.length, 0)
  frame()
  const jpeg = await api(owner, 'preview')
  assert.equal(jpeg.type, 'image/jpeg')
  assert.equal(jpeg.body, Buffer.from(image).toString('base64'))
  assert.equal(jpeg.base64, true)
  assert.equal(jpeg.headers['x-pocket-use-preview-epoch'], String(live.epoch))
  assert.equal(jpeg.headers['x-pocket-use-preview-generation'], String(live.previewGeneration))
  assert.ok(Number(jpeg.headers['x-pocket-use-preview-version']) > 0)
  assert.equal((await api(owner, 'device-control', { epoch: live.epoch, scope: 'privacy', paused: true })).status, 200)
  assert.deepEqual(pauses, [true])
  assert.equal((await api(owner, 'preview')).status, 404)
  assert.equal((await state(owner)).view.privacyPaused, true)
  // Unmounting the initiating thread's sidebar after reaching 'connected' must preserve the shared live session.
  assert.equal((await api(owner, 'sidebar-close', {})).status, 204)
  await tick()
  assert.equal(stops.length, 0)
  const nextThread = await open()
  assert.equal((await state(nextThread)).connection.stage, 'connected')
  assert.equal((await api(nextThread, 'stop', {})).status, 204)
  assert.equal(stops.length, 1)
  assert.equal((await state(nextThread)).connection.stage, 'idle')
})

test('an in-flight sidebar scan survives 16+ guest thread opens and stops only when its owning tab closes mid-scan', async t => {
  let entered, scanAborted = false
  const ready = new Promise(resolve => { entered = resolve })
  const { open, api, state } = await setup(t, {
    discover: async (_, signal) => {
      entered()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      scanAborted = true
      return []
    },
  })
  const owner = await open()
  const scan = api(owner, 'scan', { generation: (await state(owner)).connection.generation })
  await ready
  // Opening 18 guest thread panels must evict non-owning tabs rather than aborting the active scan owner.
  const guests = []
  for (let i = 0; i < 18; i++) guests.push(await open())
  assert.equal(scanAborted, false)
  assert.equal((await state(guests.at(-1))).connection.stage, 'scanning')
  // Closing the owning tab while still scanning aborts the abandoned scan cleanly.
  assert.equal((await api(owner, 'sidebar-close', {})).status, 204)
  await scan
  assert.equal(scanAborted, true)
  assert.equal((await state(guests.at(-1))).connection.stage, 'idle')
})
