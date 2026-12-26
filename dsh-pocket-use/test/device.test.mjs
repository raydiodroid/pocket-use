import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createLivestream } from '../lib/livestream.js'
import { ackPacket, commandPacket, handshakePacket, openDatalink, parseDatagram } from '../lib/datalink.js'
import { buildCommand, readQueryReply } from '../lib/commands.js'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { mountPocket } from '../lib/runtime.js'
import { mockBridge } from '../lib/mock.js'
import { socketPeer } from './fixtures/sta-peer.mjs'
import { createPocketHost } from 'dsh-pocket-use'

const root = new URL('../../', import.meta.url)
const hex = bytes => Buffer.from(bytes).toString('hex')
const ok = { execute: true, confirmRisk: true }
const signal = () => new AbortController().signal
const config = { receiver: '192.168.1.23', ssid: 'fixture', password: 'synthetic', resolution: '480p' }
const vectors = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, asyncio
from tools import gate_0_1 as g, udp_datalink as u
async def vectors():
    queue = asyncio.Queue()
    peer = g.SyntheticCamera(queue)
    pair = []
    async def send(frame):
        pair.append(frame.hex())
        await peer.write(frame)
    import contextlib, io
    with contextlib.redirect_stdout(io.StringIO()):
        await g.pair(send, queue, delay=lambda _: asyncio.sleep(0))
    def encode(entries):
        return [g.live.frame_for(e, 0x8c00+i).hex() for i,e in enumerate(entries)]
    identity = g.duml.build(2,1,0x3456,0x40,0,1)
    return dict(pair=pair, stop=encode(g.live.build_sequence('',stop_only=True)),
        low=encode(g.start_entries('192.168.1.23','fixture','synthetic','480p',1500)),
        high=encode(g.start_entries('192.168.1.23','fixture','synthetic','720p',2000)),
        handshake=u.build_default_handshake_datagram(0x1234,0).hex(),
        ack=u.build_status_ack_datagram(0x1234,0,0x18,0x28,8,0x10,pkt_type=4).hex(),
        command=u.build_datagram(5,0x1234,0x10,0x28,1,identity).hex(),
        status=u.build_status_ack_datagram(0x1234,0,0x18,0x28,8,0x10,piggyback=identity).hex())
