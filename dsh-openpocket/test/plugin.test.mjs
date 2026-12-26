import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, registerTools } from 'dsh-openpocket'

function load(session) {
  const tools = new Map()
  const ctx = { tools: { register: tool => tools.set(tool.name, tool) } }
  if (session) registerTools(ctx, session)
  else apply(ctx)
  return tools
}

const signal = new AbortController().signal
const delta = { yaw_delta_deg: 2, pitch_delta_deg: 0 }
const settled = { epoch: 'synthetic-1', atMs: 4000 }
const frame = {
  epoch: settled.epoch, receivedAtMs: 5200, captureEarliestMs: 4100,
  attachment: { attachmentId: 'fixture', mediaType: 'image/jpeg', width: 16, height: 16, bytes: 12 },
}

test('Cordis activation registers fifteen semantic tools with no bridge', async () => {
  assert.deepEqual(inject, ['tools'])
  const tools = load()
  assert.deepEqual([...tools.keys()].sort(), [
    'pocket_camera_control', 'pocket_compare_frames', 'pocket_diagnostics', 'pocket_fetch_media', 'pocket_gimbal_path',
    'pocket_gimbal_settings', 'pocket_look', 'pocket_move_gimbal', 'pocket_privacy_pause',
    'pocket_recenter', 'pocket_reconnect', 'pocket_status', 'pocket_stop_gimbal',
    'pocket_track_subject', 'pocket_zoom',
  ])
  const status = await tools.get('pocket_status').execute({}, { signal })
  assert.equal(status.attitude, null)
  assert.deepEqual(status.activeInputs, [])
  assert.equal(status.rtmp, 'stopped')
  assert.equal(status.steerCurve, 'progressive')
  assert.equal(status.privacyPaused, false)
  assert.equal(status.watching, false)
  assert.equal(status.connectionStage, 'idle')
  assert.equal(status.panelOpen, false)
  const diag = await tools.get('pocket_diagnostics').execute({}, { signal })
  assert.equal(typeof diag.version, 'string')
  assert.equal(Object.hasOwn(diag, 'pid'), false)
  assert.equal(Array.isArray(diag.entries), true)
  const rec = await tools.get('pocket_reconnect').execute({}, { signal })
  assert.equal(rec.connected, false)
  assert.equal(rec.code, 'RECONNECT_UNAVAILABLE')
  assert.match(rec.message, /\/pocket/)
  for (const [name, args] of [
    ['pocket_look', {}],
    ['pocket_fetch_media', {action:'list'}],
    ['pocket_zoom', { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }],
    ['pocket_move_gimbal', delta],
    ['pocket_recenter', { mode: 'center' }],
    ['pocket_gimbal_settings', { mode: 'fpv' }],
    ['pocket_gimbal_path', { presets: ['A', 'B'] }],
    ['pocket_camera_control', { zoom: 2 }],
    ['pocket_track_subject', { action: 'stop' }],
    ['pocket_compare_frames', { action: 'snapshot' }],
    ['pocket_privacy_pause', { paused: true }],
    ['pocket_stop_gimbal', {}],
  ]) {
    await assert.rejects(tools.get(name).execute(args, { signal }), /session unavailable/)
  }
})

test('move returns the post-settle image in the same model result', async () => {
  const session = { epoch: settled.epoch, async move(yaw, pitch, forwarded) {
    assert.deepEqual([yaw, pitch, forwarded], [2, 0, signal])
    return { settled, frame }
  } }
  const tool = load(session).get('pocket_move_gimbal')
  const result = await tool.execute(delta, { signal })
  assert.equal(result, frame)
  assert.deepEqual(tool.output.render(delta, result)[1], { type: 'image', attachment: frame.attachment })
})

test('late arrival, unknown capture, equal timestamps and reconnect cannot satisfy a move', async () => {
  for (const change of [{ captureEarliestMs: 3999 }, { captureEarliestMs: 4000 },
    { captureEarliestMs: null }, { captureEarliestMs: 5300 }, { epoch: 'synthetic-0' }]) {
    const tool = load({ epoch: settled.epoch, async move() {
      return { settled, frame: { ...frame, ...change } }
    } }).get('pocket_move_gimbal')
    await assert.rejects(tool.execute(delta, { signal }), /No confirmed post-settle frame/)
  }
  const reconnect = { epoch: settled.epoch, async move() {
    this.epoch = 'synthetic-2'
    return { settled, frame }
  } }
  await assert.rejects(load(reconnect).get('pocket_move_gimbal').execute(delta, { signal }), /No confirmed/)
})

