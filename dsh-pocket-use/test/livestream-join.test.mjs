import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { createLivestream } from '../lib/livestream.js'

const consent = {execute:true, confirmRisk:true}
const config = {receiver:'192.168.1.5', ssid:'fixture-name', password:'fixture-pass', resolution:'480p'}
const signal = () => new AbortController().signal

function camera(onWrite = () => {}) {
  let notify
  const events = []
  const link = {
    async subscribeNotifications(callback) { notify = callback; return () => { notify = undefined } },
    async armNotifications() {},
    async writeFFF5(bytes) {
      const frame = decodeDuml(bytes)
      const {cmdId, payload, seq} = frame
      events.push(cmdId === 0x47 ? 'join-' + seq.toString(16) :
        cmdId === 0xe1 ? (payload[0] === 1 ? 'exit' : 'enter') :
        cmdId === 0x8e ? (payload.at(-1) ? 'start' : 'stop') : cmdId.toString(16))
      const reply = (data, replySeq = seq) => notify('FFF5', encodeDuml({...frame, sender:frame.receiver,
        receiver:2, flags:0xc0, seq:replySeq, payload:Uint8Array.from(data)}))
      if (onWrite(frame,reply)) return
      if (cmdId === 0x45) reply([0,1])
      if (cmdId === 0x47) reply([0,0])
      if ([0xe1,0x78,0x8e].includes(cmdId)) reply([0])
    },
  }
  const pause = async ms => { events.push('pause-' + ms) }
  return {link, events, pause}
}
const joins = events => events.filter(e => e.startsWith('join-'))

test('entry settles before join, and a fast 01 rejection retries once with a fresh sequence', async t => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const c = camera((f, reply) => {
    if (f.cmdId !== 0x47) return
    if (f.seq === 0x8c01) {
      now += 5000
      reply([1,0])
      now += 2000   // Delayed write completion does not change when the camera answered.
    } else {
      reply([1,99], 0x8c01)   // A late first-attempt receipt cannot satisfy the retry.
      reply([0,0])
    }
    return true
  })
  const stream = createLivestream(c.link, undefined, {pause:c.pause})
  await stream.start(config, consent, signal())
  assert.equal(stream.state, 'streaming')
  assert.deepEqual(c.events.slice(c.events.indexOf('enter')),
    ['enter','pause-300','join-8c01','pause-1500','join-8c04','78','start'])
  await stream.stop(consent, signal())
  assert.deepEqual(c.events.slice(-2), ['stop','exit'])
  assert.equal(stream.needsStop, false)
})

test('persistent early join rejection preserves the final status and rollback writes only exit', async () => {
  const c = camera((f, reply) => {
    if (f.cmdId !== 0x47) return
    reply(f.seq === 0x8c01 ? [1,0] : [0,1])
    return true
  })
  const stream = createLivestream(c.link, undefined, {pause:c.pause})
  await assert.rejects(stream.start(config, consent, signal()), error =>
    error.code === 'WIFI_JOIN' && error.detail.status === 0 && error.detail.substatus === 1 &&
    /状态字节 0x00 0x01/.test(error.message))
  assert.deepEqual(joins(c.events), ['join-8c01','join-8c04'])
  assert.equal(stream.needsStop, true)
  c.events.length = 0
  await stream.stop(consent, signal())
  assert.deepEqual(c.events, ['exit'])
  assert.equal(stream.state, 'idle')
  assert.equal(stream.needsStop, false)
})

test('late, nontransient, malformed and write failures skip retry; configuration failure needs only exit', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  for (const [mode, code, reason] of [
    ['late','WIFI_JOIN','status'], ['second-byte','WIFI_JOIN','status'], ['other','WIFI_JOIN','status'],
    ['malformed','WIFI_JOIN','shape'], ['write','WIFI_JOIN','write'], ['config','RTMP_CONFIG','status'],
  ]) {
    const c = camera((f, reply) => {
      if (mode === 'config' && f.cmdId === 0x78) { reply([1]); return true }
      if (f.cmdId !== 0x47 || mode === 'config') return
      if (mode === 'write') throw Error(config.password)
      if (mode === 'late') now += 5001
      reply(mode === 'second-byte' ? [0,1] : mode === 'other' ? [2,0] : mode === 'malformed' ? [1,0,12] : [1,0])
      return true
    })
    const stream = createLivestream(c.link, undefined, {pause:c.pause})
    await assert.rejects(stream.start(config, consent, signal()), error => {
      assert.equal(error.code, code, mode)
      assert.equal(error.detail.reason, reason, mode)
      if (mode === 'malformed') assert.equal(error.detail.status, undefined)
      assert.equal(error.message.includes(config.password), false)
      return true
    })
    assert.deepEqual(joins(c.events), ['join-8c01'], mode)
    c.events.length = 0
    await stream.stop(consent, signal())
    assert.deepEqual(c.events, ['exit'], mode)
  }
})

test('late 0x01 0xff internal scan timeout retries once and succeeds on hidden or congested SSIDs', async t => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const c = camera((f, reply) => {
    if (f.cmdId !== 0x47) return
    if (f.seq === 0x8c01) {
      now += 30_900
      reply([1, 0xff])
    } else {
      reply([0, 0])
    }
    return true
  })
  const stream = createLivestream(c.link, undefined, { pause: c.pause })
  await stream.start(config, consent, signal())
  assert.equal(stream.state, 'streaming')
  assert.deepEqual(joins(c.events), ['join-8c01', 'join-8c04'])
  await stream.stop(consent, signal())
})

test('abort during entry settling or retry backoff stops further join writes and permits exit', async t => {
  for (const hold of [300,1500]) {
    let enteredWait
    const waiting = new Promise(resolve => { enteredWait = resolve })
    const nativeTimer = setTimeout
    const timer = t.mock.method(globalThis, 'setTimeout', (fn,ms,...args) => {
      if (ms === hold) enteredWait()
      return nativeTimer(fn,ms === 200 || ms === 300 && hold === 1500 ? 0 : ms,...args)
    })
    const c = camera((f, reply) => { if (f.cmdId === 0x47) { reply([1,0]); return true } })
    const stream = createLivestream(c.link)
    const cancel = new AbortController()
    try {
      const attempt = stream.start(config, consent, cancel.signal)
      await waiting
      cancel.abort(new Error(config.password))
      await assert.rejects(attempt, {code:'START_CANCELLED'})
      assert.deepEqual(joins(c.events), hold === 300 ? [] : ['join-8c01'])
      c.events.length = 0
      await stream.stop(consent, signal())
      assert.deepEqual(c.events, ['exit'])
    } finally { timer.mock.restore() }
  }
})

test('an attached active stream attempts exit even when stop is rejected and remains unconfirmed', async () => {
  const c = camera((f, reply) => { if (f.cmdId === 0x8e) { reply([3]); return true } })
  const stream = createLivestream(c.link, undefined, {pause:c.pause, alreadyStreaming:true})
  await assert.rejects(stream.stop(consent, signal()), {code:'STREAM_STOP'})
  assert.deepEqual(c.events.slice(-2), ['stop','exit'])
  assert.equal(stream.needsStop, true)
  assert.equal(stream.state, 'uncertain')
})

test('standalone stop takes over an unknown stream, then becomes idempotent after successful cleanup', async () => {
  const c = camera()
  const stream = createLivestream(c.link, undefined, {pause:c.pause})
  await stream.stop(consent, signal())
  assert.deepEqual(c.events.slice(-2), ['stop','exit'])
  c.events.length = 0
  await stream.stop(consent, signal())
  assert.deepEqual(c.events, [])
})
