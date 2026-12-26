import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiagnosticLog } from '../lib/diagnostic-log.js'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { createLivestream } from '../lib/livestream.js'
import { createPocketHost } from '../lib/host.js'
import { mockBridge } from '../lib/mock.js'
import { socketPeer } from './fixtures/sta-peer.mjs'
import { createPocketConsole } from '../lib/console.js'
import { listenPocketPanel } from '../lib/ui-server.js'
import { createDebugLeaseStore, createDiagnosticFileSink, defaultSavedWifiDir, wifiPassword } from '../native/apple-console.mjs'
import { fakeSavedWifiStore } from './fixtures/saved-wifi.mjs'

const origin = 'http://127.0.0.1:41234'
const deviceId = '00000000-0000-4000-8000-000000000042'

test('diagnostic ring buffer strips secret keys/values and caps history cleanly', () => {
  const log = createDiagnosticLog({ version: '0.0.1', buildTag: 'test-build', pid: 4321, startedAt: '2026-12-03T18:00:00.000Z', helperReady: true })
  log.record('info', 'wifi', 'connect.start', {
    ssid: 'My Private Hotspot',
    password: 'super-secret-password',
    token: 'abcdef0123456789abcdef0123456789',
    useKeychainPassword: true,
    note: 'Bearer supersecret',
    panelPath: 'http://127.0.0.1:9999/p/' + 'a'.repeat(64) + '/',
    reason: 'http://127.0.0.1:9999/d/' + 'b'.repeat(64) + '/',
    ssidBytes: 18,
    pwdBytes: 21,
    pwdSource: 'manual',
    ok: true,
  })
  const snap = log.snapshot()
  assert.equal(snap.count, 1)
  assert.deepEqual(snap.entries[0].fields, { pwdSource: 'manual', ok: true })
  for (const forbidden of ['My Private Hotspot', 'super-secret-password', 'abcdef0123456789', 'useKeychainPassword', 'Bearer', '/p/aaa', '/d/bbb']) {
    assert.equal(snap.text.includes(forbidden), false)
  }
  assert.match(snap.text, /v0\.0\.1 \| build=test-build \| pid=4321/)
  for (let i = 0; i < 300; i++) log.record('info', 'duml', 'ping', { n: i })
  assert.equal(log.snapshot().count, 250)
  log.clear()
  assert.equal(log.snapshot().count, 0)
})

test('livestream hides 07/47 credential lengths but preserves status, retry decision and DUML coords', async () => {
  const log = createDiagnosticLog()
  let notify
  const link = {
    async subscribeNotifications(cb) { notify = cb; return () => { notify = undefined } },
    async armNotifications() {},
    async writeFFF5(bytes) {
      const f = decodeDuml(bytes)
      const sendReply = (payload, opts = {}) => notify('FFF5', encodeDuml({
        sender: opts.sender ?? f.receiver, receiver: 2, seq: opts.seq ?? f.seq,
        flags: opts.flags ?? 0xc0, cmdSet: opts.cmdSet ?? f.cmdSet, cmdId: opts.cmdId ?? f.cmdId,
        payload: Uint8Array.from(payload),
      }))
      if (f.cmdId === 0x45) sendReply([0, 1])
      else if (f.cmdId === 0xe1) sendReply([0])
      else if (f.cmdId === 0x47) {
        // Emit an unrelated DUML push before rejecting so seenCoords captures it even on status failure.
        sendReply([0x99], { sender: 8, cmdSet: 2, cmdId: 0x80, flags: 0x00, seq: 1 })
        sendReply(f.seq === 0x8c01 ? [1, 5] : [1, 9])
      }
    },
  }
  const stream = createLivestream(link, undefined, { pause: async () => {}, trace: e => log.trace(e) })
  const secretSsid = 'PrivateHotspotName'
  const secretPass = 'TopSecretPass123!'
  await assert.rejects(
    stream.start({ receiver: '172.20.10.5', ssid: secretSsid, password: secretPass, resolution: '480p' },
      { execute: true, confirmRisk: true }, new AbortController().signal),
    err => err.code === 'WIFI_JOIN' && err.detail.status === 1 && err.detail.substatus === 9,
  )
  const snap = log.snapshot()
  assert.equal(snap.text.includes(secretSsid), false)
  assert.equal(snap.text.includes(secretPass), false)
  const joinTx = snap.entries.filter(e => e.event === 'duml.tx' && e.fields?.cmd === '07/47')
  assert.equal(joinTx.length, 2)
  for (const key of ['ssidBytes','pwdBytes','frameBytes','payloadBytes']) assert.equal(joinTx[0].fields?.[key], undefined)
  const retry = snap.entries.find(e => e.event === 'wifi.retry')
  assert.equal(retry?.fields?.willRetry, true)
  assert.equal(retry?.fields?.status, '0x01')
  assert.equal(retry?.fields?.substatus, '0x05')
  const rxFail = snap.entries.filter(e => e.event === 'duml.rx' && e.fields?.cmd === '07/47')
  assert.equal(rxFail.length, 2)
  assert.equal(rxFail[0].fields?.statusHex, '0x01 0x05')
  assert.match(String(rxFail[0].fields?.seenCoords), /08:02\/80:00:1/)
})