test('unsupported arguments and cancelled moves never enter the controller', async () => {
  const cancelled = AbortSignal.abort()
  const tools = load({ epoch: settled.epoch })
  const move = tools.get('pocket_move_gimbal')
  await assert.rejects(move.execute({ ...delta, yaw_delta_deg: Infinity }, { signal }), /finite/)
  await assert.rejects(move.execute(delta, { signal: cancelled }), { name: 'AbortError' })
  await assert.rejects(tools.get('pocket_recenter').execute({ mode: 'raw' }, { signal }), /center, selfie/)
  await assert.rejects(tools.get('pocket_zoom').execute({ x: 0.8, y: 0.1, width: 0.5, height: 0.5 }, { signal }), /normalized ROI/)
  await assert.rejects(tools.get('pocket_gimbal_settings').execute({}, { signal }), /Specify at least one/)
  await assert.rejects(tools.get('pocket_gimbal_settings').execute({ mode: 'bogus' }, { signal }), /Invalid gimbal mode/)
  await assert.rejects(tools.get('pocket_camera_control').execute({ zoom: 9 }, { signal }), /zoom in \[1.0, 4.0\]/)
  await assert.rejects(tools.get('pocket_camera_control').execute({ ev: 5 }, { signal }), /ev in \[-3.0, \+3.0\]/)
  await assert.rejects(tools.get('pocket_camera_control').execute({ white_balance: 500 }, { signal }), /2000/)
})

test('pocket_gimbal_settings and pocket_camera_control forward validated parameters', async () => {
  let gimbalGot, cameraGot
  const session = {
    epoch: settled.epoch,
    async gimbalSettings(input, forwarded) {
      assert.equal(forwarded, signal)
      gimbalGot = input
      return { applied: ['mode=tilt_locked', 'speed=fast'], status: { rtmp: 'streaming' } }
    },
    async cameraControl(input, forwarded) {
      assert.equal(forwarded, signal)
      cameraGot = input
      return { applied: ['zoom=2.0x', 'ev=-0.7', 'color=dlog_m'], status: { rtmp: 'streaming' } }
    },
  }
  const tools = load(session)
  const g = await tools.get('pocket_gimbal_settings').execute({ mode: 'tilt_locked', speed: 'fast', preset: { action: 'save', slot: 'A' } }, { signal })
  assert.deepEqual(gimbalGot, { mode: 'tilt_locked', speed: 'fast', preset: { action: 'save', slot: 'A' } })
  assert.deepEqual(g.applied, ['mode=tilt_locked', 'speed=fast'])
  const c = await tools.get('pocket_camera_control').execute({
    zoom: 2, med_tele: true, exposure_mode: 'manual', ev: -0.7, iso: 400, white_balance: 5600, color: 'dlog_m', action: 'photo',
  }, { signal })
  assert.deepEqual(cameraGot, {
    zoom: 2, medTele: true, exposureMode: 'manual', ev: -0.7, iso: 400, whiteBalance: 5600, color: 'dlog_m', action: 'photo',
  })
  assert.deepEqual(c.applied, ['zoom=2.0x', 'ev=-0.7', 'color=dlog_m'])
})

