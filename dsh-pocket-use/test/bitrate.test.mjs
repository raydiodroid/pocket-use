import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { checkEdgeCall } from '../lib/edge-policy.js'
import { createLivestream } from '../lib/livestream.js'
import { validateStreamConfig } from '../lib/stream-config.js'
import { createPocketPanel } from '../lib/ui-server.js'

const receiver = '192.168.1.23'
const config = { receiver, ssid: 'fixture', password: '', resolution: '720p' }
const consent = { execute: true, confirmRisk: true }

// Capture only the 08/78 command from an in-memory start sequence.
async function streamPayload(settings) {
  let notify
  const writes = []
  const stream = createLivestream({
    async subscribeNotifications(fn) { notify = fn; return () => { notify = undefined } },
    async armNotifications() {},
    async writeFFF5(raw) {
      const frame = decodeDuml(raw)
      if (frame.cmdSet === 0) return
      if (frame.cmdSet === 8 && frame.cmdId === 0x78) writes.push(raw.slice())
      const reply = frame.cmdId === 0x45 ? [0, 1] : frame.cmdId === 0x47 ? [0, 0] : [0]
      notify('FFF5', encodeDuml({ ...frame, sender: frame.receiver, receiver: 2,
        flags: 0xc0, payload: Uint8Array.from(reply) }))
    },
  }, undefined, { pause: async () => {} })
  const signal = AbortSignal.timeout(5000)
  await stream.start({ ...config, ...settings }, consent, signal)
  await stream.stop(consent, signal)
  assert.equal(writes.length, 1)
  assert.equal(checkEdgeCall('ble.write', { bytes: Buffer.from(writes[0]).toString('base64') },
    { localAddress: receiver }), true)
  return decodeDuml(writes[0]).payload
}

test('changing adaptive mode changes only 08/78 payload byte 7, preserving the target and adjacent fields', async () => {
  // 4321 exercises the public API beyond the UI presets.
  for (const bitrateKbps of [1000, 1500, 2000, 3000, 4000, 4321, 6000, 8000, 10000, 12000, 16000, 20000]) {
    const settings = { bitrateKbps, copy2Sd: true, fps: 30 }
    const fixed = await streamPayload({ ...settings, bitrateAdaptive: false })
    const adaptive = await streamPayload({ ...settings, bitrateAdaptive: true })
    assert.deepEqual([...fixed.slice(3, 12)], [4, bitrateKbps & 255, bitrateKbps >> 8, 3, 0, 3, 0, 0, 0])
    const expected = fixed.slice()
    expected[7] = 1
    assert.deepEqual(adaptive, expected)
  }
})

test('omitting the bitrate preserves the original per-resolution API defaults in both modes', async () => {
  for (const [resolution, target] of [['480p', 1500], ['720p', 2000], ['1080p', 4000]]) {
    for (const bitrateAdaptive of [undefined, true]) {
      const payload = await streamPayload({ resolution, bitrateAdaptive })
      assert.equal(payload[4] + payload[5] * 256, target)
      assert.equal(payload[7], bitrateAdaptive ? 1 : 0)
      assert.equal(payload[6], 2)
      assert.equal(payload[8], 2)
    }
  }
})

test('the panel accepts numeric targets with either flag and rejects malformed presets before connection', async t => {
  const panel = createPocketPanel()
  t.after(() => panel.close())
  const origin = 'http://127.0.0.1:31000'
  const deviceId = '00000000-0000-4000-8000-000000000005'
  const received = []
  panel.bindConnection({
    async interfaces() { return [{ name: 'fixture', address: receiver }] },
    async scan() { return [{ id: deviceId, name: 'Pocket 3', rssi: -42 }] },
    async connect({ bitrateKbps, bitrateAdaptive }) { received.push({ bitrateKbps, bitrateAdaptive }) },
    async stop() {},
  })
  const post = (route, data) => panel.handleLoopback(new Request(origin + '/api/' + route, {
    method: 'POST', body: JSON.stringify(data),
    headers: { origin, 'content-type': 'application/json', 'x-pocket-use-action': '1' },
  }))
  let generation = 0
  for (const pair of [{ bitrateKbps: 1000, bitrateAdaptive: false }, { bitrateKbps: 20000, bitrateAdaptive: true }]) {
    const scan = await (await post('scan', { generation })).json()
    const form = { generation: scan.generation, deviceId, localAddress: receiver, ssid: config.ssid,
      password: '', resolution: '720p', controlRoute: 'sta', requireNewPairing: false }
    const count = received.length
    for (const invalid of [
      ...[999, 20001, 3000.5, '3000', 'auto', null].map(bitrateKbps => ({ bitrateKbps })),
      ...['true', 1, null].map(bitrateAdaptive => ({ bitrateAdaptive })),
    ]) {
      assert.throws(() => validateStreamConfig({ ...config, ...invalid }), /Unsupported livestream preset/)
      assert.equal((await post('connect', { ...form, ...invalid })).status, 400)
    }
    assert.equal((await post('connect', { ...form, networkMode: 'ap', ssid: '', bitrateAdaptive: true })).status, 400)
    assert.equal(received.length, count)
    assert.equal((await post('connect', { ...form, ...pair })).status, 204)
    assert.deepEqual(received.at(-1), pair)
    assert.equal((await post('stop', {})).status, 204)
    const state = await (await panel.handleLoopback(new Request(origin + '/api/state'))).json()
    generation = state.connection.generation
  }
})