test('panel /api/diagnostics enforces loopback origin guards, exposes runtime metadata, and records Keychain exit codes safely', async t => {
  const host = createPocketHost({})
  const panel = host.panel
  let recordedOutcome
  const consolePanel = await createPocketConsole(host, { sessionId: 'diag-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    runtimeInfo: async () => ({ version: '0.0.1', buildTag: '2026-12-03T18:15:00Z', pid: 9999, startedAt: '2026-12-03T18:15:00.000Z', helperReady: true }),
    interfaces: () => [{ name: 'en0', address: '172.20.10.5' }],
    wifiNetworks: async () => ({ networks: [{ ssid: 'SavedNet', current: false, saved: true }], security: 'wpa2', currentHidden: true }),
    wifiPassword: (ssid, signal, opts) => wifiPassword(ssid, signal, {
      platform: 'darwin',
      onOutcome: info => { recordedOutcome = info; opts?.onOutcome?.(info) },
      async run() { throw Object.assign(Error('security find-generic-password secret'), { code: 44, stdout: Buffer.from('sec'), stderr: Buffer.from('err') }) },
    }),
    discover: async () => [{ id: deviceId, name: 'OsmoPocket3', rssi: -45 }],
    launch: async () => { throw Error('should not launch') },
    listen: async () => ({ url: origin, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })

  // Non-local requests cannot access /api/diagnostics or see diagnostics meta in /api/state.
  assert.equal((await panel.handle(new Request(origin + '/api/diagnostics'))).status, 403)
  const publicState = await (await panel.handle(new Request(origin + '/api/state'))).json()
  assert.equal(publicState.diagnostics, undefined)

  // Local requests get runtime metadata in /api/state and full text in /api/diagnostics.
  const localState = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  assert.equal(localState.diagnostics.runtime.pid, 9999)
  assert.equal(localState.diagnostics.runtime.buildTag, '2026-12-03T18:15:00Z')

  // Trigger wifi-networks, scan, and a failing keychain lookup.
  await panel.handleLoopback(new Request(origin + '/api/wifi-networks'))
  const scanRes = await panel.handleLoopback(new Request(origin + '/api/scan', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ generation: localState.connection.generation }),
  }))
  const scanned = await scanRes.json()
  const connectRes = await panel.handleLoopback(new Request(origin + '/api/connect', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({
      generation: scanned.generation, scanGeneration: scanned.scanGeneration, deviceId,
      localAddress: '172.20.10.5', ssid: 'MyHiddenHotspot', password: '', useKeychainPassword: true,
      resolution: '480p', controlRoute: 'ble', requireNewPairing: false,
    }),
  }))
  assert.equal(connectRes.status, 503)
  assert.equal(recordedOutcome?.exitCode, 44)

  const diagRes = await panel.handleLoopback(new Request(origin + '/api/diagnostics'))
  assert.equal(diagRes.status, 200)
  const diag = await diagRes.json()
  assert.equal(diag.text.includes('MyHiddenHotspot'), false)
  assert.equal(diag.text.includes('/usr/bin/security'), false)
  assert.equal(diag.text.includes('useKeychainPassword'), false)
  assert.ok(diag.entries.some(e => e.event === 'wifi.picker' && e.fields?.security === 'wpa2' && e.fields?.currentHidden === true))
  assert.ok(diag.entries.some(e => e.event === 'keychain.lookup' && e.fields?.exitCode === 44 && e.fields?.ok === false))

  // Cross-origin POST clear is rejected; same-origin clears entries.
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/diagnostics/clear', {
    method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' }, body: '{}',
  }))).status, 403)
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/diagnostics/clear', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' }, body: '{}',
  }))).status, 204)
  const afterClear = await (await panel.handleLoopback(new Request(origin + '/api/diagnostics'))).json()
  assert.equal(afterClear.count, 0)
})

test('diagnostic JSONL file sink writes sanitized lines with 0600 permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-diag-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = createDiagnosticLog({ version: '0.0.1', buildTag: 'file-test', pid: 1234 })
  const off = log.onRecord(createDiagnosticFileSink(dir))
  t.after(off)
  log.record('info', 'wifi', 'connect.start', { ssid: 'secret-ssid', ssidBytes: 11, pwdSource: 'manual' })
  await new Promise(resolve => setTimeout(resolve, 60))
  const filePath = join(dir, 'openpocket-diag.jsonl')
  const info = await stat(filePath)
  assert.equal(info.mode & 0o777, 0o600)
  const content = await readFile(filePath, 'utf8')
  assert.equal(content.includes('secret-ssid'), false)
  assert.doesNotMatch(content, /ssidBytes/)
  log.record('info', 'wifi', 'pending.before.clear')
  await log.clear()
  await new Promise(resolve => setTimeout(resolve, 60))
  await assert.rejects(stat(filePath), {code: 'ENOENT'})
  assert.equal(log.snapshot().count, 0)
})