print(json.dumps(asyncio.run(vectors())))
`], { cwd: root, encoding:'utf8' }))

function ble(failOnJoin = false, overrideReply = () => undefined) {
  let receive, count = 0
  const writes = []
  const link = {
    async subscribeNotifications(cb) { count++; receive = cb; return () => { count--; receive = undefined } },
    async armNotifications() {},
    async writeFFF5(data) {
      const f = decodeDuml(data)
      writes.push(hex(data))
      const reply = (payload, patch = {}, channel = 'FFF4') => {
        const r = encodeDuml({ ...f, sender:f.receiver, receiver:2, flags:0xc0, payload:Uint8Array.from(payload), ...patch })
        receive(channel, r.slice(0, 5)); receive(channel, r.slice(5))
      }
      if (f.cmdSet === 7 && f.cmdId === 0x45) {
        reply([1], { flags:0x40, cmdId:0x46, seq:7 }, 'FFF5') // cross-channel early camera approval
        reply([0,2], {receiver:1}); reply([0,2], {seq:0x100}); reply([0,2], {version:2}); reply([0,2])
      } else if (f.cmdId === 0x47) {
        if (failOnJoin) throw new Error(config.ssid + ':' + config.password)
        reply([0,0])
      } else if ([0xe1,0x78,0x8e].includes(f.cmdId)) reply(overrideReply(f) ?? [0])
    },
  }
  return { link, writes, count:()=>count }
}

test('both low-power pair/start/stop sequences match the Python controllers byte for byte', async () => {
  await Promise.all([['480p',vectors.low],['720p',vectors.high]].map(async ([resolution, expected]) => {
    const mock = ble(), stream = createLivestream(mock.link)
    await stream.start({...config, resolution}, ok, signal())
    assert.equal(stream.state,'streaming')
    assert.deepEqual(mock.writes,[...vectors.pair,...expected])
    mock.writes.length = 0
    await stream.stop(ok, signal())
    assert.deepEqual(mock.writes,[...vectors.stop])
    assert.equal(stream.state,'idle')
    assert.equal(mock.count(),0)
  }))
})

test('startup requires consent, validates the private receiver, and redacts BLE errors', async () => {
  const mock = ble(true), stream = createLivestream(mock.link)
  await assert.rejects(stream.start(config,{},signal()), /confirmation/)
  assert.throws(() => stream.start({...config,receiver:'8.8.8.8'},ok,signal()), /private receiver/)
  assert.equal(mock.writes.length,0)
  await assert.rejects(stream.start(config,ok,signal()), e=>e.code==='WIFI_JOIN' && e.detail.reason==='write' && !e.message.includes(config.password) && !e.message.includes(config.ssid))
  assert.equal(mock.count(),0)
  assert.equal(mock.writes.length,vectors.pair.length+2)
  assert.equal(stream.state,'uncertain')
})

test('host start waits for both current media tracks after the start receipt', async () => {
  const m = mockBridge(), camera = ble()
  let confirmStart, disconnected = false
  const starting = new Promise(resolve => { confirmStart = resolve })
  const write = camera.link.writeFFF5
  camera.link.disconnect = async () => { disconnected = true }
  camera.link.writeFFF5 = async bytes => {
    const frame = decodeDuml(bytes)
    if (frame.cmdId === 0x8e && frame.payload.at(-1) === 1) {
      publishVideo(); publishAudio()
      confirmStart()
    }
    return write(bytes)
  }
  m.bridge.ble.connect = async () => camera.link
  const host = createPocketHost({attachments:{}, pocketUsePlatform:{bridge:m.bridge,
    acceptsImages:()=>true, resolveCredential:()=>({}), speechProvider:{outputRateHz:24000}}})
  const publishVideo = () => m.frame({received:m.bridge.lifecycle.now(),jpeg:Uint8Array.of(255,216,255,217),ptsMs:0,captureEarliestMs:0})
  const publishAudio = () => m.pcm({source:'camera_mic',received:m.bridge.lifecycle.now(),
    channels:1,sampleRateHz:48000,pcm:new Uint8Array(2)})
  const activation = host.start({...config,...ok,sessionId:'main',deviceId:'fixture'})
  await starting
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.session('main'), undefined)
  publishVideo()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.session('main'), undefined)
  publishAudio()
  await activation
  assert.equal(host.session('main').status().rtmp,'streaming')
  await host.stop()
  assert.equal(host.session('main'),undefined)
  assert.equal(disconnected,true)
  assert.deepEqual(camera.writes,[...vectors.pair,...vectors.low,...vectors.stop])
  assert.equal(camera.count(),0)
  await host.dispose()
})

test('a pending grant or stuck native write has a cancellable lifetime and cannot advance the sequence', async () => {
  const mock = ble(), cancel = new AbortController()
  let release
  mock.link.armNotifications = async () => new Promise(ok => { release=ok })
  const stream = createLivestream(mock.link)
  const attempt = stream.start(config, ok, cancel.signal)
  await new Promise(resolve => setImmediate(resolve))
  cancel.abort(new Error(config.password))
  await assert.rejects(attempt, {code:'START_CANCELLED'})
  release(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(mock.writes.length,0)
  assert.equal(mock.count(),0)
})

test('Datalink handshake, 34-byte ACK and routed DUML match the Python vectors', () => {
  const frame = buildCommand({kind:'readCameraVersion'},0x3456)
  assert.equal(hex(handshakePacket(0x1234)),vectors.handshake)
  assert.equal(hex(ackPacket(0x1234,0x18,0x28,8,0x10)),vectors.ack)
  assert.equal(hex(commandPacket(0x1234,0x10,0x28,1,frame)),vectors.command)
  const status = Buffer.from(vectors.status,'hex')
  assert.equal(hex(parseDatagram(status).content),hex(frame))
  for (let index=0; index<8; index++) {
    const bad=Buffer.from(status); bad[index]^=1; assert.equal(parseDatagram(bad),null)
  }
  assert.equal(parseDatagram(status.subarray(1)),null)
  const large = commandPacket(1,0x10,8,1,new Uint8Array(1300))
  assert.equal(parseDatagram(large).content.length,1300)
})

test('STA requires matched PP-101 identity and closes its joined session on rejection or cancellation', async () => {
  const bad=socketPeer('other'), good=socketPeer()
  await assert.rejects(openDatalink(bad.socket,ok,signal(),()=>{},()=>{}),{code:'STA_IDENTITY'})
  assert.equal(bad.sent.length,1); assert.ok(bad.closed())
  const cancel=new AbortController(), got=[]
  const link=await openDatalink(good.socket,ok,cancel.signal,bytes=>got.push(decodeDuml(bytes)),()=>{})
  await link.write(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},77),signal())
  assert.equal(got[0].seq,77)
  cancel.abort()
  await assert.rejects(link.write(buildCommand({kind:'readCameraVersion'},3),signal()))
  await link.close()
  assert.ok(good.closed())
})

test('STA rejects an unrecognized handshake before issuing the model query',async()=>{
  let incoming,closed=false,writes=0
  const socket={onDatagram(fn){incoming=fn;return ()=>{}},async close(){closed=true},async send(raw){
    writes++
    const refused=raw.slice(0,9)
    refused[0]=9;refused[6]=0x80;refused[7]=refused.subarray(0,7).reduce((a,b)=>a^b);refused[8]=0
    incoming(refused)
  }}
  await assert.rejects(openDatalink(socket,ok,signal(),()=>{},()=>{}),{code:'STA_HANDSHAKE'})
  assert.ok(closed);assert.equal(writes,1)
})

test('read-only parsers correlate address, sequence, reply flag and field lengths', () => {
  const f=decodeDuml(buildCommand({kind:'readWifiCountry'},3))
  const r={...f,sender:7,receiver:2,flags:0xc0,payload:Uint8Array.of(0,2,67,78)}
  assert.deepEqual(readQueryReply('readWifiCountry',3,r),{kind:'country',code:'CN'})
  for (const patch of [{receiver:7},{sender:1},{version:2},{cmdId:0x18},{seq:9},{flags:0x40},{payload:Uint8Array.of(0)}])
    assert.equal(readQueryReply('readWifiCountry',3,{...r,...patch}),null)
  assert.throws(()=>buildCommand({kind:'raw',cmdId:0x19},3))
})

test('mounted STA motion uses only verified Datalink and returns a post-settle image', async () => {
  const m=mockBridge(), sta=socketPeer(), ctrl=signal()
  const link=await m.bridge.ble.connect('fixture',ctrl)
  const media=await m.bridge.rtmp.listen({},ctrl)
  media.openStaControl=async()=>sta.socket
  const services={status:()=>({rtmp:'streaming',control:'sta',ble:'disconnected'}),interruptMotion(){},
    emit(){},quiet:()=>true,report(){},image:async()=> {
      m.advance(1); const now=m.bridge.lifecycle.now()
      return {epoch:now.epoch,captureEarliestMs:now.atMs,receivedAtMs:now.atMs,
        attachment:{attachmentId:'f',width:2,height:2,bytes:4,mediaType:'image/jpeg'}}
    } }
  const app=await mountPocket(m.bridge,link,media,services,{}, { ...ok,controlRoute:'sta',delayMs:0,jitterMs:0 })
  function pose(seq,advance,yaw) {
    m.advance(advance); const payload=new Uint8Array(12); payload[6]=2
    new DataView(payload.buffer).setInt16(8,yaw*10,true)
    sta.sendFrame(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq,flags:0,payload}),1)
  }
  pose(1,1,0)
  const moving=app.session.move(5,0,ctrl)
  pose(2,250,-3); pose(3,250,-5); pose(4,100,-5); pose(5,100,-5)
  const result=await moving
  assert.ok(result.frame.captureEarliestMs>result.settled.atMs)
  const angles = sta.sent.filter(f=>f.cmdId===0x14)
  assert.equal(angles.length,1)
  assert.equal(new DataView(angles[0].payload.buffer, angles[0].payload.byteOffset).getInt16(0, true), -50)
  assert.equal(m.writes.length,0)
  await app.stop()
})

test('graceful stop keeps RTMP media listener alive until camera stop/exit completes', async () => {
  const m = mockBridge(), ctrl = signal(), order = []
  const link = await m.bridge.ble.connect('fixture', ctrl)
  const media = await m.bridge.rtmp.listen({}, ctrl)
  const origMediaStop = media.stop.bind(media)
  media.stop = async () => { order.push('media.stop'); return origMediaStop() }
  link.disconnect = async () => { order.push('ble.disconnect') }
  const services = {
    status: () => ({ rtmp: 'streaming', control: 'ble', ble: 'connected' }),
    interruptMotion() {}, emit() {}, quiet: () => true, report() {},
    async stopCameraStream() {
      order.push('camera.stop.start')
      await new Promise(resolve => setTimeout(resolve, 10))
      order.push('camera.stop.done')
    },
    image: async () => { throw new Error('unused') },
  }
  const app = await mountPocket(m.bridge, link, media, services, {}, { ...ok, controlRoute: 'ble', delayMs: 0, jitterMs: 0 })
  await app.stop(true)
  assert.deepEqual(order, ['camera.stop.start', 'camera.stop.done', 'media.stop', 'ble.disconnect'])
})

test('live stop falls back to re-pairing once if 02/8E rejects on an already-paired link', async () => {
  let stopAttempts = 0
  const mock = ble(false, f => {
    if (f.cmdId === 0x8e && f.payload.at(-1) === 0) {
      stopAttempts++
      return stopAttempts === 1 ? [0xe4] : [0]
    }
  })
  const stream = createLivestream(mock.link)
  await stream.start(config, ok, signal())
  mock.writes.length = 0
  await stream.stop(ok, signal())
  assert.equal(stopAttempts, 2)
  assert.deepEqual(mock.writes, [vectors.stop[0], ...vectors.pair, ...vectors.stop])
  assert.equal(stream.state, 'idle')
})

test('live stop re-pairs immediately when STA takeover or age invalidates BLE pairing, and bounds direct 02/8E probe to 2 s', async t => {
  const pause = async () => {}
  // 1) STA takeover invalidates BLE pairing -> straight to pair + stop + exit without wasted 02/8E probe.
  const staMock = ble()
  const staStream = createLivestream(staMock.link, undefined, { pause })
  await staStream.start(config, ok, signal())
  staStream.invalidatePairing()
  staMock.writes.length = 0
  await staStream.stop(ok, signal())
  assert.deepEqual(staMock.writes, [...vectors.pair, ...vectors.stop])
  assert.equal(staStream.state, 'idle')

  // 2) Aged BLE pairing (> 60 s) -> straight to pair + stop + exit without waiting on stale BLE session.
  let now = 1000
  const nowMock = t.mock.method(performance, 'now', () => now)
  try {
    const agedMock = ble()
    const agedStream = createLivestream(agedMock.link, undefined, { pause })
    await agedStream.start(config, ok, signal())
    now += 61_000
    agedMock.writes.length = 0
    await agedStream.stop(ok, signal())
    assert.deepEqual(agedMock.writes, [...vectors.pair, ...vectors.stop])
    assert.equal(agedStream.state, 'idle')
  } finally { nowMock.mock.restore() }

  // 3) Fresh BLE link where camera silently ignores direct 02/8E -> fast 2 s probe timeout, then re-pair + stop.
  const silentMock = ble()
  let droppedFirst = false
  const origWrite = silentMock.link.writeFFF5
  silentMock.link.writeFFF5 = async bytes => {
    const frame = decodeDuml(bytes)
    if (frame.cmdId === 0x8e && frame.payload.at(-1) === 0 && !droppedFirst) {
      droppedFirst = true
      silentMock.writes.push(hex(bytes))
      return
    }
    return origWrite(bytes)
  }
  const seenTimeouts = []
  const origTimeout = AbortSignal.timeout
  const timeoutMock = t.mock.method(AbortSignal, 'timeout', ms => {
    seenTimeouts.push(ms)
    if (ms === 2000) {
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('fast-probe-timeout', 'TimeoutError')), 5)
      return c.signal
    }
    return origTimeout.call(AbortSignal, ms)
  })
  try {
    const silentStream = createLivestream(silentMock.link, undefined, { pause })
    await silentStream.start(config, ok, signal())
    silentMock.writes.length = 0
    seenTimeouts.length = 0
    await silentStream.stop(ok, signal())
    assert.equal(seenTimeouts[1], 2000)
    assert.deepEqual(silentMock.writes, [vectors.stop[0], ...vectors.pair, ...vectors.stop])
    assert.equal(silentStream.state, 'idle')
  } finally { timeoutMock.mock.restore() }
})

test('mountPocket notifies staControlOpened when STA datalink is activated', async () => {
  const m = mockBridge(), ctrl = signal()
  const link = await m.bridge.ble.connect('fixture', ctrl)
  const media = await m.bridge.rtmp.listen({}, ctrl)
  const sta = socketPeer()
  media.openStaControl = async () => sta.socket
  let staNotified = 0
  const services = {
    status: () => ({ rtmp: 'streaming', control: 'sta', ble: 'connected' }),
    interruptMotion() {}, emit() {}, quiet: () => true, report() {},
    staControlOpened() { staNotified++ },
    image: async () => { throw new Error('unused') },
  }
  const app = await mountPocket(m.bridge, link, media, services, {}, { ...ok, controlRoute: 'sta', delayMs: 0, jitterMs: 0 })
  assert.equal(staNotified, 1)
  await app.stop()
})

test('platform write policy permits both complete Python start/stop transcripts and pins their RTMP receiver',async()=>{
  const {checkEdgeCall}=await import('../lib/edge-policy.js')
  const selection={enable:true,deviceId:'fixture',localAddress:config.receiver}
  for(const h of [...vectors.pair,...vectors.low,...vectors.high,...vectors.stop]){
    const bytes=Buffer.from(h,'hex').toString('base64')
    assert.equal(checkEdgeCall('ble.write',{bytes},selection),true)
    if(decodeDuml(Buffer.from(h,'hex')).cmdId===0x78)
      assert.equal(checkEdgeCall('ble.write',{bytes},{...selection,localAddress:'192.168.1.24'}),false)
  }
  const staWrap = frame => Buffer.from(commandPacket(1, 0x10, 8, 1, frame)).toString('base64')
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'recenter',mode:'selfie'},1))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'recenter',mode:'pitch_only'},1))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'recenter',mode:'roll_only'},1))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'angle',yawDeg:-10,pitchDeg:0,maxRateDps:30},2))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'angle',yawDeg:45,pitchDeg:-30,rollDeg:20,maxRateDps:90},3))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'angle',yawDeg:45,pitchDeg:0,maxRateDps:5},4))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'gimbalVelocity',yawDps:30,pitchDps:-15,rollDps:5,enable:true},4))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'gimbalVelocity',yawDps:120,pitchDps:0,rollDps:0,enable:true},4))},selection),true)
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(buildCommand({kind:'gimbalVelocity',yawDps:0,pitchDps:0,rollDps:0,enable:false},4))},selection),true)
  // Upper angle, speed & 0.2s shock floor enforcement: 46° yaw, 45°/0.1s (450°/s), 45°+30°/0.2s (>120°/s), 5°/0.1s (<0.2s floor), >120°/s (>2592 wire) velocity rejected.
  const tooFar = encodeDuml({sender:2,receiver:4,seq:5,flags:0x40,cmdSet:4,cmdId:0x14,payload:Uint8Array.of(0xcc,0x01,0,0,0,0,4,10)})
  const tooFast = encodeDuml({sender:2,receiver:4,seq:5,flags:0x40,cmdSet:4,cmdId:0x14,payload:Uint8Array.of(0xc2,0x01,0,0,0,0,4,1)})
  const diagTooFast = encodeDuml({sender:2,receiver:4,seq:6,flags:0x40,cmdSet:4,cmdId:0x14,payload:Uint8Array.of(0xc2,0x01,0,0,0x2c,0x01,4,2)})
  const subFloor = encodeDuml({sender:2,receiver:4,seq:7,flags:0x40,cmdSet:4,cmdId:0x14,payload:Uint8Array.of(0x32,0,0,0,0,0,4,1)})
  const velAxisTooFast = encodeDuml({sender:2,receiver:4,seq:9,flags:0x40,cmdSet:4,cmdId:0x0c,payload:Uint8Array.of(0x21,0x0a,0,0,0,0,0xc1,0)}) // 2593 > 2592
  const velDiagTooFast = encodeDuml({sender:2,receiver:4,seq:10,flags:0x40,cmdSet:4,cmdId:0x0c,payload:Uint8Array.of(0,0,0x6c,0x07,0x6c,0x07,0xc1,0)}) // 1900^2+1900^2 > 2592^2
  // Lower speed enforcement: 10°/2.1s (4.76°/s < 5°/s) rejected.
  const tooSlow = encodeDuml({sender:2,receiver:4,seq:8,flags:0x40,cmdSet:4,cmdId:0x14,payload:Uint8Array.of(0x64,0,0,0,0,0,4,21)})
  for (const bad of [tooFar, tooFast, diagTooFast, subFloor, tooSlow, velAxisTooFast, velDiagTooFast]) {
    assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(bad)},selection),false)
  }
  for (const cmd of [
    { kind: 'gimbalMode', mode: 'fpv' },
    { kind: 'gimbalTiltLock', locked: true },
    { kind: 'gimbalSpeed', speed: 'fast' },
    { kind: 'takePhoto' },
    { kind: 'recordVideo', start: true },
    { kind: 'photoRatio', ratio: '16:9' },
    { kind: 'photoRatio', ratio: '1:1' },
    { kind: 'exposureMode', mode: 'manual' },
    { kind: 'iso', iso: 800 },
    { kind: 'whiteBalance', mode: 'custom', kelvin: 5600 },
    { kind: 'ev', ev: -1.0 },
    { kind: 'colorProfile', profile: 'dlog_m' },
    { kind: 'digitalZoom', zoom: 2.5 },
    { kind: 'medTele', enabled: true },
    { kind: 'trackBox', requestId: 1, centerX: 0.5, centerY: 0.5, width: 0.25, height: 0.3 },
    { kind: 'trackBox', requestId: 2, centerX: 0.5, centerY: 0.5, width: 0.02, height: 0.02 },
    { kind: 'stopTracking' },
    { kind: 'readTrackingStatus' },
    { kind: 'readRtmpConfig' },
  ]) {
    assert.equal(checkEdgeCall('sta.send', { bytes: staWrap(buildCommand(cmd, 10)) }, selection), true, cmd.kind)
  }
  const badTrackBox = new Uint8Array(21); badTrackBox[0] = 1; badTrackBox[3] = 1
  new DataView(badTrackBox.buffer).setFloat32(5, 1.5, true)
  assert.equal(checkEdgeCall('sta.send', { bytes: staWrap(encodeDuml({ sender: 2, receiver: 1, seq: 13, flags: 0x40, cmdSet: 2, cmdId: 0xa6, payload: badTrackBox })) }, selection), false)
  assert.equal(checkEdgeCall('sta.send', { bytes: staWrap(encodeDuml({ sender: 2, receiver: 1, seq: 14, flags: 0x40, cmdSet: 2, cmdId: 0xa5, payload: Uint8Array.of(1) })) }, selection), false)
  const formatSd = encodeDuml({sender:2,receiver:1,seq:11,flags:0x40,cmdSet:2,cmdId:0x72,payload:Uint8Array.of(0)})
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(formatSd)},selection),false)
  const badRatio = encodeDuml({sender:2,receiver:1,seq:16,flags:0x40,cmdSet:2,cmdId:0x12,payload:Uint8Array.of(0,2)})
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(badRatio)},selection),false)
  const zoomOver = encodeDuml({sender:2,receiver:1,seq:12,flags:0x40,cmdSet:2,cmdId:0xb8,payload:Uint8Array.of(0x0a,0x4e,0xe8,0x03)})
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(zoomOver)},selection),false)
  const zoomUnder = encodeDuml({sender:2,receiver:1,seq:15,flags:0x40,cmdSet:2,cmdId:0xb8,payload:Uint8Array.of(0x0a,0x4e,0x64,0x00)})
  assert.equal(checkEdgeCall('sta.send',{bytes:staWrap(zoomUnder)},selection),false)
  const { validateStreamConfig } = await import('../lib/stream-config.js')
  validateStreamConfig({ ...config, resolution: '1080p', fps: 30, bitrateKbps: 6000 })
  validateStreamConfig({ ...config, resolution: '1080p', fps: 30, bitrateKbps: 20000, bitrateAdaptive: true, copy2Sd: true })
  const url = new TextEncoder().encode(`rtmp://${config.receiver}:1935/live/pocket`)
  const fhd30 = encodeDuml({
    sender: 2, receiver: 8, seq: 20, flags: 0x40, cmdSet: 8, cmdId: 0x78,
    payload: Uint8Array.of(0, 11 + url.length, 0, 0x0a, 6000 & 255, 6000 >> 8, 2, 0, 3, 0, 0, 0, url.length, 0, ...url),
  })
  assert.equal(checkEdgeCall('ble.write', { bytes: Buffer.from(fhd30).toString('base64') }, selection), true)
  const highRate = encodeDuml({
    sender: 2, receiver: 8, seq: 22, flags: 0x40, cmdSet: 8, cmdId: 0x78,
    payload: Uint8Array.of(0, 11 + url.length, 0, 0x0a, 20000 & 255, 20000 >> 8, 3, 1, 3, 0, 0, 0, url.length, 0, ...url),
  })
  assert.equal(checkEdgeCall('ble.write', { bytes: Buffer.from(highRate).toString('base64') }, selection), true)
  const badRate = encodeDuml({
    sender: 2, receiver: 8, seq: 21, flags: 0x40, cmdSet: 8, cmdId: 0x78,
    payload: Uint8Array.of(0, 11 + url.length, 0, 0x0a, 20001 & 255, 20001 >> 8, 2, 0, 3, 0, 0, 0, url.length, 0, ...url),
  })
  assert.equal(checkEdgeCall('ble.write', { bytes: Buffer.from(badRate).toString('base64') }, selection), false)
})

