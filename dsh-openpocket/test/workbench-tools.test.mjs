import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { apply, compareLumaGrids, createPocketHost, mockBridge } from '../lib/index.js'
import { buildCommand, steerMotionPlan } from '../lib/commands.js'
import { checkEdgeCall } from '../lib/edge-policy.js'
import { createPocketToolsSession } from '../lib/tools.js'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { createPocketPanel } from '../lib/ui-server.js'
import { createLocalAvBridge } from '../native/local-streams.mjs'

const forever = () => new AbortController().signal

function makeGrid(fill = 100) {
  return new Uint8Array(144).fill(fill)
}

function paintRect(grid, c0, r0, c1, r1, value) {
  const out = grid.slice()
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) out[r * 16 + c] = value
  }
  return out
}

function attitudeFrame(seq, yawDeg = 0, pitchDeg = 0) {
  const payload = new Uint8Array(12)
  const view = new DataView(payload.buffer)
  view.setInt16(0, Math.round(pitchDeg * 10), true)
  view.setInt16(4, Math.round(yawDeg * 10), true)
  view.setInt16(8, Math.round(yawDeg * 10), true)
  payload[6] = 0x42 // FPV + motorReady
  return encodeDuml({ sender: 4, receiver: 2, seq, flags: 0x00, cmdSet: 4, cmdId: 5, payload })
}

test('compareLumaGrids rejects uniform exposure jumps and pinpoints localized motion hotspots', () => {
  const base = makeGrid(90)
  // Uniform +45 luma exposure jump across all 144 cells must NOT trigger false motion.
  const brighter = makeGrid(135)
  const expDiff = compareLumaGrids(base, brighter, 0.08)
  assert.equal(expDiff.changed, false)
  assert.equal(expDiff.localMotionScore, 0)
  assert.equal(expDiff.maxCellDelta, 0)
  assert.equal(expDiff.hotspot, null)
  assert.ok(expDiff.globalLumaShift > 0.15)

  // Localized object enters right-middle quadrant (cols 10..13, rows 3..6) with strong contrast.
  const moved = paintRect(base, 10, 3, 13, 6, 230)
  const locDiff = compareLumaGrids(base, moved, 0.08)
  assert.equal(locDiff.changed, true)
  assert.ok(locDiff.maxCellDelta > 0.4)
  assert.ok(locDiff.changedCellRatio >= 16 / 144 - 0.001)
  assert.deepEqual(locDiff.hotspot, {
    x: 0.625,
    y: 0.3333,
    width: 0.25,
    height: 0.4444,
  })
  assert.throws(() => compareLumaGrids(new Uint8Array(10), new Uint8Array(12)))
  assert.throws(() => compareLumaGrids(base, base, 0))
})

test('steerMotionPlan progressive curve ramps gently by radius and hold duration while enforcing safety bounds', () => {
  const linearFull = steerMotionPlan(1, 0, 60, { curve: 'linear', holdMs: 0 })
  const progStart = steerMotionPlan(1, 0, 60, { curve: 'progressive', holdMs: 0 })
  const progMid = steerMotionPlan(1, 0, 60, { curve: 'progressive', holdMs: 450 })
  const progFull = steerMotionPlan(1, 0, 60, { curve: 'progressive', holdMs: 1200 })

  assert.equal(linearFull.rateDps, 60)
  assert.ok(progStart.rateDps < progMid.rateDps && progMid.rateDps < progFull.rateDps)
  assert.equal(progStart.rateDps, 18) // 0.3 * 60
  assert.equal(progFull.rateDps, 60)

  // Small joystick deflection yields gentle fine-control speed, clamped to hard floor 5 deg/s.
  const gentleStick = steerMotionPlan(0.25, 0.1, 30, { curve: 'progressive', holdMs: 900 })
  assert.ok(gentleStick.rateDps >= 5 && gentleStick.rateDps < 10)
  assert.ok(gentleStick.yawDeg > 0 && gentleStick.pitchDeg > 0)
  assert.ok(gentleStick.durationTicks >= 2)

  // Extreme speed stays bounded at 120 deg/s and 0.2s hard duration floor.
  const turboStick = steerMotionPlan(-1, 1, 200, { curve: 'linear' })
  assert.equal(turboStick.rateDps, 120)
  assert.ok(turboStick.durationTicks >= 2)
  assert.ok(Math.abs(turboStick.yawDeg) <= 15 && Math.abs(turboStick.pitchDeg) <= 10)
})

