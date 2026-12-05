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
import { createMacConsole } from '../lib/mac-console.js'
import { createDebugLeaseStore, createDiagnosticFileSink, createSavedWifiStore, wifiPassword } from '../native/mac-console.mjs'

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
    ssidBytes: 18,
    pwdBytes: 21,
    pwdSource: 'manual',
    ok: true,
  })
  const snap = log.snapshot()
  assert.equal(snap.count, 1)
  assert.deepEqual(snap.entries[0].fields, { ssidBytes: 18, pwdBytes: 21, pwdSource: 'manual', ok: true })
  for (const forbidden of ['My Private Hotspot', 'super-secret-password', 'abcdef0123456789', 'useKeychainPassword', 'Bearer', '/p/aaa']) {
    assert.equal(snap.text.includes(forbidden), false)
  }
  assert.match(snap.text, /v0\.0\.1 \| build=test-build \| pid=4321/)
  for (let i = 0; i < 300; i++) log.record('info', 'duml', 'ping', { n: i })
  assert.equal(log.snapshot().count, 250)
  log.clear()
  assert.equal(log.snapshot().count, 0)
})

test('livestream traces 07/47 byte lengths, full 2-byte status, retry decision, and seen DUML coords on status failure', async () => {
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
  assert.equal(joinTx[0].fields?.ssidBytes, Buffer.byteLength(secretSsid))
  assert.equal(joinTx[0].fields?.pwdBytes, Buffer.byteLength(secretPass))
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
  const consolePanel = await createMacConsole(host, { sessionId: 'diag-test', localConsole: true }, {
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
  assert.match(content, /"ssidBytes":11/)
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
  const consolePanel = await createMacConsole(host, { sessionId: 'ap-mode-test', localConsole: true }, {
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
  const consolePanel = await createMacConsole(host, { sessionId: 'ap-autoswitch-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    interfaces: () => [{ name: 'en0', address: '10.10.1.5' }],
    wifiNetworks: async () => [],
    discover: async () => [{ id: deviceId, name: 'OsmoPocket3', rssi: -38 }],
    joinCameraWifi: async (_helper, ssid, password) => {
      assert.equal(ssid, secretApSsid)
      assert.equal(password, secretApPass)
      return { localAddress: '192.168.2.42', interface: 'en0', method: 'corewlan', joinMs: 420, dhcpMs: 310, addedPreferred: true }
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
  assert.deepEqual(restored, [{ removeSsid: secretApSsid, restoreSsid: 'HotelWiFi' }])
  const diag = await (await panel.handleLoopback(new Request(origin + '/api/diagnostics'))).json()
  assert.equal(diag.text.includes(secretApSsid), false)
  assert.equal(diag.text.includes(secretApPass), false)
  assert.ok(diag.entries.some(e => e.event === 'ap.creds_ok' && e.fields?.ssidBytes === secretApSsid.length))
  assert.ok(diag.entries.some(e => e.event === 'wifi.mac_switch_ok' && e.fields?.localAddress === '192.168.2.42'))
  assert.ok(diag.entries.some(e => e.event === 'wifi.mac_restore' && e.fields?.ok === true))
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

test('opt-in local debug access is off by default, writes 0600 lease without leaking token, enforces guards, expires, and revokes on close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-debug-lease-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const leaseStore = createDebugLeaseStore(dir)
  // Store rejects non-loopback or malformed URLs.
  await assert.rejects(leaseStore.write({
    url: 'http://192.168.1.5:41234/p/' + 'a'.repeat(64) + '/',
    sessionId: 's', enabledAt: new Date().toISOString(), expiresAt: new Date().toISOString(),
  }))

  const token = 'a1b2c3d4'.repeat(8)
  const panelUrl = `${origin}/p/${token}/`
  const host = createPocketHost({})
  const panel = host.panel
  const consolePanel = await createMacConsole(host, { sessionId: 'debug-lease-test', localConsole: true }, {
    defaultHelper: () => '/synthetic/helper',
    createDebugLeaseStore: () => leaseStore,
    debugLeaseTtlMs: 80,
    interfaces: () => [],
    wifiNetworks: async () => [],
    discover: async () => [],
    launch: async () => { throw Error('not launched') },
    listen: async () => ({ url: panelUrl, close: async () => {} }),
  })
  t.after(async () => { await consolePanel.close(); await host.dispose() })

  // Off by default: no lease file exists, non-local handle gets 403 and sees no debugAccess field.
  await assert.rejects(stat(leaseStore.filePath), { code: 'ENOENT' })
  assert.equal((await panel.handle(new Request(origin + '/api/debug-access'))).status, 403)
  const publicState = await (await panel.handle(new Request(origin + '/api/state'))).json()
  assert.equal(publicState.debugAccess, undefined)

  const localState = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  assert.equal(localState.debugAccess.enabled, false)
  assert.equal(localState.debugAccess.expiresAt, null)

  // Origin & payload guards
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/debug-access', {
    method: 'POST',
    headers: { Origin: 'https://evil.invalid', 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ enabled: true }),
  }))).status, 403)
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/debug-access', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ enabled: true, ttlMinutes: 999 }),
  }))).status, 400)

  // Enable debug access explicitly -> atomic 0600 file created with loopback URL; token NEVER appears in diagnostics!
  const enableRes = await panel.handleLoopback(new Request(origin + '/api/debug-access', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ enabled: true, ttlMinutes: 15 }),
  }))
  assert.equal(enableRes.status, 200)
  const enabledBody = await enableRes.json()
  assert.equal(enabledBody.enabled, true)
  assert.equal(enabledBody.ttlMinutes, 15)
  assert.ok(enabledBody.expiresAt)

  const fileStat = await stat(leaseStore.filePath)
  assert.equal(fileStat.mode & 0o777, 0o600)
  const leaseJson = JSON.parse(await readFile(leaseStore.filePath, 'utf8'))
  assert.equal(leaseJson.url, panelUrl)
  assert.equal(leaseJson.origin, origin)
  assert.equal(leaseJson.sessionId, 'debug-lease-test')

  const diag = host.diagnostics.snapshot()
  assert.equal(diag.text.includes(token), false, 'debug URL token must never leak into diagnostics')
  assert.ok(diag.entries.some(e => e.event === 'debug_access.enabled' && e.fields?.ttlMinutes === 15))

  // TTL auto-expiry deletes the lease file and resets panel state automatically.
  await new Promise(resolve => setTimeout(resolve, 130))
  await assert.rejects(stat(leaseStore.filePath), { code: 'ENOENT' })
  const expiredState = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  assert.equal(expiredState.debugAccess.enabled, false)
  assert.ok(host.diagnostics.snapshot().entries.some(e => e.event === 'debug_access.expired'))

  // Re-enable and verify panel.close() revokes & deletes the lease file immediately.
  const reEnable = await panel.handleLoopback(new Request(origin + '/api/debug-access', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ enabled: true }),
  }))
  assert.equal(reEnable.status, 200)
  await stat(leaseStore.filePath)
  await consolePanel.close()
  await assert.rejects(stat(leaseStore.filePath), { code: 'ENOENT' })
})