test('a lost start receipt still triggers an authorized stop and exit before disconnect',async()=>{
  const m=mockBridge(),camera=ble(),send=camera.link.writeFFF5
  let stoppedBeforeClose=false
  camera.link.writeFFF5=async raw=>{
    const f=decodeDuml(raw)
    if(f.cmdId===0x8e && f.payload.at(-1)===1)throw Error('lost start acknowledgement')
    return send(raw)
  }
  camera.link.disconnect=async()=>{stoppedBeforeClose=camera.writes.at(-1)===vectors.stop.at(-1)}
  m.bridge.ble.connect=async()=>camera.link
  const host=createPocketHost({attachments:{},pocketUsePlatform:{bridge:m.bridge,acceptsImages:()=>true,
    speechProvider:{outputRateHz:24000},resolveCredential:()=>({})}})
  await assert.rejects(host.start({...ok,...config,sessionId:'main',deviceId:'fixture'}))
  assert.equal(stoppedBeforeClose,true)
  assert.deepEqual(camera.writes.slice(-vectors.stop.length),vectors.stop)
  await host.dispose()
})

test('STA datalink auto-replies to 48->02 00/81 poll, retransmits lost pktType=5 on NAK/timeout, and logs wire diagnostics', async () => {
  const { appIdentityReplyFrame, appIdentityReplyPayload } = await import('../lib/datalink.js')
  const { checkEdgeCall } = await import('../lib/edge-policy.js')
  let receive, sessionId
  const rawSent = []
  const traces = []
  let dropFirstAngle = true
  function statusPkt(peerAck, peerHead, nakBits, piggy = new Uint8Array(0)) {
    const bmpLen = Math.ceil(nakBits / 4)
    const out = new Uint8Array(34 + bmpLen + piggy.length)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, out.length | 0x8000, true)
    dv.setUint16(2, sessionId, true)
    dv.setUint16(4, 0, true)
    out[6] = 1
    for (let i = 0; i < 7; i++) out[7] ^= out[i]
    dv.setUint16(8, 8, true); dv.setUint16(10, 8, true)
    dv.setUint16(16, 8, true); dv.setUint16(18, 8, true)
    dv.setUint16(24, peerAck, true); dv.setUint16(26, peerHead, true)
    dv.setUint16(28, nakBits, true)
    dv.setUint16(32 + bmpLen, piggy.length, true)
    out.set(piggy, 34 + bmpLen)
    return out
  }
  const socket = {
    onDatagram(cb) { receive = cb; return () => { receive = undefined } },
    async close() {},
    async send(raw) {
      const d = parseDatagram(raw)
      rawSent.push({ d, raw: raw.slice() })
      if (d.baseKind === 0) {
        sessionId = d.session
        const rsp = raw.slice(0, 9); rsp[0] = 9; rsp[6] = 0x80
        rsp[7] = rsp.subarray(0, 7).reduce((a, b) => a ^ b); rsp[8] = 1
        receive(rsp)
      } else if (d.baseKind === 5) {
        const f = decodeDuml(d.content)
        if (f.cmdSet === 0 && f.cmdId === 1) {
          const payload = new Uint8Array(18); payload.set(new TextEncoder().encode('PP-101'), 2)
          receive(statusPkt(d.seq, d.seq, 0, encodeDuml({ ...f, sender: 1, receiver: 2, flags: 0xc0, payload })))
        } else if (f.cmdSet === 4 && f.cmdId === 0x14) {
          if (dropFirstAngle) {
            dropFirstAngle = false
            // Simulate lost packet: camera keeps peerAck at 0x0010 and signals NAK.
            setTimeout(() => receive(statusPkt(0x0010, d.seq, 1)), 70)
          } else {
            // Retransmit arrived: advance peerAck and deliver 04/14 OK via bit-7 flagged pktType 0x83!
            const ackFrame = encodeDuml({ ...f, sender: 4, receiver: 2, flags: 0xc0, payload: Uint8Array.of(0) })
            const rx3 = commandPacket(sessionId, 0x10, d.seq, 1, ackFrame)
            rx3[6] = 0x83; rx3[7] = 0
            for (let i = 0; i < 7; i++) rx3[7] ^= rx3[i]
            receive(statusPkt(d.seq, d.seq, 0))
            receive(rx3)
          }
        } else if (f.cmdSet === 0 && f.cmdId === 0x81 && f.flags === 0xc0) {
          receive(statusPkt(d.seq, d.seq, 0))
        }
      }
    },
  }
  const got = []
  const link = await openDatalink(socket, ok, signal(), bytes => got.push(decodeDuml(bytes)), () => {}, e => traces.push(e))
  // Edge policy permits 02->48 00/81 (flags=0xC0) identity reply over sta.send.
  const idDatagram = commandPacket(sessionId, 0x18, 8, 2, appIdentityReplyFrame(0x4321))
  assert.equal(checkEdgeCall('sta.send', { bytes: Buffer.from(idDatagram).toString('base64') },
    { enable: true, deviceId: 'fixture', localAddress: config.receiver }), true)
  // Camera polls 48->02 00/81 -> datalink must auto-reply with 62-byte APP_IDENTITY_RECORD.
  receive(statusPkt(0x0010, 0x0010, 0, encodeDuml({ sender: 0x48, receiver: 2, seq: 0x2222, flags: 0x40, cmdSet: 0, cmdId: 0x81, payload: new Uint8Array(0) })))
  await new Promise(r => setTimeout(r, 20))
  const idReplies = rawSent.filter(x => x.d.baseKind === 5).map(x => decodeDuml(x.d.content)).filter(f => f.cmdSet === 0 && f.cmdId === 0x81 && f.flags === 0xc0)
  assert.equal(idReplies.length, 1)
  assert.equal(idReplies[0].seq, 0x2222)
  assert.deepEqual(idReplies[0].payload, appIdentityReplyPayload)
  // Send 04/14 -> first attempt dropped -> NAK triggers automatic retransmit -> bit-7 0x83 ACK delivered!
  await link.write(buildCommand({ kind: 'angle', yawDeg: 5, pitchDeg: 0 }, 0x7101), signal())
  await new Promise(r => setTimeout(r, 150))
  const angleSends = rawSent.filter(x => x.d.baseKind === 5 && decodeDuml(x.d.content).cmdId === 0x14)
  assert.equal(angleSends.length, 2, 'lost 04/14 should be retransmitted on camera NAK')
  assert.equal(angleSends[0].d.seq, angleSends[1].d.seq, 'retransmit preserves original UDP sequence number')
  assert.ok(got.some(f => f.sender === 4 && f.cmdSet === 4 && f.cmdId === 0x14 && f.seq === 0x7101 && f.payload[0] === 0))
  assert.ok(traces.some(e => e.event === 'sta.id_reply' && e.fields?.count === 1))
  assert.ok(traces.some(e => e.event === 'sta.tx' && e.fields?.cmd === '04/14' && e.fields?.retries === 1))
  assert.ok(traces.some(e => e.event === 'sta.rx_reply' && e.fields?.cmd === '04/14' && e.fields?.statusHex === '0x00'))
  await link.close()
})