test('pocket_compare_frames, pocket_privacy_pause, and local-streams pause work end-to-end without dropping links', async t => {
  const fake = mockBridge()
  const tools = new Map()
  let host
  const avBridge = createLocalAvBridge({ defaultPort: 0 })
  t.after(async () => { await avBridge.close() })
  const bridgeStatus = await avBridge.enable(0)
  const port = bridgeStatus.port

  const ctx = {
    openpocketPlatform: {
      bridge: fake.bridge,
      acceptsImages: () => true,
      resolveCredential: () => new Headers(),
      speechProvider: {
        async transcribe() { return '' },
        async *synthesize() {},
      },
    },
    attachments: {
      async saveImage({ data }) {
        return { attachmentId: 'att-' + data.length, mediaType: 'image/jpeg', width: 640, height: 360, bytes: data.length }
      },
    },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    provide(_name, value) { host = value },
    emit() {},
  }
  apply(ctx)
  t.after(() => host.dispose())

  const signal = forever()
  const link = await fake.bridge.ble.connect('fixture', signal)
  const media = await fake.bridge.rtmp.listen({}, signal)
  // Wire avBridge to preview frames via panel/host hooks using startOnBridge-like pause check
  await host.attach({ sessionId: 'main', link, media, execute: true, confirmRisk: true })

  const baseGrid = makeGrid(80)
  const jpeg1 = Uint8Array.of(0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9)
  fake.advance(50)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 50, ptsMs: 50, lumaGrid: baseGrid, jpeg: jpeg1 })
  avBridge.pushFrame(jpeg1)

  // 1. Snapshot baseline returns pure JSON metrics (zero image attachment).
  const snap = await tools.get('pocket_compare_frames').execute({ action: 'snapshot' }, { signal, agent: { id: 'main' } })
  assert.equal(snap.recommendation, 'baseline_captured')
  assert.equal(snap.changed, false)
  const renderedSnap = tools.get('pocket_compare_frames').output.render({ action: 'snapshot' }, snap)
  assert.equal(renderedSnap.length, 1)
  assert.equal(renderedSnap[0].type, 'text')

  // 2. Exposure shift frame stays stable.
  fake.advance(100)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 150, ptsMs: 150, lumaGrid: makeGrid(120), jpeg: jpeg1 })
  const stable = await tools.get('pocket_compare_frames').execute({ action: 'compare' }, { signal, agent: { id: 'main' } })
  assert.equal(stable.changed, false)
  assert.equal(stable.recommendation, 'scene_stable')

  // 3. Localized motion triggers changed=true with hotspot ROI.
  fake.advance(100)
  const movedGrid = paintRect(baseGrid, 2, 2, 6, 5, 225)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 250, ptsMs: 250, lumaGrid: movedGrid, jpeg: jpeg1 })
  const diff = await tools.get('pocket_compare_frames').execute({ action: 'compare', update_baseline: true }, { signal, agent: { id: 'main' } })
  assert.equal(diff.changed, true)
  assert.equal(diff.recommendation, 'scene_changed_call_look')
  assert.ok(diff.hotspot && diff.hotspot.width >= 0.25 && diff.hotspot.height >= 0.3)

  // Because update_baseline=true was set, comparing again immediately is stable.
  const afterUpdate = await tools.get('pocket_compare_frames').execute({ action: 'compare' }, { signal, agent: { id: 'main' } })
  assert.equal(afterUpdate.changed, false)

  // 4. Privacy pause clears preview, blocks look/compare/avBridge without dropping BLE/RTMP!
  const pausedRes = await tools.get('pocket_privacy_pause').execute({ paused: true }, { signal, agent: { id: 'main' } })
  assert.equal(pausedRes.paused, true)
  assert.equal(pausedRes.status.privacyPaused, true)
  assert.equal(pausedRes.status.rtmp, 'streaming')
  assert.equal(pausedRes.status.ble, 'connected')
  assert.equal((await host.panel.handle(new Request('http://127.0.0.1/api/preview'))).status, 404)

  avBridge.setPaused(true)
  assert.equal(avBridge.status().paused, true)
  assert.equal((await fetch(`http://127.0.0.1:${port}/snapshot.jpg`)).status, 503)

  // Frames pushed during privacy pause are dropped.
  fake.advance(100)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 350, ptsMs: 350, lumaGrid: baseGrid, jpeg: jpeg1 })
  avBridge.pushFrame(jpeg1)
  assert.equal((await host.panel.handle(new Request('http://127.0.0.1/api/preview'))).status, 404)
  assert.equal((await fetch(`http://127.0.0.1:${port}/snapshot.jpg`)).status, 503)
  await assert.rejects(tools.get('pocket_look').execute({}, { signal, agent: { id: 'main' } }), /隐私暂停/)
  await assert.rejects(tools.get('pocket_compare_frames').execute({ action: 'compare' }, { signal, agent: { id: 'main' } }), /隐私暂停/)

  // 5. Resume restores frames immediately with zero reconnect.
  const resumedRes = await tools.get('pocket_privacy_pause').execute({ paused: false }, { signal, agent: { id: 'main' } })
  assert.equal(resumedRes.paused, false)
  assert.equal(resumedRes.status.privacyPaused, false)
  avBridge.setPaused(false)

  fake.advance(100)
  const jpeg2 = Uint8Array.of(0xff, 0xd8, 0x09, 0x09, 0x09, 0xff, 0xd9)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 450, ptsMs: 450, lumaGrid: baseGrid, jpeg: jpeg2 })
  avBridge.pushFrame(jpeg2)
  assert.equal((await host.panel.handle(new Request('http://127.0.0.1/api/preview'))).status, 200)
  assert.equal((await fetch(`http://127.0.0.1:${port}/snapshot.jpg`)).status, 200)
  const fresh = await tools.get('pocket_look').execute({}, { signal, agent: { id: 'main' } })
  assert.equal(fresh.attachment.bytes, jpeg2.length)

  fake.lifecycle({ type: 'link', link: 'rtmp', connected: false })
  await new Promise(r => setImmediate(r))
})