test('AP networkMode skips 07/47 completely, rejects credentials, and logs wifi.skip_ap', async t => {
  const log = createDiagnosticLog()
  const cmds = []
  let notify
  const link = {
    async subscribeNotifications(cb) { notify = cb; return () => { notify = undefined } },
    async armNotifications() {},
    async writeFFF5(bytes) {
      const f = decodeDuml(bytes)
      cmds.push(f.cmdId)
      const reply = payload => notify('FFF5', encodeDuml({
        sender: f.receiver, receiver: 2, seq: f.seq, flags: 0xc0, cmdSet: f.cmdSet, cmdId: f.cmdId,
        payload: Uint8Array.from(payload),
      }))
      if (f.cmdId === 0x45) reply([0, 1])
      else if ([0xe1, 0x78, 0x8e].includes(f.cmdId)) reply([0])
    },
  }
  const stream = createLivestream(link, undefined, { pause: async () => {}, trace: e => log.trace(e) })
  await stream.start({ receiver: '192.168.2.50', networkMode: 'ap', ssid: '', password: '', resolution: '480p' },
    { execute: true, confirmRisk: true }, new AbortController().signal)
  assert.equal(stream.state, 'streaming')
  assert.equal(cmds.includes(0x47), false)
  assert.ok(cmds.includes(0xe1) && cmds.includes(0x78) && cmds.includes(0x8e))
  assert.ok(log.snapshot().entries.some(e => e.event === 'wifi.skip_ap' && e.fields?.networkMode === 'ap'))

  const host = createPocketHost({})
  const panel = host.panel
  const consolePanel = await createPocketConsole(host, { sessionId: 'ap-mode-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    interfaces: () => [{ name: 'en0', address: '192.168.2.50' }],
    wifiNetworks: async () => [],
    discover: async () => [{ id: deviceId, name: 'OsmoPocket3', rssi: -40 }],
    launch: async () => { throw Error('should not launch on invalid AP input') },
    listen: async () => ({ url: origin, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })
  const state = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  const scanned = await (await panel.handleLoopback(new Request(origin + '/api/scan', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ generation: state.connection.generation }),
  }))).json()
  for (const bad of [
    { networkMode: 'ap', ssid: 'not-allowed', password: '' },
    { networkMode: 'ap', ssid: '', password: 'secret' },
    { networkMode: 'ap', ssid: '', password: '', useKeychainPassword: true },
  ]) {
    const res = await panel.handleLoopback(new Request(origin + '/api/connect', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
      body: JSON.stringify({
        generation: scanned.generation, scanGeneration: scanned.scanGeneration, deviceId,
        localAddress: '192.168.2.50', resolution: '480p', controlRoute: 'ble', requireNewPairing: false, ...bad,
      }),
    }))
    assert.equal(res.status, 400)
  }
})

test('AP autoSwitchWifi reads 07/07 & 07/0E over BLE, joins Mac Wi-Fi, updates receiver IP, and restores on failure without leaking secrets', async t => {
  const secretApSsid = 'OsmoPocket3-TEST99'
  const secretApPass = 'CameraSecret9876'
  const host = createPocketHost({})
  const panel = host.panel
  const launchedAddresses = []
  const restored = []
  let startReceiver = null
  host.startOnBridge = async device => {
    startReceiver = device.receiver
    throw new Error('simulated downstream failure')
  }
  const consolePanel = await createPocketConsole(host, { sessionId: 'ap-autoswitch-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    interfaces: () => [{ name: 'en0', address: '10.10.1.5' }],
    wifiNetworks: async () => [],
    discover: async () => [{ id: deviceId, name: 'OsmoPocket3', rssi: -38 }],
    joinCameraWifi: async (_helper, ssid, password, _signal, {onPrepared}) => {
      assert.equal(ssid, secretApSsid)
      assert.equal(password, secretApPass)
      onPrepared({ cameraSsid:ssid, restoreSsid:'Original', interface:'en0' })
      return { localAddress: '192.168.2.42', interface: 'en0', method: 'corewlan', joinMs: 420, dhcpMs: 310 }
    },
    restoreMacWifi: async (_helper, opts) => {
      restored.push(opts)
      return { ok: true, method: 'auto-rejoin', ms: 500 }
    },
    launch: async (_path, choice) => {
      launchedAddresses.push(choice.localAddress)
      let notify
      return {
        bridge: {
          ble: {
            async connect() {
              return {
                async subscribeNotifications(cb) { notify = cb; return () => { notify = undefined } },
                async armNotifications() {},
                async writeFFF5(bytes) {
                  const f = decodeDuml(bytes)
                  const reply = payload => notify('FFF5', encodeDuml({
                    sender: f.receiver, receiver: 2, seq: f.seq, flags: 0xc0, cmdSet: f.cmdSet, cmdId: f.cmdId,
                    payload: Uint8Array.from(payload),
                  }))
                  if (f.cmdId === 0x45) reply([0, 1])
                  else if (f.cmdId === 0x48) reply([0])
                  else if (f.cmdId === 0x07) reply([0, secretApSsid.length, ...Buffer.from(secretApSsid)])
                  else if (f.cmdId === 0x0e) reply([0, secretApPass.length, ...Buffer.from(secretApPass)])
                },
                async disconnect() {},
              }
            },
          },
        },
        async close() {},
      }
    },
    listen: async () => ({ url: origin, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })
  const state = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  const scanned = await (await panel.handleLoopback(new Request(origin + '/api/scan', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ generation: state.connection.generation }),
  }))).json()
  const connectRes = await panel.handleLoopback(new Request(origin + '/api/connect', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({
      generation: scanned.generation, scanGeneration: scanned.scanGeneration, deviceId,
      localAddress: '', networkMode: 'ap', autoSwitchWifi: true, restoreSsid: 'HotelWiFi',
      ssid: '', password: '', resolution: '480p', controlRoute: 'ble', requireNewPairing: false,
    }),
  }))
  assert.equal(connectRes.status, 503)
  assert.deepEqual(launchedAddresses, ['192.168.2.2', '192.168.2.42'])
  assert.equal(startReceiver, '192.168.2.42')
  assert.deepEqual(restored, [{ cameraSsid:secretApSsid, restoreSsid:'HotelWiFi', interface:'en0' }])
  const diag = await (await panel.handleLoopback(new Request(origin + '/api/diagnostics'))).json()
  assert.equal(diag.text.includes(secretApSsid), false)
  assert.equal(diag.text.includes(secretApPass), false)
  assert.ok(diag.entries.some(e => e.event === 'ap.creds_ok' && e.fields?.ssidBytes === undefined && e.fields?.pwdBytes === undefined))
  assert.ok(diag.entries.some(e => e.event === 'wifi.switch_ok' && e.fields?.localAddress === undefined))
  assert.ok(diag.entries.some(e => e.event === 'wifi.restore' && e.fields?.ok === true))
})