test('STA pktType=5 puts uplink peerAck (not downlink rx3) in routing[0..1] even when rx3 >= seq, and auto-resyncs stalled window', async t => {
  let receive, sessionId = 0, handshakes = 0
  const traces = []
  let stallFirstSession = false
  function statusPkt(peerAck, peerHead, nakBits, piggy = new Uint8Array(0)) {
    const bmpLen = Math.ceil(nakBits / 4)
    const out = new Uint8Array(34 + bmpLen + piggy.length)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, out.length | 0x8000, true)
    dv.setUint16(2, sessionId, true)
    dv.setUint16(4, 0, true)
    out[6] = 1
    for (let i = 0; i < 7; i++) out[7] ^= out[i]
    dv.setUint16(8, 8, true); dv.setUint16(10, 8, true)
    dv.setUint16(16, 8, true); dv.setUint16(18, 8, true)
    dv.setUint16(24, peerAck, true); dv.setUint16(26, peerHead, true)
    dv.setUint16(28, nakBits, true)
    dv.setUint16(32 + bmpLen, piggy.length, true)
    out.set(piggy, 34 + bmpLen)
    return out
  }
  const seenRouting = []
  const socket = {
    onDatagram(cb) { receive = cb; return () => { receive = undefined } },
    async close() {},
    async send(raw) {
      const d = parseDatagram(raw)
      if (d.baseKind === 0) {
        handshakes++
        sessionId = d.session
        const rsp = raw.slice(0, 9); rsp[0] = 9; rsp[6] = 0x80
        rsp[7] = rsp.subarray(0, 7).reduce((a, b) => a ^ b); rsp[8] = 1
        receive(rsp)
      } else if (d.baseKind === 5) {
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
        const routingPeerAck = dv.getUint16(8, true)
        const routingSeq = dv.getUint16(10, true)
        const f = decodeDuml(d.content)
        seenRouting.push({ cmdId: f.cmdId, routingPeerAck, routingSeq, handshakes })
        // Enforce Pocket 3 SW_Pro_Gnd rule: routing[0..1] (peerAck) must be strictly behind seq!
        if (((routingSeq - routingPeerAck) & 0xffff) === 0 || ((routingSeq - routingPeerAck) & 0xffff) >= 0x8000) {
          return
        }
        if (f.cmdSet === 0 && f.cmdId === 1) {
          const payload = new Uint8Array(18); payload.set(new TextEncoder().encode('PP-101'), 2)
          receive(statusPkt(d.seq, d.seq, 0, encodeDuml({ ...f, sender: 1, receiver: 2, flags: 0xc0, payload })))
          return
        }
        if (stallFirstSession && handshakes === 1) {
          // Simulate frozen peer cursor at 0x0018 to verify self-healing resync.
          receive(statusPkt(0x0018, d.seq, 1))
          return
        }
        receive(statusPkt(d.seq, d.seq, 0))
        if (f.cmdSet === 4 && f.cmdId === 0x14) {
          const ackFrame = encodeDuml({ ...f, sender: 4, receiver: 2, flags: 0xc0, payload: Uint8Array.of(0) })
          receive(statusPkt(d.seq, d.seq, 0, ackFrame))
        }
      }
    },
  }
  let fakeNow = 1000
  const nowMock = t.mock.method(performance, 'now', () => fakeNow)
  const got = []
  try {
    const link = await openDatalink(socket, ok, signal(), bytes => got.push(decodeDuml(bytes)), () => {}, e => traces.push(e))
    // Deliver 48->02 00/81 inside pktType=3 with seq=0x0018 (reproducing the exact 15:51 live bug where rx3 jumped to 0x0018!).
    const poll = encodeDuml({ sender: 0x48, receiver: 2, seq: 0x0151, flags: 0x40, cmdSet: 0, cmdId: 0x81, payload: new Uint8Array(0) })
    const rx3Pkt = commandPacket(sessionId, 0x0018, 0x0010, 1, poll)
    rx3Pkt[6] = 3; rx3Pkt[7] = 0
    for (let i = 0; i < 7; i++) rx3Pkt[7] ^= rx3Pkt[i]
    receive(rx3Pkt)
    await new Promise(r => setTimeout(r, 20))
    const idEntry = seenRouting.find(x => x.cmdId === 0x81)
    assert.ok(idEntry, '00/81 reply must be sent')
    assert.equal(idEntry.routingSeq, 0x0018)
    assert.equal(idEntry.routingPeerAck, 0x0010, 'routing[0..1] must carry uplink peer (0x0010), never downlink rx3 (0x0018)')

    // Now simulate a frozen camera window for > 3 s and verify automatic sta.resync recovers control!
    stallFirstSession = true
    await link.write(buildCommand({ kind: 'angle', yawDeg: 5, pitchDeg: 0 }, 0x7101), signal())
    fakeNow += 3100
    await new Promise(r => setTimeout(r, 150))
    assert.equal(handshakes, 2, 'stalled window must trigger a fresh UDP handshake resync')
    assert.ok(traces.some(e => e.event === 'sta.resync'))
    assert.ok(traces.some(e => e.event === 'sta.resync_ok'))
    await link.write(buildCommand({ kind: 'angle', yawDeg: 5, pitchDeg: 0 }, 0x7102), signal())
    await new Promise(r => setTimeout(r, 20))
    assert.ok(got.some(f => f.cmdSet === 4 && f.cmdId === 0x14 && f.seq === 0x7102 && f.payload[0] === 0))
    await link.close()
  } finally { nowMock.mock.restore() }
})

