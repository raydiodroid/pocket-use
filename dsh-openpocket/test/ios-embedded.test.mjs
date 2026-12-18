import test from 'node:test'
import assert from 'node:assert/strict'
import { privateInterfaces } from '../native/apple-console.mjs'
import { embeddedNativeReceiver, hasEmbeddedIosBridge, linkedOpenPocketBinding } from '../native/apple-bridge.mjs'
import { bindPocketCommands } from '../lib/pocket-command.js'
import { consoleSupport } from '../lib/platform.js'
import { createPocketPanel } from '../lib/ui-server.js'

test('privateInterfaces prepends iOS lazy Personal Hotspot 172.20.10.1 when embedded iOS bridge is active', () => {
  const emptyHotspot = {
    en0: [{ address: '192.168.1.25', family: 'IPv4', internal: false }],
    pdp_ip0: [{ address: '100.64.10.9', family: 'IPv4', internal: false }],
  }
  const iosRows = privateInterfaces(emptyHotspot, true)
  assert.deepEqual(iosRows, [
    { name: 'bridge100', address: '172.20.10.1' },
    { name: 'en0', address: '192.168.1.25' },
  ])

  const activeHotspot = {
    bridge100: [{ address: '172.20.10.1', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.25', family: 'IPv4', internal: false }],
  }
  assert.deepEqual(privateInterfaces(activeHotspot, true), [
    { name: 'bridge100', address: '172.20.10.1' },
    { name: 'en0', address: '192.168.1.25' },
  ])
  assert.deepEqual(privateInterfaces(emptyHotspot, false), [
    { name: 'en0', address: '192.168.1.25' },
  ])
})

test('embeddedNativeReceiver confirms dynamically admitted hotspot RTMP peer on sta.open', async () => {
  const listeners = new Set()
  const calls = []
  const port = {
    epoch: 'ep-ios-1',
    now: () => 1000,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    onClose() { return () => {} },
    close() {},
    async request(method, args) {
      calls.push({ method, args })
      return true
    },
  }
  let confirmedPeer = null
  const wrapped = embeddedNativeReceiver(port, {
    enable: true,
    deviceId: '11111111-2222-3333-4444-555555555555',
    localAddress: '172.20.10.1',
    confirmPublisher: async (peer) => {
      confirmedPeer = peer
      return true
    },
  })
  const observed = []
  wrapped.onEvent(e => observed.push(e))

  // Before RTMP publish, sta.open without configured publisher is rejected.
  await assert.rejects(wrapped.request('sta.open', {}, AbortSignal.timeout(1000)), /publisher unavailable/)

  for (const fn of listeners) {
    fn({ epoch: 'ep-ios-1', atMs: 900, name: 'lifecycle', data: { type: 'rtmpPhase', phase: 'published', peer: '172.20.10.4' } })
  }
  assert.equal(observed.length, 1)
  await wrapped.request('sta.open', {}, AbortSignal.timeout(1000))
  assert.equal(confirmedPeer, '172.20.10.4')
  assert.deepEqual(calls, [{ method: 'sta.open', args: { peer: '172.20.10.4' } }])
})

test('linkedOpenPocketBinding detects valid linked N-API module and ignores missing binding', () => {
  assert.equal(hasEmbeddedIosBridge(() => { throw new Error('No such module') }), false)
  const fake = { openDiscoverBinding() {}, openDeviceBinding() {} }
  assert.equal(linkedOpenPocketBinding(name => name === 'openpocket_native' ? fake : null), fake)
  assert.equal(hasEmbeddedIosBridge(name => name === 'openpocket_native' ? fake : null), true)
})

test('bindPocketCommands registers sidebar RPC routes and /pocket command on platform ios without invoking osascript', async () => {
  const fetchRoutes = new Map()
  const commands = new Map()
  const panelUrl = 'http://127.0.0.1:43123/p/' + 'a'.repeat(64) + '/'
  let browserOpened = false
  const agent = { id: 'sess-ios-1', model: { current: () => ({ capabilities: { input: ['text', 'image'] } }) } }
  const ctx = {
    get(key) {
      if (key === 'agents') return { get: id => (id === agent.id ? agent : undefined) }
      return undefined
    },
    connection: {
      fetch: {
        register(spec) {
          fetchRoutes.set(spec.path, spec)
          return async () => { fetchRoutes.delete(spec.path) }
        },
      },
    },
    commands: {
      register(spec) {
        commands.set(spec.name, spec.handler)
      },
    },
  }
  const fakeHost = {
    getSessionScope: () => 'shared',
    activeSessionId: () => undefined,
    panel: { handleLoopback: async () => new Response('ok') },
  }
  const binding = bindPocketCommands(ctx, fakeHost, { helperPath: '/embedded/openpocket-ios' }, {
    support: consoleSupport('ios'),
    listen: async () => ({ url: panelUrl, close: async () => {} }),
    open: async () => { browserOpened = true },
  })
  try {
    assert.ok(fetchRoutes.has('/api/openpocket/start'))
    assert.ok(fetchRoutes.has('/api/openpocket/watch'))
    assert.ok(fetchRoutes.has('/api/openpocket/release'))
    assert.ok(commands.has('pocket'))

    const rpcId = '11111111-2222-4333-8444-555555555555'
    const body = JSON.stringify({
      type: 'client-request',
      rpcId,
      method: 'openpocket/start',
      payload: { sessionId: 'sess-ios-1' },
    })
    const res = await fetchRoutes.get('/api/openpocket/start').fetch(
      new Request('http://127.0.0.1/api/openpocket/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
        body,
      }),
    )
    assert.equal(res.status, 200)
    const envelope = await res.json()
    assert.equal(envelope.result.ok, true)
    assert.equal(envelope.result.value.action, 'open')
    assert.equal(envelope.result.value.url, panelUrl)

    const cmdReply = await commands.get('pocket')({ agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(cmdReply.kind, 'success')
    assert.equal(browserOpened, false)
  } finally {
    await binding.dispose()
  }
})

test('panel /api/wifi-networks reports iOS capability headers when keychain and auto-wifi are unavailable', async () => {
  const panel = createPocketPanel()
  panel.bindConnection({
    interfaces: async () => [{ name: 'bridge100', address: '172.20.10.1' }],
    wifiNetworks: async () => ({
      networks: [],
      security: 'unknown',
      currentHidden: false,
      keychainAvailable: false,
      autoWifiAvailable: false,
    }),
    scan: async () => [],
    connect: async () => {},
    stop: async () => {},
  })
  const res = await panel.handleLoopback(new Request('http://127.0.0.1:41234/api/wifi-networks', {
    method: 'GET',
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('X-OpenPocket-Keychain-Available'), '0')
  assert.equal(res.headers.get('X-OpenPocket-Auto-Wifi-Available'), '0')
  assert.deepEqual(await res.json(), [])
})