test('AP direct mode opens UDP:9004, sends 02->28 00/88, receives JPEG, mounts STA gimbal without BLE, and stops cleanly', async t => {
  const peer = socketPeer('PP-101')
  const base = mockBridge()
  const frameListeners = new Set()
  let apOpened = 0, apStopped = 0, bleCalled = 0
  const apBridge = {
    ...base.bridge,
    ble: {
      ...base.bridge.ble,
      async connect() { bleCalled++; throw new Error('BLE must not be called in AP direct mode') },
    },
    ap: {
      async open() {
        apOpened++
        const origSend = peer.socket.send
        const wrappedSocket = {
          ...peer.socket,
          async send(raw, s) {
            await origSend(raw, s)
            const last = peer.sent.at(-1)
            if (last && last.receiver === 0x28 && last.cmdSet === 0x00 && last.cmdId === 0x88) {
              const now = base.bridge.lifecycle.now()
              const f = {
                ptsMs: 100, received: now, captureEarliestMs: now.atMs - 10,
                jpeg: Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), lumaGrid: new Uint8Array(144).fill(80),
              }
              setTimeout(() => { for (const fn of frameListeners) fn(f) }, 5)
            }
          },
        }
        return {
          previewId: 'ap-liveview-1',
          onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn) },
          onCameraPcm() { return () => {} },
          async openStaControl() { return wrappedSocket },
          async stop() { apStopped++; await peer.socket.close() },
        }
      },
    },
  }
  const host = createPocketHost({
    emit() {},
    attachments: { async saveImage({ data }) { return { attachmentId: 'ap-img-1', mediaType: 'image/jpeg', width: 640, height: 360, bytes: data.length } } },
  }, {})
  t.after(async () => { await host.dispose() })
  await host.startOnBridge({
    sessionId: 'ap-direct-session',
    deviceId: '11111111-1111-4111-8111-111111111111',
    receiver: '192.168.2.42',
    networkMode: 'ap',
    ssid: '', password: '',
    resolution: '480p',
    execute: true, confirmRisk: true,
    signal: AbortSignal.timeout(5000),
  }, {
    bridge: apBridge,
    acceptsImages: () => true,
    resolveCredential: async () => new Headers(),
  }, { controlRoute: 'sta', localConsole: true, progress() {}, closed() {} })

  assert.equal(bleCalled, 0)
  assert.equal(apOpened, 1)
  assert.ok(peer.sent.some(f => f.receiver === 0x28 && f.cmdSet === 0x00 && f.cmdId === 0x88))
  const session = host.session('ap-direct-session')
  assert.ok(session)
  const st = session.status()
  assert.equal(st.ble, 'disconnected')
  assert.equal(st.rtmp, 'streaming')
  assert.equal(st.control, 'sta')

  // Feed 04/05 attitude telemetry and execute 04/4C recenter on the same UDP:9004 Datalink session.
  const pose = new Uint8Array(12)
  pose[6] = 0x01 // ctrl byte (motor_ready bit 0x02 intentionally 0 as on Pocket 3 01.07.05.01)
  let poseSeq = 1
  const pushPose = () => peer.sendFrame(encodeDuml({ sender: 4, receiver: 2, seq: poseSeq++, flags: 0x00, cmdSet: 0x04, cmdId: 0x05, payload: pose }), 1)
  base.advance(100)
  pushPose()
  const timer = setInterval(() => { base.advance(80); pushPose() }, 20)
  t.after(() => clearInterval(timer))
  const afterRecenter = await session.recenter('center', AbortSignal.timeout(3000))
  clearInterval(timer)
  assert.equal(afterRecenter.control, 'sta')
  assert.ok(peer.sent.some(f => f.receiver === 0x04 && f.cmdSet === 0x04 && f.cmdId === 0x4c))

  const diag = host.diagnostics.snapshot()
  assert.ok(diag.entries.some(e => e.event === 'ap.open_start'))
  assert.ok(diag.entries.some(e => e.event === 'ap.datalink_ok'))
  assert.ok(diag.entries.some(e => e.event === 'ap.liveview_tx' && e.fields?.cmd === '00/88'))
  assert.ok(diag.entries.some(e => e.event === 'ap.first_video'))
  assert.ok(diag.entries.some(e => e.event === 'session.mounted' && e.fields?.apDirect === true && e.fields?.route === 'sta'))

  assert.equal(await host.stop(), true)
  assert.equal(apStopped, 1)
  assert.equal(peer.closed(), true)
})