test('STA-invalidated stop retries 02/8E on short 1.8 s timeout instead of hanging 20 s', async t => {
  const pause = async () => {}
  const mock = ble()
  let stopDrops = 0
  const origWrite = mock.link.writeFFF5
  mock.link.writeFFF5 = async bytes => {
    const f = decodeDuml(bytes)
    if (f.cmdId === 0x8e && f.payload.at(-1) === 0 && stopDrops === 0) {
      stopDrops++
      mock.writes.push(hex(bytes))
      return
    }
    return origWrite(bytes)
  }
  const seenTimeouts = []
  const origTimeout = AbortSignal.timeout
  const timeoutMock = t.mock.method(AbortSignal, 'timeout', ms => {
    seenTimeouts.push(ms)
    if (ms === 1800) {
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('stop-retry-timeout', 'TimeoutError')), 5)
      return c.signal
    }
    return origTimeout.call(AbortSignal, ms)
  })
  try {
    const stream = createLivestream(mock.link, undefined, { pause })
    await stream.start(config, ok, signal())
    stream.invalidatePairing()
    mock.writes.length = 0
    seenTimeouts.length = 0
    await stream.stop(ok, signal())
    assert.ok(seenTimeouts.includes(1800), 'first post-repair 02/8E should use 1800 ms fast timeout')
    assert.equal(stopDrops, 1)
    assert.deepEqual(mock.writes, [...vectors.pair, vectors.stop[0], ...vectors.stop])
    assert.equal(stream.state, 'idle')
  } finally { timeoutMock.mock.restore() }
})