test('pocket_stop_gimbal halts active steering and optionally clears ActiveTrack without dropping stream', async () => {
  let nowMs = 1000
  let bleHandler
  let interrupts = 0
  const writes = []
  const session = createPocketToolsSession({
    epoch: 'e1',
    now: () => ({ epoch: 'e1', atMs: nowMs }),
    status: () => ({
      ble: 'connected', rtmp: 'streaming', control: 'ble', activeInputs: ['camera_mic'],
      dsh: 'registered', modelLink: 'online', model: 'image', attitude: null,
      batteryPercent: 80, temperatureC: 35, overheat: false,
    }),
    interruptMotion: () => { interrupts++ },
    motionMask: () => {},
    image: async () => ({
      epoch: 'e2', captureEarliestMs: nowMs, receivedAtMs: nowMs,
      attachment: { attachmentId: 'att-t1', mediaType: 'image/jpeg', bytes: 1024, width: 1280, height: 720 },
    }),
    onBle(fn) { bleHandler = fn; return () => {} },
    async writeBle(bytes) {
      const f = decodeDuml(bytes)
      writes.push(f)
      if (f.cmdSet === 2 && f.cmdId === 0xa6) {
        bleHandler(encodeDuml({ sender: 1, receiver: 2, seq: f.seq, flags: 0x80, cmdSet: 2, cmdId: 0xa6, payload: Uint8Array.of(0) }))
      }
    },
  }, { execute: true, riskConfirmed: true })

  bleHandler(attitudeFrame(1, 0, 0), 'FFF4', { epoch: 'e1', atMs: nowMs })
  session.manualSteer(0.6, 0.2)
  await new Promise(r => setImmediate(r))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].cmdId, 0x0c)

  const res = await session.stopGimbal({ stopTracking: true }, forever())
  assert.equal(res.stoppedSteer, true)
  assert.equal(res.stoppedTracking, true)
  assert.equal(interrupts, 1)
  assert.equal(res.status.rtmp, 'streaming')
  const stopTrackFrame = writes.at(-1)
  assert.equal(stopTrackFrame.cmdSet, 2)
  assert.equal(stopTrackFrame.cmdId, 0xa6)
  assert.equal(stopTrackFrame.payload.length, 21)
  assert.ok(stopTrackFrame.payload.every(b => b === 0))
  session.dispose()
})