test('opt-in saved Wi-Fi stores only metadata on disk (0600), round-trips UTF-8/quoted password via Keychain stdin, reconnects without re-entry, and clears cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openpocket-saved-wifi-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keychain = new Map()
  const deletedAccounts = []
  const store = createSavedWifiStore(dir, {
    platform: 'darwin',
    async runInteractive(script) {
      const m = /^add-generic-password -U -s ([^\s]+) -a ([^\s]+) -T \/usr\/bin\/security -X ([0-9a-f]+)\n$/.exec(script)
      assert.ok(m, 'must send strictly ASCII hex command over stdin')
      keychain.set(`${m[1]}:${m[2]}`, Buffer.from(m[3], 'hex'))
    },
    async run(exec, args) {
      assert.equal(exec, '/usr/bin/security')
      const sIdx = args.indexOf('-s'), aIdx = args.indexOf('-a')
      const key = `${args[sIdx + 1]}:${args[aIdx + 1]}`
      if (args[0] === 'find-generic-password') {
        const val = keychain.get(key)
        if (!val) throw Object.assign(new Error('not found'), { code: 44 })
        return { stdout: Buffer.concat([val, Buffer.from('\n')]), stderr: Buffer.alloc(0) }
      }
      if (args[0] === 'delete-generic-password') {
        deletedAccounts.push(args[aIdx + 1])
        keychain.delete(key)
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      }
      throw new Error('unexpected security op: ' + args[0])
    },
  })

  // Round-trip a tricky SSID + UTF-8/quoted password directly in store.
  const trickySsid = '客厅 Wi-Fi "5G"'
  const trickyPass = '密码 "P@ss" 987!'
  const saved = await store.save(trickySsid, trickyPass)
  assert.equal(saved.ssid, trickySsid)
  assert.equal(saved.hasPassword, true)
  const fileStat = await stat(store.filePath)
  assert.equal(fileStat.mode & 0o777, 0o600)
  const rawFile = await readFile(store.filePath, 'utf8')
  assert.equal(rawFile.includes(trickyPass), false, 'plaintext password must NEVER touch disk')
  assert.equal(await store.readPassword(trickySsid), trickyPass)
  await store.clear()
  assert.equal(keychain.size, 0)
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
  const consolePanel = await createMacConsole(host, { sessionId: 'saved-wifi-test', localConsole: true }, {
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

  // Clear saved Wi-Fi via API removes metadata and Keychain item.
  const cleared = await post('saved-wifi', { action: 'clear' })
  assert.equal(cleared.status, 200)
  assert.equal((await cleared.json()).savedWifi, null)
  assert.equal(keychain.size, 0)
  await assert.rejects(stat(store.filePath), { code: 'ENOENT' })
})