test('real loopback debug leases rotate, close existing SSE on revoke or expiry, and preserve the main console', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-debug-lease-'))
  const store = createDebugLeaseStore(dir)
  const host = createPocketHost({})
  const panel = host.panel
  let ttlMs = 60000
  let holdWrite
  let cleared = Promise.resolve()
  const consolePanel = await createPocketConsole(host, { sessionId: 'debug-lease-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    createDebugLeaseStore: () => ({
      ...store,
      async write(data) {
        await store.write(data)
        if (holdWrite) {
          holdWrite.started.resolve(data.url)
          await holdWrite.finish.promise
        }
      },
      clear() { cleared = store.clear(); return cleared },
    }),
    get debugLeaseTtlMs() { return ttlMs },
    interfaces: () => [], discover: async () => [],
    launch: async () => { throw Error('not launched') },
    listen: listenPocketPanel,
  })
  t.after(async () => {
    await consolePanel.close()
    await host.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const mainUrl = consolePanel.url
  const localOrigin = new URL(mainUrl).origin
  const headers = { Origin: localOrigin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' }
  const toggle = (enabled, options = {}, url = mainUrl) => fetch(url + 'api/debug-access', {
    method: 'POST', headers, body: JSON.stringify({ enabled, ...options }),
  })
  const lease = async () => JSON.parse(await readFile(store.filePath, 'utf8'))
  async function events(url) {
    const response = await fetch(url + 'api/events', { signal: t.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    // A revoked HTTP socket can close with EOF or a transport error, depending on buffering.
    const disconnected = reader.closed.then(() => {}, () => {})
    const nextContains = async text => {
      let data = ''
      while (!data.includes(text)) {
        const { done, value } = await reader.read()
        assert.equal(done, false, 'SSE ended before the expected update')
        data += new TextDecoder().decode(value)
      }
    }
    await nextContains('event: view')
    return { disconnected, nextContains }
  }
  async function activeDebugUrl() {
    const enabled = await toggle(true, { ttlMinutes: 15 })
    assert.equal(enabled.status, 200)
    const state = await enabled.json()
    assert.equal(state.enabled, true)
    assert.equal(state.ttlMinutes, 15)
    const data = await lease()
    assert.equal(data.origin, localOrigin)
    assert.equal(data.sessionId, 'debug-lease-test')
    assert.equal(data.expiresAt, state.expiresAt)
    assert.match(new URL(data.url).pathname, /^\/d\/[0-9a-f]{64}\/$/)
    assert.notEqual(data.url, mainUrl)
    assert.equal((await fetch(data.url + 'api/state')).status, 200)
    return data.url
  }
  // The store must reject the main console URL even if it is presented by a local caller.
  for (const url of [mainUrl, 'http://192.168.1.5:41234/d/' + 'a'.repeat(64) + '/']) {
    await assert.rejects(store.write({ url, sessionId: 's', enabledAt: '', expiresAt: '' }))
  }
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  assert.equal((await panel.handle(new Request(localOrigin + '/api/debug-access'))).status, 403)
  assert.equal((await (await panel.handle(new Request(localOrigin + '/api/state'))).json()).debugAccess, undefined)
  assert.equal((await (await fetch(mainUrl + 'api/state')).json()).debugAccess.enabled, false)
  assert.equal((await fetch(mainUrl + 'api/debug-access', {
    method: 'POST', headers: { ...headers, Origin: 'https://unrelated.invalid' }, body: '{"enabled":true}',
  })).status, 403)
  assert.equal((await toggle(true, { ttlMinutes: 999 })).status, 400)

  const mainEvents = await events(mainUrl)
  const first = await activeDebugUrl()
  assert.equal((await stat(store.filePath)).mode & 0o777, 0o600)
  assert.equal((await toggle(true, {}, first)).status, 403)
  assert.equal((await (await fetch(first + 'api/state')).json()).debugAccess, undefined)
  const debugEvents = await Promise.all([events(first), events(first)])
  assert.equal((await toggle(false)).status, 200)
  await Promise.all(debugEvents.map(stream => stream.disconnected))
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  assert.equal((await fetch(first + 'api/events')).status, 404)
  panel.display.update({ ...panel.snapshot(), subtitle: 'main-after-revoke' })
  await mainEvents.nextContains('main-after-revoke')

  ttlMs = 400
  const second = await activeDebugUrl()
  assert.notEqual(second, first)
  assert.equal((await fetch(first + 'api/state')).status, 404)
  const expiring = await events(second)
  await expiring.disconnected
  await cleared
  assert.equal((await fetch(second + 'api/state')).status, 404)
  assert.equal((await (await fetch(mainUrl + 'api/state')).json()).debugAccess.enabled, false)
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  panel.display.update({ ...panel.snapshot(), subtitle: 'main-after-expiry' })
  await mainEvents.nextContains('main-after-expiry')

  ttlMs = 60000
  const third = await activeDebugUrl()
  const rotating = await events(third)
  const fourth = await activeDebugUrl()
  await rotating.disconnected
  assert.equal(new Set([first, second, third, fourth]).size, 4)
  for (const stale of [first, second, third]) assert.equal((await fetch(stale)).status, 404)
  const diag = host.diagnostics.snapshot()
  for (const url of [mainUrl, first, second, third, fourth]) {
    assert.equal(diag.text.includes(new URL(url).pathname.split('/')[2]), false)
  }
  assert.ok(diag.entries.some(e => e.event === 'debug_access.enabled' && e.fields.ttlMinutes === 15))
  assert.ok(diag.entries.some(e => e.event === 'debug_access.expired'))

  // A slow acknowledgement of a lease write cannot reinstate a grant revoked in the meantime.
  holdWrite = { started: Promise.withResolvers(), finish: Promise.withResolvers() }
  const pending = toggle(true)
  const pendingUrl = await holdWrite.started.promise
  assert.equal((await toggle(false)).status, 200)
  holdWrite.finish.resolve()
  assert.equal((await (await pending).json()).enabled, false)
  assert.equal((await fetch(pendingUrl + 'api/state')).status, 404)
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  holdWrite = undefined
  await activeDebugUrl()
  await consolePanel.close()
  await mainEvents.disconnected
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
})

test('opt-in Wi-Fi uses only a system vault, round-trips UTF-8/quotes, reconnects without re-entry, and clears cleanly', async t => {
  assert.ok(defaultSavedWifiDir('win32', { LOCALAPPDATA: 'C:\\Profiles\\demo\\AppData\\Local' }, 'C:\\Profiles\\demo').endsWith('openpocket'))
  assert.ok(defaultSavedWifiDir('linux', { XDG_DATA_HOME: '/tmp/xdg' }, '/fixtures/demo').endsWith('/tmp/xdg/openpocket'))
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-saved-wifi-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = fakeSavedWifiStore(dir)

  // The vault stores both the SSID and password. Neither goes into the plugin directory.
  const trickySsid = '客厅 Wi-Fi "5G"'
  const trickyPass = '密码 "P@ss" 987!'
  const saved = await store.save(trickySsid, trickyPass)
  assert.equal(saved.ssid, trickySsid)
  assert.equal(saved.hasPassword, true)
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  await assert.rejects(stat(store.keyPath), { code: 'ENOENT' })
  await assert.rejects(store.readPassword('different-network'), {code:'WIFI_SAVED_UNAVAILABLE'})
  assert.equal(await store.readPassword(trickySsid), trickyPass)
  await store.clear()
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  await assert.rejects(stat(store.keyPath), { code: 'ENOENT' })
  assert.equal(await store.loadMeta(), null)

  // Full console + panel lifecycle: save on rememberWifi, reuse via useSavedWifi, guard conflicts, clear via /api/saved-wifi.
  const secretSsid = 'StudioWiFi'
  const secretPass = 'TopSecret#2026'
  const receivedPasswords = []
  const host = createPocketHost({})
  const panel = host.panel
  host.startOnBridge = async device => {
    receivedPasswords.push({ ssid: device.ssid, password: device.password })
  }
  const consolePanel = await createPocketConsole(host, { sessionId: 'saved-wifi-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    createSavedWifiStore: () => store,
    interfaces: () => [{ name: 'en0', address: '192.168.2.50' }],
    wifiNetworks: async () => [],
    discover: async () => [{ id: deviceId, name: 'OsmoPocket3', rssi: -42 }],
    launch: async () => ({ bridge: {}, async close() {} }),
    listen: async () => ({ url: `${origin}/p/${'b'.repeat(64)}/`, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })

  // Non-local handle is strictly blocked from /api/saved-wifi and state.savedWifi.
  assert.equal((await panel.handle(new Request(origin + '/api/saved-wifi'))).status, 403)
  const pubState = await (await panel.handle(new Request(origin + '/api/state'))).json()
  assert.equal(pubState.savedWifi, undefined)

  const post = (route, body) => panel.handleLoopback(new Request(origin + '/api/' + route, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify(body),
  }))

  // Scan + first connect with rememberWifi=true
  let st = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  assert.equal(st.savedWifi, null)
  let scan = await (await post('scan', { generation: st.connection.generation })).json()
  // Conflict check: useSavedWifi + non-empty password -> 400
  const conflict = await post('connect', {
    generation: scan.generation, scanGeneration: scan.scanGeneration, deviceId,
    localAddress: '192.168.2.50', ssid: secretSsid, password: 'x', useSavedWifi: true,
    resolution: '480p', controlRoute: 'sta', requireNewPairing: false,
  })
  assert.equal(conflict.status, 400)

  const first = await post('connect', {
    generation: scan.generation, scanGeneration: scan.scanGeneration, deviceId,
    localAddress: '192.168.2.50', ssid: secretSsid, password: secretPass, rememberWifi: true,
    resolution: '480p', controlRoute: 'sta', requireNewPairing: false,
  })
  assert.equal(first.status, 204)
  st = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  assert.equal(st.savedWifi.ssid, secretSsid)
  assert.equal(st.savedWifi.hasPassword, true)
  assert.equal(JSON.stringify(st).includes(secretPass), false)
  assert.equal(host.diagnostics.snapshot().text.includes(secretPass), false)
  assert.equal(host.diagnostics.snapshot().text.includes(secretSsid), false)

  // Stop, rescan, and reconnect with password:'' + useSavedWifi:true!
  assert.equal((await post('stop', {})).status, 204)
  st = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  scan = await (await post('scan', { generation: st.connection.generation })).json()
  const second = await post('connect', {
    generation: scan.generation, scanGeneration: scan.scanGeneration, deviceId,
    localAddress: '192.168.2.50', ssid: secretSsid, password: '', useSavedWifi: true, rememberWifi: true,
    resolution: '480p', controlRoute: 'sta', requireNewPairing: false,
  })
  assert.equal(second.status, 204)
  assert.deepEqual(receivedPasswords, [
    { ssid: secretSsid, password: secretPass },
    { ssid: secretSsid, password: secretPass },
  ])

  // Clearing the saved network also removes the vault item.
  const cleared = await post('saved-wifi', { action: 'clear' })
  assert.equal(cleared.status, 200)
  assert.equal((await cleared.json()).savedWifi, null)
  assert.equal(await store.loadMeta(), null)
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
  await assert.rejects(stat(store.keyPath), { code: 'ENOENT' })
  await assert.rejects(stat(store.reconnectFilePath), { code: 'ENOENT' })
})

test('controlled STA reconnect matches only the single bound deviceKey, blocks Wi-Fi/NIC mismatches, and never stores SSID/password on disk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-reconnect-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = fakeSavedWifiStore(dir)
  const secretSsid = 'DeskRouter-5G'
  const secretPass = 'VaultOnly#2026'
  const spoofedId = '00000000-0000-4000-8000-000000000099'

  let discovered = [{ id: deviceId, name: 'OsmoPocket3', rssi: -45 }]
  let currentWifi = [{ ssid: secretSsid, current: true, saved: true }]
  let ifaces = [{ name: 'en0', address: '192.168.50.10' }]
  let scanCount = 0
  let readPassCount = 0
  const startedDevices = []
  const observedNotices = []

  const origReadPassword = store.readPassword.bind(store)
  store.readPassword = (...args) => { readPassCount++; return origReadPassword(...args) }

  const host = createPocketHost({})
  const panel = host.panel
  host.startOnBridge = async device => {
    startedDevices.push({
      deviceId: device.deviceId, networkMode: device.networkMode,
      ssid: device.ssid, password: device.password, receiver: device.receiver,
      resolution: device.resolution,
    })
    const st = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
    if (st.reconnectNotice) observedNotices.push(st.reconnectNotice)
  }

  const consolePanel = await createPocketConsole(host, { sessionId: 'reconnect-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    createSavedWifiStore: () => store,
    interfaces: () => ifaces,
    wifiNetworks: async () => ({ networks: currentWifi, security: 'wpa2', currentHidden: false }),
    discover: async () => { scanCount++; return discovered },
    launch: async () => ({ bridge: {}, async close() {} }),
    listen: async () => ({ url: `${origin}/p/${'c'.repeat(64)}/`, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })

  const post = (route, body) => panel.handleLoopback(new Request(origin + '/api/' + route, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify(body),
  }))
  const getState = async () => (await panel.handleLoopback(new Request(origin + '/api/state'))).json()

  // Before any remembered STA connection, reconnect fails closed with RECONNECT_UNAVAILABLE.
  let st = await getState()
  assert.equal(st.reconnectProfile, null)
  assert.equal(panel.connectionStatus().reconnectAvailable, false)
  const beforeSave = await post('reconnect', { generation: st.connection.generation })
  assert.equal(beforeSave.status, 503)
  assert.equal((await beforeSave.json()).code, 'RECONNECT_UNAVAILABLE')

  // First manual STA connect with rememberWifi=true saves single non-secret reconnect profile.
  st = await getState()
  const scan = await (await post('scan', { generation: st.connection.generation })).json()
  const first = await post('connect', {
    generation: scan.generation, scanGeneration: scan.scanGeneration, deviceId,
    localAddress: '192.168.50.10', ssid: secretSsid, password: secretPass, rememberWifi: true,
    resolution: '720p', controlRoute: 'sta', requireNewPairing: false,
  })
  assert.equal(first.status, 204)
  const diskText = await readFile(store.reconnectFilePath, 'utf8')
  assert.equal(diskText.includes(secretSsid), false)
  assert.equal(diskText.includes(secretPass), false)
  assert.equal(diskText.includes(deviceId), true)

  st = await getState()
  assert.equal(st.reconnectProfile.deviceName, 'OsmoPocket3')
  assert.equal(st.reconnectProfile.resolution, '720p')
  assert.equal(panel.connectionStatus().reconnectAvailable, true)
  assert.equal((await post('stop', {})).status, 204)

  // 1. Panel one-click reconnect succeeds via STA + OS vault and shows panel notice.
  st = await getState()
  const panelReconnect = await post('reconnect', { generation: st.connection.generation })
  assert.equal(panelReconnect.status, 204)
  assert.equal(startedDevices.at(-1).deviceId, deviceId)
  assert.equal(startedDevices.at(-1).networkMode, 'sta')
  assert.equal(startedDevices.at(-1).password, secretPass)
  assert.match(observedNotices.at(-1), /一键重连/)
  assert.equal((await getState()).reconnectNotice, undefined)
  assert.equal((await post('stop', {})).status, 204)

  // 2. Agent-initiated reconnect surfaces explicit AI banner and connects cleanly.
  await panel.triggerReconnect('agent')
  assert.match(observedNotices.at(-1), /AI 正在重连/)
  assert.equal((await getState()).reconnectNotice, undefined)
  assert.equal((await post('stop', {})).status, 204)

  // 3. Spoofed BLE peripheral with identical name but different deviceKey is rejected before reading password!
  const readsBeforeSpoof = readPassCount
  discovered = [{ id: spoofedId, name: 'OsmoPocket3', rssi: -30 }]
  await assert.rejects(panel.triggerReconnect('agent'), err => err.code === 'RECONNECT_DEVICE_NOT_FOUND')
  assert.equal(readPassCount, readsBeforeSpoof)
  assert.equal(panel.connectionStatus().lastError.code, 'RECONNECT_DEVICE_NOT_FOUND')

  // 4. Switched host Wi-Fi is rejected before scanning or reading password!
  const scansBeforeWifi = scanCount
  discovered = [{ id: deviceId, name: 'OsmoPocket3', rssi: -45 }]
  currentWifi = [{ ssid: 'CoffeeShop-5G', current: true, saved: true }]
  await assert.rejects(panel.triggerReconnect('agent'), err => err.code === 'RECONNECT_WIFI_CHANGED')
  assert.equal(scanCount, scansBeforeWifi)
  assert.equal(readPassCount, readsBeforeSpoof)

  // 5. Disappeared saved IP with multiple ambiguous NICs is rejected cleanly.
  currentWifi = [{ ssid: secretSsid, current: true, saved: true }]
  ifaces = [{ name: 'en0', address: '192.168.60.10' }, { name: 'en1', address: '10.0.0.10' }]
  await assert.rejects(panel.triggerReconnect('agent'), err => err.code === 'RECONNECT_INTERFACE_UNAVAILABLE')
  assert.equal(readPassCount, readsBeforeSpoof)

  // 6. Clearing saved Wi-Fi also deletes reconnect-profile.json and blocks reconnect.
  const cleared = await post('saved-wifi', { action: 'clear' })
  assert.equal(cleared.status, 200)
  await assert.rejects(stat(store.reconnectFilePath), { code: 'ENOENT' })
  assert.equal((await getState()).reconnectProfile, null)
  assert.equal(panel.connectionStatus().reconnectAvailable, false)
  await assert.rejects(panel.triggerReconnect('agent'), err => err.code === 'RECONNECT_UNAVAILABLE')

  // 7. readDiagnostics omits PID and never leaks SSID/password.
  const diag = host.readDiagnostics({ limit: 20 })
  assert.equal(Object.hasOwn(diag, 'pid'), false)
  assert.equal(JSON.stringify(diag).includes(secretSsid), false)
  assert.equal(JSON.stringify(diag).includes(secretPass), false)
})

test('status.watching reflects runtime proactive watch toggles read-only', async t => {
  const mock = mockBridge('watch-status')
  const host = createPocketHost({
    attachments: { async saveImage() { return { attachmentId: 'a1', mediaType: 'image/jpeg', bytes: 4, width: 16, height: 16 } } },
    openpocketPlatform: { bridge: mock.bridge, acceptsImages: () => true, resolveCredential: () => new Headers() },
  })
  t.after(async () => { mock.lifecycle({ type: 'link', link: 'rtmp', connected: false }); await host.dispose() })
  const link = await mock.bridge.ble.connect('fixture', AbortSignal.timeout(5000))
  const media = await mock.bridge.rtmp.listen({}, AbortSignal.timeout(5000))
  await host.attach({ sessionId: 'main', link, media, execute: true, confirmRisk: true })
  assert.equal(host.session('main').status().watching, false)
  host.setWatch(true)
  assert.equal(host.session('main').status().watching, true)
  host.setWatch(false)
  assert.equal(host.session('main').status().watching, false)
})