test('panel /api/device-control validates steerCurve, joystick, stop_gimbal, and privacy, and workbench HTML has new controls', async t => {
  const panel = createPocketPanel()
  t.after(() => panel.close())
  const offAction = panel.display.onAction(() => {})
  t.after(offAction)
  const received = []
  panel.bindDeviceControl(async req => {
    received.push(req)
    return { applied: [req.scope], status: { ble: 'connected', rtmp: 'streaming' } }
  })
  const origin = 'http://127.0.0.1:31000'
  const { epoch } = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
  const postCtrl = body => panel.handleLoopback(new Request(origin + '/api/device-control', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ epoch, ...body }),
  }))

  assert.equal((await postCtrl({ scope: 'gimbal', steerCurve: 'linear' })).status, 200)
  assert.equal((await postCtrl({ scope: 'gimbal', joystick: { x: 0.5, y: -0.25 } })).status, 200)
  assert.equal((await postCtrl({ scope: 'gimbal', action: 'stop_gimbal', stopTracking: false })).status, 200)
  assert.equal((await postCtrl({ scope: 'privacy', paused: true })).status, 200)

  // Invalid payloads are rejected with 400.
  assert.equal((await postCtrl({ scope: 'gimbal', steerCurve: 'cubic' })).status, 400)
  assert.equal((await postCtrl({ scope: 'gimbal', joystick: { x: 1.5, y: 0 } })).status, 400)
  assert.equal((await postCtrl({ scope: 'privacy', paused: 'yes' })).status, 400)

  assert.deepEqual(received, [
    { scope: 'gimbal', input: { steerCurve: 'linear' } },
    { scope: 'gimbal', joystick: { x: 0.5, y: -0.25 } },
    { scope: 'gimbal', action: 'stop_gimbal', stopTracking: false },
    { scope: 'privacy', paused: true },
  ])

  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')
  for (const id of [
    'id="gimbal-joystick"', 'id="joystick-thumb"', 'id="steer-curve-group"',
    'id="gimbal-brake"', 'id="privacy-toggle"', 'id="privacy-veil"',
    'class="control-workbench"', 'class="dial-cockpit"', 'class="slider-ticks"',
    'tick-30', 'tick-60', 'tick-90', 'tick-120',
    'id="sd-chip"', 'id="sd-free"', 'id="camera-advanced"',
    'id="stream-fps"', 'id="stream-bitrate"',
    'value="1080p"', 'class="gimbal-dial"', 'id="alarm-blocked"', 'id="alarm-limit"', '>Mic</label>',
  ]) {
    assert.ok(html.includes(id), `Expected ${id} in redesigned web/index.html`)
  }
  assert.ok(!html.includes('style="'), 'web/index.html must avoid inline style attributes blocked by CSP style-src self')
  assert.ok(!html.includes('id="privacy-stage-btn"'), 'Must not render duplicate privacy pause button')
  assert.ok(!html.includes('id="model"'), 'Header must not show noisy model-unknown pill')
  assert.ok(!html.includes('id="dsh"'), 'Header must not show redundant DSH pill')
  for (const id of ['id="preset-patrol"', 'id="camera-sync-params"', 'id="ctrl-shutter"', 'id="ctrl-iso-max"', 'id="btn-ae-lock"', 'id="btn-showcase"', 'id="camera-level"', 'id="adaptive-target"', 'value="auto"', 'id="stream-copy2sd"', 'value="6000"', 'id="preview-pin"']) {
    assert.ok(html.includes(id), `Expected T1/T2 control ${id} in web/index.html`)
  }
  assert.ok(!html.includes('value="20000"'), 'Stream bitrate dropdown should omit >6 Mbps drop-prone presets')
  // Verify Sec-Fetch-Site: same-origin proxy POST is accepted on connectionPaths when Origin is absent,
  // while mismatched Origin or missing both Origin & Sec-Fetch-Site remain rejected (403).
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/device-control', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ epoch, scope: 'privacy', paused: false }),
  }))).status, 200)
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/device-control', {
    method: 'POST',
    headers: { Origin: 'https://evil.invalid', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ epoch, scope: 'privacy', paused: false }),
  }))).status, 403)
  assert.equal((await panel.handleLoopback(new Request(origin + '/api/device-control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ epoch, scope: 'privacy', paused: false }),
  }))).status, 403)
})