test('SET receipts accept only a complete status-zero echo of the requested 02/8E operation', async () => {
  await Promise.all([
    [0x8e,[0,1,1,0x1a,0,1,1],null],
    [0x8e,[0,1,1,0x1a,0,1,0],'STREAM_START'],
    [0x8e,[1,1,1,0x1a,0,1,1],'STREAM_START'],
    [0x8e,[0,1],'STREAM_START'],
    [0x78,[0,0],'RTMP_CONFIG'],
    [0xe1,[],'STREAM_ENTER'],
  ].map(async ([id,receipt,code])=>{
    const camera=ble(false,f=>f.cmdId===id?receipt:undefined)
    const stream=createLivestream(camera.link)
    const call=stream.start(config,ok,signal())
    if(!code){await call;assert.equal(stream.state,'streaming');return}
    await assert.rejects(call,e=>e.code===code && e.detail.length===receipt.length && e.detail.status===receipt[0])
  }))
})

test('locally rejected sta.send does not advance lastTx, leak unacked retries, or collapse STA via resync', async t => {
  let receive, sessionId = 0, lostCalls = 0
  const traces = []
  const acceptedSeqs = []
  let rejectNextTrack = true
  function statusPkt(peerAck, peerHead, nakBits, piggy = new Uint8Array(0)) {
    const bmpLen = Math.ceil(nakBits / 4)
    const out = new Uint8Array(34 + bmpLen + piggy.length)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, out.length | 0x8000, true)
    dv.setUint16(2, sessionId, true)
    dv.setUint16(4, 0, true)
    out[6] = 1
    for (let i = 0; i < 7; i++) out[7] ^= out[i]
    dv.setUint16(8, 8, true); dv.setUint16(10, 8, true)
    dv.setUint16(16, 8, true); dv.setUint16(18, 8, true)
    dv.setUint16(24, peerAck, true); dv.setUint16(26, peerHead, true)
    dv.setUint16(28, nakBits, true)
    dv.setUint16(32 + bmpLen, piggy.length, true)
    out.set(piggy, 34 + bmpLen)
    return out
  }
  const socket = {
    onDatagram(cb) { receive = cb; return () => { receive = undefined } },
    async close() {},
    async send(raw) {
      const d = parseDatagram(raw)
      if (d.baseKind === 0) {
        sessionId = d.session
        const rsp = raw.slice(0, 9); rsp[0] = 9; rsp[6] = 0x80
        rsp[7] = rsp.subarray(0, 7).reduce((a, b) => a ^ b); rsp[8] = 1
        receive(rsp)
        return
      }
      if (d.baseKind === 5) {
        const f = decodeDuml(d.content)
        if (f.cmdSet === 2 && f.cmdId === 0xa6 && rejectNextTrack) {
          rejectNextTrack = false
          // Simulate async IPC rejection while an unsolicited 00/81 poll arrives concurrently.
          await new Promise(r => setTimeout(r, 15))
          const err = new Error('本机助手拒绝了该操作。')
          err.code = 'NATIVE_REJECTED'
          throw err
        }
        acceptedSeqs.push({ cmdSet: f.cmdSet, cmdId: f.cmdId, udpSeq: d.seq })
        if (f.cmdSet === 0 && f.cmdId === 1) {
          const payload = new Uint8Array(18); payload.set(new TextEncoder().encode('PP-101'), 2)
          receive(statusPkt(d.seq, d.seq, 0, encodeDuml({ ...f, sender: 1, receiver: 2, flags: 0xc0, payload })))
          return
        }
        const ackFrame = f.cmdSet === 4 && f.cmdId === 0x14
          ? encodeDuml({ ...f, sender: 4, receiver: 2, flags: 0xc0, payload: Uint8Array.of(0) })
          : new Uint8Array(0)
        receive(statusPkt(d.seq, d.seq, 0, ackFrame))
      }
    },
  }
  let fakeNow = 1000
  const nowMock = t.mock.method(performance, 'now', () => fakeNow)
  const got = []
  try {
    const link = await openDatalink(socket, ok, signal(), bytes => got.push(decodeDuml(bytes)), () => { lostCalls++ }, e => traces.push(e))
    // Start a rejected 02/A6 write and inject a 00/81 camera identity poll while it is in flight.
    const rejectedWrite = link.write(buildCommand({ kind: 'trackBox', requestId: 1, centerX: 0.5, centerY: 0.5, width: 0.2, height: 0.2 }, 0x7106), signal())
    const poll = encodeDuml({ sender: 0x48, receiver: 2, seq: 0x018e, flags: 0x40, cmdSet: 0, cmdId: 0x81, payload: new Uint8Array(0) })
    const rx3Pkt = commandPacket(sessionId, 0x0018, 0x0010, 1, poll)
    rx3Pkt[6] = 3; rx3Pkt[7] = 0
    for (let i = 0; i < 7; i++) rx3Pkt[7] ^= rx3Pkt[i]
    receive(rx3Pkt)
    await assert.rejects(rejectedWrite, { code: 'NATIVE_REJECTED' })
    await new Promise(r => setTimeout(r, 30))
    // 00/81 must reuse udpSeq 0x0018 cleanly with no sequence gap!
    const idReply = acceptedSeqs.find(x => x.cmdSet === 0 && x.cmdId === 0x81)
    assert.ok(idReply, '00/81 identity reply must still be sent after rejected command')
    assert.equal(idReply.udpSeq, 0x0018, 'rejected command must not leave a 0x0018 sequence hole')
    // Advance clock past 3s keepalive window: zero resync, zero link drop, zero 02/A6 retries.
    fakeNow += 4500
    await new Promise(r => setTimeout(r, 180))
    assert.equal(lostCalls, 0, 'rejected local send must never kill the STA link')
    assert.equal(traces.filter(e => e.event === 'sta.resync').length, 0)
    assert.equal(traces.filter(e => e.event === 'sta.tx_err').length, 1)
    // Subsequent gimbal command continues seamlessly at udpSeq 0x0020.
    await link.write(buildCommand({ kind: 'angle', yawDeg: 5, pitchDeg: 0 }, 0x7107), signal())
    await new Promise(r => setTimeout(r, 20))
    const moveTx = acceptedSeqs.find(x => x.cmdSet === 4 && x.cmdId === 0x14)
    assert.equal(moveTx?.udpSeq, 0x0020)
    assert.ok(got.some(f => f.cmdSet === 4 && f.cmdId === 0x14 && f.seq === 0x7107 && f.payload[0] === 0))
    await link.close()
  } finally { nowMock.mock.restore() }
})

