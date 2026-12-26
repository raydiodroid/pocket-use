import test from 'node:test'
import assert from 'node:assert/strict'
import {mockBridge, mountPocket, createPocketHost} from '../lib/index.js'
import {createPocketConsole} from '../lib/console.js'
import {socketPeer} from './fixtures/sta-peer.mjs'
import {encodeDuml} from '../lib/duml.js'

const origin = 'http://127.0.0.1:31120'
const id = '00000000-0000-4000-8000-000000000007'
const ssid = 'test-fixture-radio'
const localAddress = '192.168.20.4'
const turn = () => new Promise(resolve => setImmediate(resolve))
const request = (path, body) => new Request(origin + '/api/' + path, body ? {
  method:'POST', headers:{origin, 'content-type':'application/json', 'x-pocket-use-action':'1'},
  body:JSON.stringify(body),
} : {})
const down = link => ({type:'link', link, connected:false})
const consent = {execute:true, confirmRisk:true, delayMs:0, jitterMs:0, controlRoute:'sta'}

async function setup(t, {auto = true, direct = false, twoFailures = false} = {}) {
  t.mock.timers.enable({apis:['setTimeout', 'setInterval']})
  let ticks = 0
  t.mock.method(performance,'now',()=>ticks)
  const host = createPocketHost({}), panel = host.panel
  const f = {scans:0, reads:0, opens:0, releases:0, stops:0, interrupts:0, frames:0, starts:[], wifi:ssid, id, peers:[], switches:0}
  const meta = {ssid, savedAt:'2026-01-01T00:00:00Z', hasPassword:true}
  let profile = {deviceKey:id, deviceName:'OsmoPocket3', resolution:'720p', copy2Sd:true, controlRoute:'sta',
    localAddress, ssidHash:'synthetic', savedAt:meta.savedAt}
  const store = {loadMeta:async()=>meta, async loadReconnectProfile(){return profile},
    async readPassword(){f.reads++; return 'synthetic'},
    async saveReconnectProfile(_, value){return profile = {...profile, ...value}},
    async clear(){profile = null}}
  host.startOnBridge = async (device, _, hooks) => {
    f.starts.push({mode:device.networkMode, key:device.deviceId, copy:device.copy2Sd})
    f.hooks = hooks
    const m = f.m = mockBridge()
    const link = await m.bridge.ble.connect('fixture', device.signal)
    const media = await m.bridge.rtmp.listen({},device.signal)
    media.openStaControl = async signal => {
      f.opens++
      if (twoFailures && f.opens > 1 && f.opens <= 3) throw Error('dropped')
      if (f.open) return f.open(signal)
      const peer = socketPeer()
      f.peers.push(peer)
      return peer.socket
    }
    f.app = await mountPocket(m.bridge, link, media, {
      status:()=>({rtmp:'streaming', control:'sta', ble:'connected'}),
      interruptMotion(){f.interrupts++}, emit(){}, quiet:()=>true, report(){},
      videoFrame(){f.frames++}, trace:entry=>host.diagnostics.trace(entry),
      recovery:hooks.onRecovery, setPrivacyPaused:hooks.onPrivacyPauseChanged,
      async stopCameraStream(){f.stops++;await f.holdStop},
      closed(reason){f.reason = reason; hooks.closed(reason)},
    }, undefined, {...consent, apDirect:direct, signal:device.signal, staRetryDelaysMs:hooks.staRetryDelaysMs})
  }
  host.stop = async () => { await f.app?.stop(true); return true }
  const gui = await createPocketConsole(host, {sessionId:'fixture', localConsole:true,
    staRetryDelaysMs:[10,20], reconnectDelaysMs:[30,40,50]}, {
    defaultHelper:()=>'/synthetic/helper',createSavedWifiStore:()=>store,
    interfaces:()=>[{name:'lan',address:localAddress}],
    wifiNetworks:async opts=>{
      assert.equal(opts?.fresh,true)
      return f.wifi === null ? [] : [{ssid:f.wifi,current:true,saved:true}]
    },
    async discover(_, signal){
      f.scans++
      if (f.discover) return f.discover(signal)
      return [{id:f.id,name:'OsmoPocket3',rssi:null}]
    },
    async joinCameraWifi(){f.switches++}, async restoreWifi(){f.switches++},
    launch:async()=>({bridge:{},async close(){f.releases++}}),
    listen:async()=>({url:origin,async close(){}}),
  })
  t.after(async()=>{await gui.close();await host.dispose()})
  f.close = gui.close
  f.post = (path, data = {}) => panel.handleLoopback(request(path,data))
  f.state = async () => (await panel.handleLoopback(request('state'))).json()
  f.events = () => host.diagnostics.snapshot().entries.filter(e=>e.event.startsWith('recovery.'))
  f.tick = async ms => {await turn(); ticks += ms; t.mock.timers.tick(ms);await turn()}
  f.panel = panel
  assert.equal((await f.state()).autoRecover, false)
  if (auto) assert.equal((await f.post('auto-recover',{enabled:true})).status, 204)
  const scan = await (await f.post('scan',{generation:0})).json()
  const response = await f.post('connect',{generation:scan.generation, deviceId:id,
    localAddress:direct?'192.168.2.4':localAddress, networkMode:direct?'ap':'sta', ssid:direct?'':ssid,
    password:'', useSavedWifi:!direct, resolution:'720p', controlRoute:'sta', requireNewPairing:false})
  assert.equal(response.status,204,await response.text())
  return f
}

