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

test('Cordis activation registers twelve semantic tools with no bridge', async () => {
  assert.deepEqual(inject, ['tools'])
  const tools = load()
  assert.deepEqual([...tools.keys()].sort(), [
    'pocket_camera_control', 'pocket_compare_frames', 'pocket_gimbal_path', 'pocket_gimbal_settings', 'pocket_look',
    'pocket_move_gimbal', 'pocket_privacy_pause', 'pocket_recenter', 'pocket_status',
    'pocket_stop_gimbal', 'pocket_track_subject', 'pocket_zoom',
  ])
  const status = await tools.get('pocket_status').execute({}, { signal })
  assert.equal(status.attitude, null)
  assert.deepEqual(status.activeInputs, [])
  assert.equal(status.rtmp, 'stopped')
  assert.equal(status.steerCurve, 'progressive')
  assert.equal(status.privacyPaused, false)
  for (const [name, args] of [
    ['pocket_look', {}],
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
  await assert.rejects(tools.get('pocket_recenter').execute({ mode: 'raw' }, { signal }), /center or selfie/)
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

test('pocket_move_gimbal and pocket_gimbal_settings expose bounded rotation speed (5..90 deg/s and presets)', async () => {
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
  assert.equal(idle.rotationSpeedDegPerSec, 30)
  assert.deepEqual(idle.rotationSpeedBounds, {
    minDegPerSec: 5, maxDegPerSec: 90, presets: { slow: 10, normal: 30, fast: 60, turbo: 90 },
  })

  // Valid continuous speed and preset forwarding
  await moveTool.execute({ yaw_delta_deg: 10, pitch_delta_deg: 0, speed_deg_per_sec: 45 }, { signal })
  await moveTool.execute({ yaw_delta_deg: -5, pitch_delta_deg: 2, speed_preset: 'turbo' }, { signal })
  assert.deepEqual(moveCalls, [
    [10, 0, signal, 45],
    [-5, 2, signal, 90],
  ])
  await gimbalTool.execute({ rotation_speed_deg_per_sec: 15 }, { signal })
  await gimbalTool.execute({ rotation_speed_preset: 'fast' }, { signal })
  assert.deepEqual(settingsCalls, [
    { rotationSpeedDegPerSec: 15 },
    { rotationSpeedDegPerSec: 60 },
  ])

  // Strict lower/upper bounds and conflict rejections
  for (const bad of [
    { ...delta, speed_deg_per_sec: 4.9 },
    { ...delta, speed_deg_per_sec: 90.1 },
    { ...delta, speed_deg_per_sec: NaN },
    { ...delta, speed_preset: 'ludicrous' },
    { ...delta, speed_deg_per_sec: 30, speed_preset: 'normal' },
  ]) {
    await assert.rejects(moveTool.execute(bad, { signal }), /between 5 and 90|finite|Invalid speed_preset|not both/)
  }
  for (const bad of [
    { rotation_speed_deg_per_sec: 2 },
    { rotation_speed_deg_per_sec: 120 },
    { rotation_speed_preset: 'warp' },
    { rotation_speed_deg_per_sec: 30, rotation_speed_preset: 'fast' },
  ]) {
    await assert.rejects(gimbalTool.execute(bad, { signal }), /between 5 and 90|Invalid rotation_speed_preset|not both/)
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