test('STA cancellation fills just the uncertain slot with an approved read, preserving later writes and retries', async t => {
  const {checkEdgeCall} = await import('../lib/edge-policy.js')
  const selection = { enable: true, deviceId: 'fixture', localAddress: config.receiver }
  const peer = socketPeer(), send = peer.socket.send, packets = []
  let hold = true, now = 1000
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({apis:['setInterval']})
  const started = Promise.withResolvers()
  peer.socket.send = async (raw, owner) => {
    const d = parseDatagram(raw)
    if (d.kind !== 5) return send(raw, owner)
    const f = decodeDuml(d.content)
    packets.push({slot: d.seq, id: f.cmdId, seq: f.seq, allowed: checkEdgeCall('sta.send', {bytes:Buffer.from(raw).toString('base64')}, selection)})
    if (f.cmdId === 0x14) {
      started.resolve()
      return new Promise((_, reject) => owner.addEventListener('abort', () => reject(owner.reason), {once:true}))
    }
    if (f.cmdId === 1 && f.seq === 0x7101 && hold) throw Error('synthetic first query lost')
    return send(raw, owner)
  }
  const link = await openDatalink(peer.socket, ok, signal(), () => {}, () => {})
  t.after(() => link.close())
  packets.length = 0
  const controller = new AbortController()
  const first = link.write(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},0x7101), controller.signal)
  await started.promise
  const queued = link.write(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},0x7102), controller.signal)
  const brake = link.write(buildCommand({kind:'gimbalVelocity',yawDps:0,pitchDps:0,enable:false},0x7103), signal())
  controller.abort()
  await Promise.all([assert.rejects(first, {name:'AbortError'}), assert.rejects(queued, {name:'AbortError'}), brake])
  // A late ACK for the original motion must not retire the replacement query.
  peer.sendFrame(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:0x14,seq:0x7101,flags:0x80,payload:Uint8Array.of(0)}))
  hold = false
  now += 500
  t.mock.timers.tick(500)
  await new Promise(resolve=>setImmediate(resolve))
  await link.write(buildCommand({kind:'readCameraVersion'},0x7104), signal())
  assert.deepEqual(packets.map(({slot,id,seq})=>[slot,id,seq]), [
    [24,0x14,0x7101], [24,1,0x7101], [32,0x0c,0x7103], [24,1,0x7101], [40,1,0x7104],
  ])
  assert.ok(packets.every(p=>p.allowed))
})