test('pocket_move_gimbal and pocket_gimbal_settings expose bounded rotation speed (5..120 deg/s and presets)', async () => {
  const moveCalls = [], settingsCalls = []
  const session = {
    epoch: settled.epoch,
    async move(yaw, pitch, forwarded, speedDps) {
      moveCalls.push([yaw, pitch, forwarded, speedDps])
      return { settled, frame }
    },
    async gimbalSettings(input, forwarded) {
      assert.equal(forwarded, signal)
      settingsCalls.push(input)
      return { applied: [`rotationSpeed=${input.rotationSpeedDegPerSec}°/s`], status: { rtmp: 'streaming' } }
    },
  }
  const tools = load(session)
  const moveTool = tools.get('pocket_move_gimbal')
  const gimbalTool = tools.get('pocket_gimbal_settings')

  // Idle status exposes default rotation speed and hard bounds
  const idle = await load().get('pocket_status').execute({}, { signal })
  assert.equal(idle.rotationSpeedDegPerSec, 60)
  assert.deepEqual(idle.rotationSpeedBounds, {
    minDegPerSec: 5, maxDegPerSec: 120, presets: { slow: 30, normal: 60, fast: 90, turbo: 120 },
  })

  // Valid continuous speed and preset forwarding
  await moveTool.execute({ yaw_delta_deg: 10, pitch_delta_deg: 0, speed_deg_per_sec: 45 }, { signal })
  await moveTool.execute({ yaw_delta_deg: -5, pitch_delta_deg: 2, speed_preset: 'turbo' }, { signal })
  assert.deepEqual(moveCalls, [
    [10, 0, signal, 45],
    [-5, 2, signal, 120],
  ])
  await gimbalTool.execute({ rotation_speed_deg_per_sec: 15 }, { signal })
  await gimbalTool.execute({ rotation_speed_preset: 'fast' }, { signal })
  assert.deepEqual(settingsCalls, [
    { rotationSpeedDegPerSec: 15 },
    { rotationSpeedDegPerSec: 90 },
  ])

  // Strict lower/upper bounds and conflict rejections
  for (const bad of [
    { ...delta, speed_deg_per_sec: 4.9 },
    { ...delta, speed_deg_per_sec: 120.1 },
    { ...delta, speed_deg_per_sec: NaN },
    { ...delta, speed_preset: 'ludicrous' },
    { ...delta, speed_deg_per_sec: 30, speed_preset: 'normal' },
  ]) {
    await assert.rejects(moveTool.execute(bad, { signal }), /between 5 and 120|finite|Invalid speed_preset|not both/)
  }
  for (const bad of [
    { rotation_speed_deg_per_sec: 2 },
    { rotation_speed_deg_per_sec: 121 },
    { rotation_speed_preset: 'warp' },
    { rotation_speed_deg_per_sec: 30, rotation_speed_preset: 'fast' },
  ]) {
    await assert.rejects(gimbalTool.execute(bad, { signal }), /between 5 and 120|Invalid rotation_speed_preset|not both/)
  }
})

test('pocket_track_subject validates normalized boxes and forwards ActiveTrack actions', async () => {
  const seen = []
  const tools = load({
    epoch: settled.epoch,
    async trackSubject(input, forwarded) {
      assert.equal(forwarded, signal)
      seen.push(input)
      return { applied: ['tracking=' + input.action], status: { rtmp: 'streaming' } }
    },
  })
  const track = tools.get('pocket_track_subject')
  await track.execute({ action: 'start', x: 0.2, y: 0.3, width: 0.4, height: 0.2 }, { signal })
  await track.execute({ action: 'status' }, { signal })
  await track.execute({ action: 'stop' }, { signal })
  assert.deepEqual(seen, [
    { action: 'start', centerX: 0.4, centerY: 0.4, width: 0.4, height: 0.2 },
    { action: 'status' },
    { action: 'stop' },
  ])
  for (const bad of [
    { action: 'bogus' },
    { action: 'start' },
    { action: 'start', x: 0.9, y: 0.1, width: 0.3, height: 0.2 },
    { action: 'start', x: 0.1, y: 0.1, width: 0.01, height: 0.2 },
  ]) {
    await assert.rejects(track.execute(bad, { signal }), /Expected action|normalized tracking box/)
  }
})

test('pocket_zoom forwards validated ROI parameters and renders attachment cleanly', async () => {
  let zoomed
  const session = {
    epoch: settled.epoch,
    async zoom(region, forwarded) {
      assert.equal(forwarded, signal)
      zoomed = region
      return { ...frame, region }
    },
  }
  const tools = load(session)
  const z = await tools.get('pocket_zoom').execute({ x: 0.2, y: 0.25, width: 0.5, height: 0.4 }, { signal })
  assert.deepEqual(zoomed, { x: 0.2, y: 0.25, width: 0.5, height: 0.4 })
  assert.deepEqual(tools.get('pocket_zoom').output.render({}, z)[1], { type: 'image', attachment: frame.attachment })
})