test('sessionScope shared allows pet/voice/other sessions to access pocket_* and exposes voice/frame runtime seams', async () => {
  const fake = mockBridge('shared-scope'), signal = new AbortController().signal
  let host
  const tools = new Map()
  const sttOpened = []
  const provider = {
    outputRateHz: 24000,
    openSTT(source, fmt) {
      sttOpened.push({ source, fmt })
      return { async push() {}, async finish() { return '' }, cancel() {} }
    },
    async *tts() {},
  }
  apply({
    provide(_name, value) { host = value },
    tools: { register: t => tools.set(t.name, t) },
    attachments: { async saveImage({ data }) { return { attachmentId: 'img-1', mediaType: 'image/jpeg', bytes: data.length, width: 320, height: 180 } } },
    openpocketPlatform: {
      bridge: fake.bridge,
      acceptsImages: () => true,
      speechProvider: { outputRateHz: 24000, openSTT() { throw Error('unused') }, async *tts() {} },
      resolveCredential() { throw Error('unused') },
    },
  }, { sessionScope: 'shared' })

  assert.equal(host.getSessionScope(), 'shared')
  assert.equal(host.session('other-pet-session'), undefined) // no live session yet

  const link = await fake.bridge.ble.connect('fixture', signal)
  const media = await fake.bridge.rtmp.listen({}, signal)
  await host.attach({ sessionId: 'main', link, media, execute: true, confirmRisk: true })

  // Shared mode lets another session (e.g. pet/voice plugin or second tab) access tools.
  assert.ok(host.session('other-pet-session'))
  assert.equal(host.activeSessionId(), 'main')
  const st = await tools.get('pocket_status').execute({}, { signal, agent: { id: 'other-pet-session' } })
  assert.equal(st.rtmp, 'streaming')

  // Switching to bound restores strict single-session isolation.
  host.setSessionScope('bound')
  assert.equal(host.session('other-pet-session'), undefined)
  host.setSessionScope('shared')
  assert.ok(host.session('other-pet-session'))

  // Video listener + dynamic SpeechProvider + external EchoGuard playback + input mode switcher.
  const frames = []
  const offFrame = host.onVideoFrame(jpeg => frames.push(jpeg.length))
  fake.advance(10)
  fake.frame({ received: fake.bridge.lifecycle.now(), captureEarliestMs: 10, ptsMs: 10, jpeg: Uint8Array.of(0xff, 0xd8, 0x01, 0xff, 0xd9) })
  assert.deepEqual(frames, [5])
  offFrame()

  host.setSpeechProvider(provider)
  host.notifyExternalPlayback(true, undefined, 'hello')
  host.notifyExternalPlayback(false)
  await host.setInputMode('user_mic')
  // Within EchoGuard speaker tail (+20ms): STT is suppressed by external playback protection.
  fake.advance(20)
  fake.pcm({ received: fake.bridge.lifecycle.now(), source: 'user_mic', channels: 1, sampleRateHz: 16000, pcm: new Uint8Array(640).fill(0x3f) })
  await new Promise(r => setImmediate(r))
  assert.equal(sttOpened.length, 0)
  // After tail expires (+3000ms): user_mic opens STT cleanly.
  fake.advance(3000)
  fake.pcm({ received: fake.bridge.lifecycle.now(), source: 'user_mic', channels: 1, sampleRateHz: 16000, pcm: new Uint8Array(640).fill(0x3f) })
  await new Promise(r => setImmediate(r))
  assert.ok(sttOpened.some(s => s.source === 'user_mic' && s.fmt.sampleRateHz === 16000))

  fake.lifecycle({ type: 'link', link: 'rtmp', connected: false })
  await new Promise(r => setImmediate(r))
  await host.dispose()
})