test('a timeout or an ACK followed by IPC failure cannot cause the next brake to reuse a motion slot', async t => {
  for (const acked of [false, true]) {
    const peer = socketPeer(), send = peer.socket.send, packets = []
    const link = await openDatalink(peer.socket, ok, signal(), () => {}, () => {})
    t.after(() => link.close())
    peer.socket.send = async (raw, owner) => {
      const d = parseDatagram(raw)
      if (d.kind !== 5) return send(raw, owner)
      const f = decodeDuml(d.content)
      packets.push([d.seq, f.cmdId])
      if (f.cmdId !== 0x14) return send(raw, owner)
      if (!acked) throw new DOMException('synthetic timeout', 'TimeoutError')
      await send(raw, owner)
      throw Error('synthetic IPC failure after delivery')
    }
    await assert.rejects(link.write(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},0x7101), signal()), /synthetic/)
    await link.write(buildCommand({kind:'gimbalVelocity',yawDps:0,pitchDps:0,enable:false},0x7102), signal())
    assert.deepEqual(packets, acked ? [[24,0x14], [32,0x0c]] : [[24,0x14], [24,1], [32,0x0c]])
  }
})

test('STA datalink caps unacked 00/81 identity replies to one in-flight slot during Wi-Fi ACK stalls', async t => {
  let receive, sessionId = 0
  const idReplySlots = []
  function statusPkt(peerAck, peerHead, nakBits, piggy = new Uint8Array(0)) {
    const bmpLen = Math.ceil(nakBits / 4)
    const out = new Uint8Array(34 + bmpLen + piggy.length)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, out.length | 0x8000, true)
    dv.setUint16(2, sessionId, true)
    dv.setUint16(4, 0, true)
    out[6] = 1
    for (let i = 0; i < 7; i++) out[7] ^= out[i]
    dv.setUint16(8, 8, true); dv.setUint16(10, 8, true)
    dv.setUint16(16, 8, true); dv.setUint16(18, 8, true)
    dv.setUint16(24, peerAck, true); dv.setUint16(26, peerHead, true)
    dv.setUint16(28, nakBits, true)
    dv.setUint16(32 + bmpLen, piggy.length, true)
    out.set(piggy, 34 + bmpLen)
    return out
  }
  const socket = {
    onDatagram(cb) { receive = cb; return () => { receive = undefined } },
    async close() {},
    async send(raw) {
      const d = parseDatagram(raw)
      if (d.baseKind === 0) {
        sessionId = d.session
        const rsp = raw.slice(0, 9); rsp[0] = 9; rsp[6] = 0x80
        rsp[7] = rsp.subarray(0, 7).reduce((a, b) => a ^ b); rsp[8] = 1
        receive(rsp)
      } else if (d.baseKind === 5) {
        const f = decodeDuml(d.content)
        if (f.cmdSet === 0 && f.cmdId === 1) {
          const payload = new Uint8Array(18); payload.set(new TextEncoder().encode('PP-101'), 2)
          receive(statusPkt(d.seq, d.seq, 0, encodeDuml({ ...f, sender: 1, receiver: 2, flags: 0xc0, payload })))
        } else if (f.cmdSet === 0 && f.cmdId === 0x81) {
          // Simulate Wi-Fi uplink ACK stall: record unique allocated UDP slots without advancing peerAck!
          if (!idReplySlots.includes(d.seq)) idReplySlots.push(d.seq)
        }
      }
    },
  }
  const link = await openDatalink(socket, ok, signal(), () => {}, () => {})
  t.after(() => link.close())
  // Camera sends 6 consecutive 1 Hz 00/81 polls while uplink ACKs are stalled at 0x0010.
  for (let i = 0; i < 6; i++) {
    const poll = encodeDuml({ sender: 0x48, receiver: 2, seq: 0x3000 + i, flags: 0x40, cmdSet: 0, cmdId: 0x81, payload: new Uint8Array(0) })
    receive(statusPkt(0x0010, 0x0010, 0, poll))
    await new Promise(r => setTimeout(r, 15))
  }
  assert.deepEqual(idReplySlots, [0x0018], 'only one 00/81 slot may be queued while earlier 00/81 remains unacked')
  // Once ACK arrives for 0x0018, the next 00/81 poll is answered normally at 0x0020.
  receive(statusPkt(0x0018, 0x0018, 0))
  const nextPoll = encodeDuml({ sender: 0x48, receiver: 2, seq: 0x3010, flags: 0x40, cmdSet: 0, cmdId: 0x81, payload: new Uint8Array(0) })
  receive(statusPkt(0x0018, 0x0018, 0, nextPoll))
  await new Promise(r => setTimeout(r, 15))
  assert.deepEqual(idReplySlots, [0x0018, 0x0020])
})