test('pocket_move_gimbal supports roll, absolute targeting, timed velocity, and extended recenter/path options', async () => {
  const calls = []
  const session = {
    epoch: settled.epoch,
    async move(yaw, pitch, _s, speedDps, opts) { calls.push(['rel', yaw, pitch, speedDps, opts]); return { settled, frame } },
    async moveAbsolute(target) { calls.push(['abs', target]); return { settled, frame } },
    async moveVelocity(vel) { calls.push(['vel', vel]); return { settled, frame } },
    async recenter(mode) { calls.push(['recenter', mode]); return { rtmp: 'streaming' } },
    async runGimbalPath(input) { calls.push(['path', input]); return { applied: [], visited: 1, loopsCompleted: 1, status: { rtmp: 'streaming' } } },
  }
  const tools = load(session)
  const move = tools.get('pocket_move_gimbal')
  await move.execute({ yaw_delta_deg: 120, pitch_delta_deg: -45, roll_delta_deg: 15, speed_preset: 'fast' }, { signal })
  await move.execute({ target_yaw_relative_deg: -210, target_pitch_deg: 100, target_roll_deg: 10, speed_deg_per_sec: 40 }, { signal })
  await move.execute({ velocity_yaw_dps: 30, velocity_pitch_dps: -10, duration_ms: 1200 }, { signal })
  await tools.get('pocket_recenter').execute({ mode: 'roll_only' }, { signal })
  await tools.get('pocket_gimbal_path').execute({ waypoints: [{ yaw_relative_deg: -180, pitch_deg: -60, roll_deg: 20 }] }, { signal })

  assert.deepEqual(calls, [
    ['rel', 120, -45, 90, { rollDeltaDeg: 15 }],
    ['abs', { yawRelativeDeg: -210, pitchDeg: 100, rollDeg: 10, speedDegPerSec: 40 }],
    ['vel', { yawDps: 30, pitchDps: -10, rollDps: 0, durationMs: 1200 }],
    ['recenter', 'roll_only'],
    ['path', { waypoints: [{ yawRelativeDeg: -180, pitchDeg: -60, rollDeg: 20 }] }],
  ])

  for (const bad of [
    {},
    { yaw_delta_deg: 10, target_yaw_relative_deg: 20 },
    { velocity_yaw_dps: 10, duration_ms: 500, speed_deg_per_sec: 20 },
    { yaw_delta_deg: 250, pitch_delta_deg: 0 },
    { target_yaw_relative_deg: 90 },
    { target_pitch_deg: -80 },
    { target_pitch_deg: 130 },
    { velocity_yaw_dps: 90, velocity_pitch_dps: 90, duration_ms: 500 },
  ]) {
    await assert.rejects(move.execute(bad, { signal }))
  }
  const st = await load().get('pocket_status').execute({}, { signal })
  assert.equal(st.gimbalLimits.relativeDeltaDeg.yaw, 240)
  assert.deepEqual(st.gimbalLimits.hardwareControllableDeg.pan, [-235, 58])
  assert.deepEqual(st.gimbalLimits.hardwareControllableDeg.tilt, [-70, 120])
})

test('apply optionally registers static systemPrompt section with Pocket 3 form factor, visual centering rule, bounds, and guardrails', () => {
  const sections = []
  const tools = new Map()
  const ctx = {
    tools: { register: t => tools.set(t.name, t) },
    openpocket: { session: () => undefined },
    inject(deps, cb) {
      assert.deepEqual(deps, ['systemPrompt'])
      cb({
        systemPrompt: { section: spec => { sections.push(spec); return () => {} } },
        effect: fn => fn(),
      })
    },
  }
  apply(ctx)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'dsh-openpocket')
  assert.equal(sections[0].interpolate, false)
  const p1 = sections[0].text({ agent: { id: 'live' } })
  const p2 = sections[0].text({ agent: { id: 'other' } })
  // Static across calls so gimbal pose jitter never triggers repeated system-prompt appends.
  assert.equal(p1, p2)
  assert.match(p1, /手掌大小|三轴云台相机/)
  assert.match(p1, /80°.*48°/)
  assert.match(p1, /不做水平镜像/)
  assert.match(p1, /yaw_delta_deg < 0/)
  assert.match(p1, /\-235°.*\+58°/)
  assert.match(p1, /\-70°.*\+120°/)
  assert.match(p1, /肉轴/)
  assert.match(p1, /bash sleep/)
  for (const toolName of [
    'pocket_status', 'pocket_look', 'pocket_zoom', 'pocket_compare_frames', 'pocket_privacy_pause',
    'pocket_move_gimbal', 'pocket_stop_gimbal', 'pocket_gimbal_path', 'pocket_recenter',
    'pocket_gimbal_settings', 'pocket_camera_control', 'pocket_track_subject',
    'pocket_reconnect', 'pocket_diagnostics', 'pocket_fetch_media',
  ]) {
    assert.match(p1, new RegExp(toolName))
  }
  assert.match(p1, /\/pocket/)
  assert.match(p1, /OpenPocket/)
  assert.match(p1, /单条记录/)
  // Key tool schema clarity checks from live model feedback.
  const trackDesc = tools.get('pocket_track_subject').description
  assert.doesNotMatch(trackDesc, /02\/89|02\/A6|02\/A5/)
  assert.match(trackDesc, /auto-?tighten|tightens/i)
  assert.match(trackDesc, /tracking=locked.*tracking=sent.*tracking=stopped.*tracking=idle/s)
  const camDesc = tools.get('pocket_camera_control').description
  assert.match(camDesc, /0xd9/)
  assert.match(camDesc, /Mutually exclusive while ActiveTrack 6\.0 is locked.*exposure_mode="manual"/s)
  assert.match(trackDesc, /exposure_mode="manual".*0xe3/)
  const moveProps = tools.get('pocket_move_gimbal').parameters.properties
  assert.match(moveProps.yaw_delta_deg.description, /Mode 1 relative/)
  assert.match(moveProps.target_yaw_relative_deg.description, /Mode 2 absolute/)
  assert.match(moveProps.velocity_yaw_dps.description, /Mode 3 velocity/)
  const wpProps = tools.get('pocket_gimbal_path').parameters.properties.waypoints.items.properties
  assert.ok(wpProps.yaw_relative_deg.description && wpProps.pitch_deg.description && wpProps.dwell_ms.description)
})