test('T1/T2 DUML commands encode exact Pocket 3 payloads, pass edge-policy, sync readback, guard captureMode, and run gimbal paths', async t => {
  const selection = { deviceId: 'dev-1', localAddress: '192.168.2.2' }
  const b64 = bytes => Buffer.from(bytes).toString('base64')

  // Verify exact capture-confirmed byte encodings + edge-policy acceptance.
  const shutterFrame = buildCommand({ kind: 'shutterSpeed', shutter: '1/50' }, 1)
  assert.deepEqual([...decodeDuml(shutterFrame).payload], [0x01, 0x32, 0x80, 0, 0, 0, 0x40])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(shutterFrame) }, selection), true)

  const isoMaxFrame = buildCommand({ kind: 'isoMax', isoMax: 1600 }, 2)
  assert.deepEqual([...decodeDuml(isoMaxFrame).payload], [0x01, 0x01, 0x0f, 0x00, 0x01, 0x05])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(isoMaxFrame) }, selection), true)

  const showcaseFrame = buildCommand({ kind: 'productShowcase', enabled: true }, 3)
  assert.deepEqual([...decodeDuml(showcaseFrame).payload], [0x01, 0x01, 0x3b, 0x00, 0x02, 0x01, 0x01])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(showcaseFrame) }, selection), true)

  const focusFrame = buildCommand({ kind: 'focusMode', mode: 'continuous' }, 4)
  assert.deepEqual([...decodeDuml(focusFrame).payload], [0x02])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(focusFrame) }, selection), true)

  const aeLockFrame = buildCommand({ kind: 'aeLock', locked: true }, 5)
  assert.deepEqual([...decodeDuml(aeLockFrame).payload], [0x01])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(aeLockFrame) }, selection), true)

  const flickerFrame = buildCommand({ kind: 'antiFlicker', mode: '50hz' }, 6)
  assert.deepEqual([...decodeDuml(flickerFrame).payload], [0x02])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(flickerFrame) }, selection), true)

  const timerFrame = buildCommand({ kind: 'photoCountdown', seconds: 5 }, 7)
  assert.deepEqual([...decodeDuml(timerFrame).payload], [0x00, 0x01, 5, 0, 0, 0])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(timerFrame) }, selection), true)

  const modeFrame = buildCommand({ kind: 'captureMode', mode: 'panorama' }, 8)
  assert.deepEqual([...decodeDuml(modeFrame).payload], [0x0c])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(modeFrame) }, selection), true)

  // Verify fixed Pocket 3 20mm focal-length zoom scaling (1.0x=200 .. 4.0x=800).
  assert.deepEqual([...decodeDuml(buildCommand({ kind: 'digitalZoom', zoom: 1.0 }, 9)).payload], [0x0a, 0x4e, 0xc8, 0x00])
  assert.deepEqual([...decodeDuml(buildCommand({ kind: 'digitalZoom', zoom: 1.5 }, 10)).payload], [0x0a, 0x4e, 0x2c, 0x01])
  assert.deepEqual([...decodeDuml(buildCommand({ kind: 'digitalZoom', zoom: 2.0 }, 11)).payload], [0x0a, 0x4e, 0x90, 0x01])
  assert.deepEqual([...decodeDuml(buildCommand({ kind: 'digitalZoom', zoom: 4.0 }, 12)).payload], [0x0a, 0x4e, 0x20, 0x03])
  assert.equal(checkEdgeCall('ble.write', { bytes: b64(buildCommand({ kind: 'digitalZoom', zoom: 4.0 }, 12)) }, selection), true)

  // Session round-trip: T1 camera controls + readback sync + captureMode safety guard + T2 gimbal path.
  let nowMs = 1000
  let poseSeq = 1
  let yaw = 0, pitch = 0
  let bleHandler
  const session = createPocketToolsSession({
    epoch: 'e2',
    now: () => ({ epoch: 'e2', atMs: nowMs }),
    status: () => ({
      ble: 'connected', rtmp: 'streaming', control: 'ble', activeInputs: ['camera_mic'],
      dsh: 'registered', modelLink: 'online', model: 'image', attitude: null,
      batteryPercent: 85, temperatureC: 36, overheat: false,
    }),
    interruptMotion: () => {},
    motionMask: () => {},
    image: async () => ({
      epoch: 'e2', captureEarliestMs: nowMs, receivedAtMs: nowMs,
      attachment: { attachmentId: 'att-t1', mediaType: 'image/jpeg', bytes: 1024, width: 1280, height: 720 },
    }),
    onBle(fn) { bleHandler = fn; return () => {} },
    async writeBle(bytes) {
      assert.equal(checkEdgeCall('ble.write', { bytes: b64(bytes) }, selection), true)
      const f = decodeDuml(bytes)
      let replyPayload = Uint8Array.of(0x00)
      if (f.cmdSet === 2 && f.cmdId === 0x29) replyPayload = Uint8Array.of(0x00, 0x64, 0x80) // 1/100
      else if (f.cmdSet === 2 && f.cmdId === 0x2b) replyPayload = Uint8Array.of(0x00, 0x05) // ISO 400
      else if (f.cmdSet === 2 && f.cmdId === 0x69) replyPayload = Uint8Array.of(0x00, 0x01) // AE locked
      else if (f.cmdSet === 2 && f.cmdId === 0x8e && f.payload[0] === 0) {
        const pid = f.payload[2] | (f.payload[3] << 8)
        replyPayload = pid === 0x000f
          ? Uint8Array.of(0x00, 0x00, 0x01, 0x0f, 0x00, 0x01, 0x06) // ISO MAX 3200
          : Uint8Array.of(0x00, 0x00, 0x01, 0x3b, 0x00, 0x02, 0x01, 0x01) // Product Showcase ON
      } else if (f.cmdSet === 2 && f.cmdId === 0xa0) replyPayload = Uint8Array.of(0x00, 0x01, 0x02)
      else if (f.cmdSet === 4 && f.cmdId === 0x14) {
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset)
        yaw += dv.getInt16(0, true) / 10
        pitch -= dv.getInt16(4, true) / 10
        nowMs += 50
        bleHandler(attitudeFrame(++poseSeq, yaw, pitch), 'FFF4', { epoch: 'e2', atMs: nowMs })
      }
      bleHandler(encodeDuml({ sender: f.receiver, receiver: 2, seq: f.seq, flags: 0x80, cmdSet: f.cmdSet, cmdId: f.cmdId, payload: replyPayload }))
    },
  }, { execute: true, riskConfirmed: true })

  bleHandler(attitudeFrame(poseSeq, yaw, pitch), 'FFF4', { epoch: 'e2', atMs: nowMs })

  // Capture mode away from livestream requires allowStreamInterrupt=true.
  await assert.rejects(session.cameraControl({ captureMode: 'timelapse' }, forever()), /allow_stream_interrupt/)
  const switched = await session.cameraControl({ captureMode: 'timelapse', allowStreamInterrupt: true }, forever())
  assert.ok(switched.applied.includes('captureMode=timelapse'))

  // Read-only sync populates cameraParams and lists hardware-queried keys cleanly.
  const synced = await session.cameraControl({ syncParams: true }, forever())
  assert.equal(synced.status.cameraParams.shutterSpeed, '1/100')
  assert.equal(synced.status.cameraParams.iso, 400)
  assert.equal(synced.status.cameraParams.aeLock, true)
  assert.equal(synced.status.cameraParams.isoMax, 3200)
  assert.equal(synced.status.cameraParams.productShowcase, true)
  assert.equal(synced.status.cameraParams.audioParamHex, '000102')
  assert.deepEqual(synced.status.cameraParams.hardwareSyncedKeys, [
    'shutterSpeed', 'iso', 'aeLock', 'isoMax', 'productShowcase', 'audioParamHex',
  ])

  // Write-only camera params (zoom/ev/whiteBalance/exposureMode) are cached on ACK with verification notes,
  // and photo/record actions emit clear confirmation notes.
  const tuned = await session.cameraControl({ zoom: 2.5, ev: -0.7, whiteBalance: 5600, exposureMode: 'auto', action: 'photo' }, forever())
  assert.equal(tuned.status.cameraParams.zoom, 2.5)
  assert.equal(tuned.status.cameraParams.ev, -2/3)
  assert.equal(tuned.status.cameraParams.whiteBalance, 5600)
  assert.equal(tuned.status.cameraParams.exposureMode, 'auto')
  assert.ok(tuned.notes.some(n => /02\/01 shutter ACK 0x00/.test(n)))
  assert.ok(tuned.notes.some(n => /no DUML readback/.test(n)))

  // Save presets A (0,0) and B (10,0), verify presetPoses exposure, and run smooth patrol A -> B.
  const saveA = await session.gimbalSettings({ preset: { action: 'save', slot: 'A' } }, forever())
  assert.deepEqual(saveA.status.presetPoses.A, { yawRelativeDeg: 0, pitchDeg: 0, rollDeg: 0 })
  assert.ok(saveA.notes.some(n => /session memory/.test(n)))
  yaw = 10
  bleHandler(attitudeFrame(++poseSeq, yaw, pitch), 'FFF4', { epoch: 'e2', atMs: nowMs })
  const saveB = await session.gimbalSettings({ preset: { action: 'save', slot: 'B' } }, forever())
  assert.deepEqual(saveB.status.presetPoses.B, { yawRelativeDeg: 10, pitchDeg: 0, rollDeg: 0 })
  // look() attaches current attitude alongside the frame.
  const frameWithPose = await session.look('stable', forever())
  assert.deepEqual(frameWithPose.attitude, { yawRelativeDeg: 10, pitchDeg: 0, rollDeg: 0, limitAxes: [] })
  const telemetry = setInterval(() => {
    nowMs += 100
    bleHandler(attitudeFrame(++poseSeq, yaw, pitch), 'FFF4', { epoch: 'e2', atMs: nowMs })
  }, 50)
  t.after(() => clearInterval(telemetry))
  const patrol = await session.runGimbalPath({ presets: ['A', 'B'], speedDegPerSec: 60, dwellMs: 10, loops: 1 }, forever())
  assert.equal(patrol.visited, 2)
  assert.equal(patrol.loopsCompleted, 1)
  assert.equal(patrol.effectiveRateDegPerSec, 60)
  assert.ok(Math.abs(yaw - 10) <= 1.5)
  // Smooth zero-dwell 40° nod splits evenly (20°+20°) and reports per-call effectiveRateDegPerSec=90.
  const smoothNod = await session.runGimbalPath({
    waypoints: [
      { yawRelativeDeg: 10, pitchDeg: 0, dwellMs: 0 },
      { yawRelativeDeg: 10, pitchDeg: 40, dwellMs: 0 },
      { yawRelativeDeg: 10, pitchDeg: 0, dwellMs: 0 },
    ],
    speedDegPerSec: 90,
    loops: 1,
  }, forever())
  assert.equal(smoothNod.effectiveRateDegPerSec, 90)
  assert.equal(smoothNod.visited, 3)
  assert.ok(Math.abs(pitch) <= 1.5)
  // Multi-param cameraControl call reports already-applied fields if a later parameter is rejected.
  let rejectFocusSingle = false
  const origStatus = session.status()
  assert.equal(origStatus.cameraParams.zoom, 2.5)
  const partialRejectSession = createPocketToolsSession({
    epoch: 'e3',
    now: () => ({ epoch: 'e3', atMs: 1000 }),
    status: () => ({
      ble: 'connected', rtmp: 'streaming', control: 'ble', activeInputs: ['camera_mic'],
      dsh: 'registered', modelLink: 'online', model: 'image', attitude: null,
      batteryPercent: 85, temperatureC: 36, overheat: false,
    }),
    interruptMotion: () => {},
    motionMask: () => {},
    image: async () => ({
      epoch: 'e3', captureEarliestMs: 1000, receivedAtMs: 1000,
      attachment: { attachmentId: 'att-e3', mediaType: 'image/jpeg', bytes: 1024, width: 1280, height: 720 },
    }),
    onBle(fn) { rejectFocusSingle = fn; return () => {} },
    async writeBle(bytes) {
      const f = decodeDuml(bytes)
      if (f.cmdSet === 2 && f.cmdId === 0xa5) {
        rejectFocusSingle(encodeDuml({ sender: f.receiver, receiver: 2, seq: f.seq, flags: 0x80, cmdSet: f.cmdSet, cmdId: f.cmdId, payload: Uint8Array.of(0x00, 0x01, 0x00, 0x00) }))
        return
      }
      const statusCode = (f.cmdSet === 2 && (f.cmdId === 0x24 || f.cmdId === 0x1e)) ? 0xe3 : 0x00
      rejectFocusSingle(encodeDuml({ sender: f.receiver, receiver: 2, seq: f.seq, flags: 0x80, cmdSet: f.cmdSet, cmdId: f.cmdId, payload: Uint8Array.of(statusCode) }))
    },
  }, { execute: true, riskConfirmed: true })
  await assert.rejects(
    partialRejectSession.cameraControl({ zoom: 1.0, focusMode: 'single', ev: 0 }, forever()),
    /0xe3.*此前已生效: zoom=1\.0x/,
  )
  assert.equal(partialRejectSession.status().cameraParams.zoom, 1.0)
  // When ActiveTrack 6.0 is active, 0xe3 on manual exposure / AF-S / productShowcase suggests stopping tracking first.
  await partialRejectSession.trackSubject({ action: 'start', centerX: 0.5, centerY: 0.5, width: 0.3, height: 0.4 }, forever())
  await assert.rejects(
    partialRejectSession.cameraControl({ exposureMode: 'manual' }, forever()),
    /0xe3.*ActiveTrack 6\.0 正在锁定中.*pocket_track_subject/,
  )
  partialRejectSession.dispose()

  session.dispose()
})