test('L1 interrupts a moving gimbal, rejects duplicate loss and preserves video on one verified replacement', async t=>{
  const f = await setup(t)
  const first = f.peers[0]
  const payload = new Uint8Array(12)
  payload[6] = 6
  first.sendFrame(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq:1,flags:0,payload}),1)
  const motion = f.app.session.move(5,0,new AbortController().signal)
  const rejected = assert.rejects(motion)
  await turn()
  f.m.lifecycle(down('sta'))
  f.m.lifecycle(down('sta'))
  await rejected
  await f.tick(0)
  assert.equal(f.app.session.status().control,'none')
  assert.equal(f.app.session.status().attitude,null)
  assert.ok(first.closed() && f.interrupts)
  assert.equal((await f.state()).recovery.stage,'sta_control')
  assert.equal(f.m.view.rtmp,'streaming')
  f.m.frame({received:f.m.bridge.lifecycle.now(),ptsMs:0,jpeg:new Uint8Array(4),lumaGrid:new Uint8Array(144)})
  assert.equal(f.frames,1)
  await f.tick(10)
  assert.deepEqual([f.opens,f.stops,f.releases,f.app.session.status().control],[2,0,0,'sta'])
  assert.equal((await f.state()).recovery,null)
  assert.deepEqual(f.events().map(e=>e.event),['recovery.l1_attempt','recovery.l1_ok'])
  assert.equal(f.peers[1].sent.filter(frame=>frame.cmdSet===4 && frame.cmdId===0x14).length,0)
  assert.equal(f.peers[1].sent.filter(frame=>frame.cmdSet===4 && frame.cmdId===0x0c).length,1)
})

test('L1 exhaustion gracefully hands the same saved STA device to L2, without restoring SD recording', async t=>{
  const f = await setup(t,{twoFailures:true})
  f.m.lifecycle(down('sta'))
  await f.tick(10); await f.tick(20)
  assert.equal(f.reason,'unexpectedDrop')
  assert.equal(f.stops,1)
  assert.equal(f.releases,1)
  assert.equal((await f.state()).recovery.stage,'sta_reconnect')
  await f.tick(30)
  assert.equal((await f.state()).connection.stage,'connected')
  assert.equal((await f.state()).recovery,null)
  assert.deepEqual(f.starts[1],{mode:'sta',key:id,copy:false})
  assert.equal(f.switches,0)
  assert.deepEqual(f.events().map(e=>e.event),['recovery.l1_attempt','recovery.l1_attempt','recovery.exhausted','recovery.l2_attempt','recovery.l2_ok'])
  assert.ok(!JSON.stringify(f.events()).includes(id) && !JSON.stringify(f.events()).includes(ssid))
})

test('datalink close during keepalive also initiates a single L1 without a lifecycle notification', async t=>{
  const f = await setup(t)
  f.peers[0].socket.send = async()=>{throw Object.assign(Error('blocked'),{code:'NATIVE_REJECTED'})}
  await f.tick(100)
  assert.equal((await f.state()).recovery?.stage,'sta_control')
  await f.tick(10)
  assert.equal(f.opens,2)
  assert.equal(f.app.session.status().control,'sta')
})

test('late STA socket after cancellation is closed and cannot revive the session', async t=>{
  const f = await setup(t)
  const delayed = Promise.withResolvers(), peer = socketPeer()
  f.open = ()=>delayed.promise
  f.m.lifecycle(down('sta'))
  await f.tick(10)
  assert.equal(f.opens,2)
  await f.post('stop')
  delayed.resolve(peer.socket)
  await f.tick(1000)
  assert.equal(peer.closed(),true)
  assert.equal(f.starts.length,1)
  assert.equal(f.app.session.status().rtmp,'stopped')
})