test('pocket_diagnostics filters entries cleanly and pocket_reconnect handles live/hook states', async () => {
  const tools = new Map()
  let streaming = false
  let reconnectCalls = 0
  registerTools(
    { tools: { register: t => tools.set(t.name, t) } },
    () => streaming ? {
      epoch: 'e-live',
      status: () => ({
        ble: 'connected', rtmp: 'streaming', control: 'sta', activeInputs: ['camera_mic'],
        dsh: 'registered', modelLink: 'online', model: 'image', attitude: null,
        batteryPercent: 88, temperatureC: 36, overheat: false, watching: true,
      }),
      look: async () => { throw Error('unused') },
      move: async () => { throw Error('unused') },
      recenter: async () => { throw Error('unused') },
    } : undefined,
    {
      connectionStatus: () => ({
        stage: streaming ? 'connected' : 'error',
        panelOpen: true,
        reconnectAvailable: true,
        lastError: streaming ? null : { stage: 'ble-connect', code: 'BLE_DISCONNECTED', message: '相机蓝牙连接已断开。' },
      }),
      diagnostics: ({ limit, level, category }) => ({
        version: '1.0.0', buildTag: 'testbuild', startedAt: '2026-12-19T00:00:00Z', helperReady: true,
        totalCount: 3, returnedCount: 1,
        entries: [{ seq: 3, at: '2026-12-19T00:00:02Z', level: level ?? 'error', category: category ?? 'ble', event: 'link.lost', fields: { limit } }],
      }),
      async reconnect(_id, s) {
        s.throwIfAborted()
        reconnectCalls++
        streaming = true
        return { connected: true, stage: 'connected', message: 'ok' }
      },
    },
  )
  const before = await tools.get('pocket_status').execute({}, { signal })
  assert.equal(before.connectionStage, 'error')
  assert.equal(before.panelOpen, true)
  assert.equal(before.reconnectAvailable, true)
  assert.equal(before.lastError.code, 'BLE_DISCONNECTED')
  assert.equal(before.watching, false)

  const diag = await tools.get('pocket_diagnostics').execute({ limit: 10, level: 'error', category: 'ble' }, { signal })
  assert.equal(diag.entries[0].fields.limit, 10)
  await assert.rejects(tools.get('pocket_diagnostics').execute({ limit: 0 }, { signal }), /limit/)
  await assert.rejects(tools.get('pocket_diagnostics').execute({ level: 'debug' }, { signal }), /level/)
  await assert.rejects(tools.get('pocket_diagnostics').execute({ category: 'bogus' }, { signal }), /category/)

  const r1 = await tools.get('pocket_reconnect').execute({}, { signal })
  assert.equal(r1.connected, true)
  assert.equal(reconnectCalls, 1)
  assert.equal(r1.status.watching, true)
  assert.equal(r1.status.connectionStage, 'connected')

  const r2 = await tools.get('pocket_reconnect').execute({}, { signal })
  assert.equal(r2.connected, true)
  assert.equal(r2.alreadyConnected, true)
  assert.equal(reconnectCalls, 1)
})
