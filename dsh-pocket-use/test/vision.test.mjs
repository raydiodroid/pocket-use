import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareVisionInput, selectVisionFrames } from '../lib/vision.js'

const now = { epoch: 'fixture', atMs: 2000 }
const endpoint = { model: 'fixture-vl', credentialRef: 'fixture-ref' }
const signal = new AbortController().signal
function frame(ptsMs, atMs = ptsMs, captureEarliestMs = atMs, epoch = now.epoch) {
  return { received: { epoch, atMs }, ptsMs, captureEarliestMs, jpeg: Uint8Array.of(0xff, 0xd8, 0xff, 0xd9) }
}

test('post-settle selection rejects late arrivals, equal/unknown bounds, old epochs, empty and future frames', () => {
  const valid = frame(1800, 1800, 1501)
  const invalid = [frame(1900, 1900, 1499), frame(1901, 1901, 1500), frame(1902, 1902, null),
    frame(1903, 1903, 1904), frame(1904, 1904, 1700, 'previous'), frame(2001),
    frame(1905, 1905, NaN), frame(NaN), { ...frame(1950), jpeg: new Uint8Array() }]
  assert.deepEqual(selectVisionFrames([valid, ...invalid], now, 1500, 'stable', 300), [valid])
  assert.deepEqual(selectVisionFrames([valid], now, 1500, 'recent', 100), [])
  assert.deepEqual(selectVisionFrames([valid], now, NaN, 'stable', 300), [])
  assert.deepEqual(selectVisionFrames([valid], now, null, 'stable', Infinity), [])
  assert.equal(selectVisionFrames([frame(1902, 1902, null)], now, null, 'stable', 300).length, 1)
})

test('recent is bounded, unique and in presentation order; stable selects the newest presented picture', () => {
  const pictures = Array.from({ length: 10 }, (_, i) => frame(1800 + i))
  const duplicate = frame(1806, 1950, 1650)
  const input = [duplicate, ...pictures.toReversed()]
  const recent = selectVisionFrames(input, now, 1500, 'recent', 300)
  assert.deepEqual(recent.map(f => f.ptsMs), pictures.slice(-8).map(f => f.ptsMs))
  assert.equal(recent[4], duplicate)
  assert.deepEqual(selectVisionFrames(input, now, 1500, 'stable', 300), pictures.slice(-1))
})

test('image input bypasses a configured VL; fallback sends selected frames through the host credential binding only', async () => {
  const frames = [frame(1900)]
  assert.deepEqual(await prepareVisionInput(frames, true, endpoint, assert.fail, signal), { kind: 'image', frames })
  const result = await prepareVisionInput(frames, false, endpoint, async (binding, images, forwarded) => {
    assert.equal(binding, endpoint)
    assert.equal(images, frames)
    assert.equal(forwarded, signal)
    return '  红杯  '
  }, signal)
  assert.deepEqual(result, { kind: 'vl-fallback', text: '红杯' })
  for (const [binding, caption] of [[null, assert.fail], [{ model: 'm', credentialRef: ' ' }, assert.fail],
    [endpoint, undefined]]) {
    const missing = await prepareVisionInput(frames, false, binding, caption, signal)
    assert.equal(missing.kind, 'unavailable')
    assert.match(missing.message, /切换到支持图像输入的模型/)
  }
})

test('empty frames or captions, cancellation, and failed VL calls never yield image evidence', async () => {
  const frames = [frame(1900)]
  await assert.rejects(prepareVisionInput([], true, endpoint, assert.fail, signal), /采集时序/)
  await assert.rejects(prepareVisionInput(frames, false, endpoint, async () => ' ', signal), /未返回/)
  await assert.rejects(prepareVisionInput(frames, false, endpoint, async () => { throw Error('private data') }, signal),
    error => !error.message.includes('private data') && error.message.includes('转述失败'))
  const controller = new AbortController()
  await assert.rejects(prepareVisionInput(frames, false, endpoint, async () => {
    controller.abort()
    return 'stale'
  }, controller.signal), { name: 'AbortError' })
})