test('safety stop while waiting for a camera receipt vetoes automatic recovery',async t=>{
  const f = await setup(t)
  const hold = Promise.withResolvers()
  f.holdStop = hold.promise
  f.m.lifecycle(down('rtmp'))
  await f.tick(0)
  f.m.lifecycle({type:'thermal',level:'critical'})
  hold.resolve()
  await f.tick(1000)
  assert.equal(f.scans,1)
  assert.equal(f.reason,undefined)
})

for (const cause of ['disabled','privacy','pause-during','manual','emergency','background','critical','ap']) {
  test('no automatic reconnect after ' + cause, async t=>{
    const f = await setup(t,{auto:cause!=='disabled',direct:cause==='ap'})
    if (cause==='privacy') f.app.setPrivacyPaused(true)
    if (cause==='manual') await f.post('stop')
    if (cause==='emergency') f.m.action('emergencyStop')
    if (cause==='critical') f.m.lifecycle({type:'thermal',level:'critical'})
    if (cause==='background') f.m.lifecycle({type:'foreground',active:false})
    if (cause==='pause-during') { f.m.lifecycle(down('sta')); f.app.setPrivacyPaused(true) }
    f.m.lifecycle(down(cause==='ap'?'sta':'rtmp'))
    await f.tick(10000)
    assert.deepEqual([f.scans,f.opens,f.starts.length,f.switches],[1,1,1,0])
    assert.equal((await f.state()).recovery,null)
  })
}
for (const cause of ['changed','hidden','wrong-device','changed-during-scan']) {
  test('L2 refuses credentials for ' + cause,async t=>{
    const f = await setup(t)
    if (cause==='changed') f.wifi = ssid+' '
    if (cause==='hidden') f.wifi = null
    if (cause==='wrong-device') f.id = id.slice(0,-1)+'8'
    if (cause==='changed-during-scan') f.discover = async()=>{f.wifi = 'other';return [{id,name:'OsmoPocket3'}]}
    f.m.lifecycle(down('rtmp'))
    await f.tick(30); await f.tick(10000)
    assert.deepEqual([f.reads,f.starts.length,f.switches],[1,1,0])
    assert.equal((await f.state()).recovery,null)
  })
}
test('RTMP loss interrupts L1; L2 retries three temporary scan failures and releases ownership', async t=>{
  const f = await setup(t)
  f.discover = async()=>{throw Error('radio busy')}
  f.m.lifecycle(down('sta'))
  f.m.lifecycle({type:'rtmpPhase',phase:'failed',code:'RTMP_PIPE'})
  for (const delay of [30,40,50,1000]) await f.tick(delay)
  assert.deepEqual([f.opens,f.scans,f.releases],[1,4,1])
  assert.equal((await f.state()).recovery,null)
  assert.equal((await f.state()).connection.stage,'error')
  assert.equal(f.events().at(-1).event,'recovery.exhausted')
  f.discover = null
  assert.equal((await f.post('scan',{generation:(await f.state()).connection.generation})).status,200)
})
for (const action of ['stop','close','scan','disable']) {
  test(action + ' cancels pending L2 backoff',async t=>{
    const f = await setup(t)
    f.m.lifecycle(down('rtmp'))
    await f.tick(0)
    if (action==='stop') await f.post('stop')
    if (action==='close') await f.close()
    if (action==='scan') await f.post('scan',{generation:(await f.state()).connection.generation})
    if (action==='disable') await f.post('auto-recover',{enabled:false})
    await f.tick(1000)
    assert.equal(f.scans,action==='scan'?2:1)
    assert.equal(f.starts.length,1)
  })
}
test('only the operator can enable L2 and cancel an in-flight automatic discovery',async t=>{
  const f = await setup(t)
  assert.equal((await f.panel.handlePaired(request('auto-recover',{enabled:true}))).status,403)
  assert.equal((await f.panel.handleLoopback(request('auto-recover',{enabled:true}),true)).status,403)
  assert.equal((await f.post('auto-recover',{enabled:1})).status,400)
  assert.equal((await (await f.panel.handlePaired(request('state'))).json()).autoRecover,undefined)
  let ongoing
  f.discover = signal=>{ongoing=signal;return new Promise(()=>{})}
  f.m.lifecycle(down('rtmp'))
  await f.tick(30)
  assert.ok(ongoing && !ongoing.aborted)
  assert.equal((await f.post('stop')).status,204)
  assert.equal(ongoing.aborted,true)
  await f.tick(1000)
  assert.equal(f.reads,1)
  assert.equal((await f.state()).connection.stage,'idle')
})
