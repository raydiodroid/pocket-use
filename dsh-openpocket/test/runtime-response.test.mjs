import assert from 'node:assert/strict'
import test from 'node:test'
import {motionLimits, steerVelocityPlan} from '../lib/commands.js'
import {parseDatagram} from '../lib/datalink.js'
import {decodeDuml,encodeDuml} from '../lib/duml.js'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {createPocketHost} from '../lib/host.js'
import {mockBridge} from '../lib/mock.js'
import {mountPocket} from '../lib/runtime.js'
import {createPocketSession} from '../lib/pocket-session.js'
import {socketPeer} from './fixtures/sta-peer.mjs'

function pose(seq,{yaw=0,pitch=0,flags=0,mode=0x42}={}) {
  const payload=new Uint8Array(12), values=new DataView(payload.buffer)
  values.setInt16(0,Math.round(pitch*10),true)
  values.setInt16(4,Math.round(yaw*10),true)
  values.setInt16(8,Math.round(yaw*10),true)
  payload[6]=mode
  payload[10]=flags
  return encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq,flags:0,payload})
}

test('steady 04/05 samples update the witness without building duplicate device snapshots',t=>{
  const attitudes=[],devices=[]
  let receive, buildCount=0,paused=false
  const raw=createPocketSession({
    epoch:'fixture',now:()=>({epoch:'fixture',atMs:1000}),
    onBle(fn){receive=fn;return ()=>{}},
    attitudeChanged(value){attitudes.push(value)},
    deviceTelemetryChanged(value){devices.push(value)},
    isPrivacyPaused(){buildCount++;return paused},
  })
  t.after(()=>raw.dispose())
  for(let i=1;i<=100;i++) receive(pose(i,{yaw:(i%5)/10,pitch:i/10}))
  assert.equal(attitudes.length,100)
  assert.equal(attitudes.at(-1).yawRelativeDeg,0)
  assert.equal(buildCount,1)
  assert.equal(devices.length,1)
  receive(pose(101,{yaw:0.5}))
  receive(pose(102,{yaw:0.6,mode:0x82}))
  receive(pose(103,{yaw:0.7,mode:0x82,flags:4}))
  receive(pose(104,{yaw:0.8,mode:0x82,flags:1}))
  receive(pose(105,{yaw:0.9,mode:0x82}))
  assert.deepEqual(devices.slice(1).map(d=>[d.gimbalMode,d.limitAxes]),[
    ['fpv',[]],['follow',[]],['follow',['yaw']],['follow',['pitch']],['follow',[]],
  ])
  paused=true
  raw.notifyPrivacyChanged()
  assert.equal(devices.at(-1).privacyPaused,true)
})

async function steeringHost(t) {
  const fake=mockBridge(), {bridge}=fake, host=createPocketHost({})
  const views=[], readings=[], steps=[]
  let seq=0, control
  const show=bridge.display.update, telemetry=host.panel.telemetry, bind=host.panel.bindDeviceControl
  bridge.display.update=value=>{views.push(value);show(value)}
  host.panel.telemetry=value=>{if('attitude' in value)readings.push(value.attitude);telemetry(value)}
  host.panel.bindDeviceControl=fn=>{control=fn;return bind(fn)}
  const connect=bridge.ble.connect
  bridge.ble.connect=async (...args)=>{
    const link=await connect(...args)
    return {...link,async writeFFF5(bytes,signal){
      await link.writeFFF5(bytes,signal)
      const f=decodeDuml(bytes)
      if(f.cmdSet===4&&f.cmdId===0x0c)steps.push({
        at:bridge.lifecycle.now().atMs,
        yawDps:Math.round((new DataView(f.payload.buffer,f.payload.byteOffset).getInt16(0,true)/21.6)*10)/10,
        pitchDps:Math.round((new DataView(f.payload.buffer,f.payload.byteOffset).getInt16(4,true)/21.6)*10)/10,
        enable:Boolean(f.payload[6]&0x80),
      })
      if (![2,4,7,8].includes(f.cmdSet))return
      const result=f.cmdId===0x45?[0,1]:f.cmdId===0x47?[0,0]:[0]
      fake.notify(encodeDuml({...f,sender:f.receiver,receiver:2,flags:0xc0,payload:Uint8Array.from(result)}))
    }}
  }
  t.after(async()=>{
    fake.action('steerStop')
    fake.lifecycle({type:'link',link:'rtmp',connected:false})
    await host.dispose()
  })
  await host.startOnBridge({sessionId:'fixture',deviceId:'fixture',receiver:'192.168.2.1',resolution:'480p',
    ssid:'fixture',password:'',execute:true,confirmRisk:true},{bridge,acceptsImages:()=>false},{
    controlRoute:'ble',localConsole:true,closed(){},progress(stage){
      if(stage!=='waiting')return
      const received=bridge.lifecycle.now()
      fake.frame({received,ptsMs:0,captureEarliestMs:null,jpeg:Uint8Array.of(1)})
      fake.pcm({received,source:'camera_mic',sampleRateHz:48000,channels:1,pcm:Uint8Array.of(0,0)})
    },
  })
  const session=host.session('fixture'), signal=new AbortController().signal
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  t.mock.method(performance,'now',()=>bridge.lifecycle.now().atMs)
  const tick=async ms=>{fake.advance(ms);t.mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve))}
  const push=patch=>fake.notify(pose(++seq,patch))
  const commands=()=>fake.writes.map(decodeDuml).filter(frame=>frame.cmdSet===4)
  const joystick=(x,s=signal)=>control({scope:'gimbal',joystick:{x,y:0}},s)
  return {fake,views,readings,steps,session,signal,tick,push,commands,joystick}
}

test('held steering avoids duplicate views and still enforces cadence, release, freshness and brake',async t=>{
  const {fake,views,readings,session,signal,tick,push,commands,joystick}=await steeringHost(t)
  await session.gimbalSettings({steerCurve:'linear',rotationSpeedDegPerSec:90},signal)
  push()
  await tick(motionLimits.telemetryAgeMs-1)
  for(let i=0;i<100;i++)push()
  await tick(motionLimits.telemetryAgeMs-1)
  assert.equal(readings.length,1)
  assert(session.status().attitude)
  await tick(1)
  assert.deepEqual(readings.slice(1),[null])
  push()
  assert.equal(readings.length,3)
  assert.equal(readings.at(-1).blocked,false)

  const prior=views.length
  const interval=steerVelocityPlan(1,0,90,{curve:'linear'}).intervalMs
  fake.action('steerLeft')
  assert.equal(commands().length,1)
  await tick(interval-1)
  fake.action('steerLeft')
  assert.equal(commands().length,1)
  await tick(1)
  assert.equal(commands().length,2)
  assert.equal(views.length,prior)
  fake.action('steerStop')
  fake.action('steerStop')
  assert.deepEqual(commands().map(f=>f.cmdId),[0x0c,0x0c,0x0c])
  assert.equal(Boolean(commands()[0].payload[6]&0x80),true)
  assert.deepEqual([...commands().at(-1).payload],Array(8).fill(0))
  assert.equal(views.length,prior+1)
  assert.match(views.at(-1).gimbalNotice,/已请求停止云台/)
  await tick(0) // allow the simulated BLE brake ACK to arrive before its deadline
  await tick(600)
  assert.equal(commands().length,3)

  push()
  await joystick(1)
  await joystick(0,AbortSignal.abort())
  await assert.rejects(joystick(-1,AbortSignal.abort()),{name:'AbortError'})
  await tick(0)
  await tick(600)
  assert.equal(commands().length,5)

  push()
  await joystick(1)
  push({flags:0x40})
  assert.equal(readings.at(-1).blocked,true)
  const brake=commands().at(-1)
  assert.equal(brake.cmdId,0x0c)
  assert.deepEqual([...brake.payload],Array(8).fill(0))
  await tick(600)
  assert.equal(commands().length,7)
})

test('panel joystick to mock BLE streams continuous 04/0C velocity and reverses immediately across brief release',async t=>{
  const {fake,steps,session,signal,tick,push,joystick,commands}=await steeringHost(t)
  await session.gimbalSettings({steerCurve:'linear'},signal)
  push()
  await joystick(1)
  await tick(40)
  await joystick(-1)
  await tick(50)
  await joystick(-1) // a repeated input must not move the 75 ms keepalive deadline
  await tick(24)
  assert.equal(steps.length,2)
  await tick(1)
  const origin=steps[0].at
  assert.deepEqual(steps,[
    {at:origin,yawDps:-60,pitchDps:0,enable:true},
    {at:origin+40,yawDps:60,pitchDps:0,enable:true},
    {at:origin+115,yawDps:60,pitchDps:0,enable:true},
  ])
  await tick(15)
  await joystick(0)
  await joystick(1)
  assert.equal(steps.length,4)
  assert.deepEqual(steps[3],{at:origin+130,yawDps:-60,pitchDps:0,enable:true})
  assert.deepEqual(commands().map(f=>f.cmdId),[0x0c,0x0c,0x0c,0x0c])
  await joystick(-1)
  await tick(20)
  await joystick(0)
  await tick(20)
  fake.action('steerStop')
  assert.equal(commands().at(-1).cmdId,0x0c)
  assert.deepEqual([...commands().at(-1).payload],Array(8).fill(0))
  await tick(600)
  assert.equal(steps.length,6)
  assert.equal(commands().length,6)
})

for (const stalled of [false,true]) test('STA 04/0C reversal revokes unconfirmed retries, switches immediately, preserves brake and ignores late ACK (stalled write: '+stalled+')',async t=>{
  const fake=mockBridge(), {bridge}=fake, peer=socketPeer(), signal=new AbortController().signal
  t.mock.timers.enable({apis:['setTimeout','setInterval']})
  t.mock.method(performance,'now',()=>bridge.lifecycle.now().atMs)
  const tick=async ms=>{fake.advance(ms);t.mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve))}
  const link=await bridge.ble.connect('fixture',signal)
  const media=await bridge.rtmp.listen({},signal)
  media.openStaControl=async()=>peer.socket
  const services={status:()=>({rtmp:'streaming',control:'sta',ble:'disconnected'}),interruptMotion(){},
    emit(){},quiet:()=>true,report(){}}
  const app=await mountPocket(bridge,link,media,services,{},
    {execute:true,confirmRisk:true,controlRoute:'sta',delayMs:0,jitterMs:0})
  t.after(()=>app.stop())
  const packets=[], send=peer.socket.send
  const selection={enable:true,deviceId:'fixture',localAddress:'192.168.2.1'}
  peer.socket.send=async(raw,owner)=>{
    const d=parseDatagram(raw)
    if(d.kind!==5)return send(raw,owner)
    const f=decodeDuml(d.content)
    packets.push({at:performance.now(),slot:d.seq,f,
      allowed:checkEdgeCall('sta.send',{bytes:Buffer.from(raw).toString('base64')},selection)})
    if(packets.length===1){
      if(stalled)return new Promise((_,reject)=>owner.addEventListener('abort',()=>reject(owner.reason),{once:true}))
      return // first velocity vanished before reaching the camera
    }
    if(packets.length===2)return // also drop its first replacement read
    await send(raw,owner)
  }
  peer.sendFrame(pose(1),1)
  app.manualJoystick(1,0)
  await tick(0)
  await tick(40)
  app.manualJoystick(-1,0)
  await tick(0)
  const old=packets[0].f
  assert.equal(packets[1]?.f.cmdId,1)
  assert.equal(packets[1].f.seq,old.seq)
  // The reversed 04/0C velocity transmits immediately after revoking the stale slot
  // (progressive default starts gently at 65% of 60 deg/s = 39.0 deg/s => trunc(39.0 * 21.6) = 842 wire units).
  assert.equal(packets[2]?.f.cmdSet,4)
  assert.equal(packets[2]?.f.cmdId,0x0c)
  assert.equal(new DataView(packets[2].f.payload.buffer,packets[2].f.payload.byteOffset).getInt16(0,true),842)
  // Late ACK for the cancelled direction is ignored cleanly.
  if(stalled)peer.sendFrame(encodeDuml({...old,sender:4,receiver:2,flags:0xc0,payload:Uint8Array.of(0)}))
  await tick(40)
  app.manualJoystick(1,0)
  await tick(0)
  const stop=await app.session.stopGimbal({},signal)
  assert.deepEqual(stop.applied,['gimbal=cancelled','brake=acked'])
  await tick(600)
  const velPackets=packets.filter(({f})=>f.cmdSet===4&&f.cmdId===0x0c)
  assert.deepEqual(velPackets.map(({f})=>[
    new DataView(f.payload.buffer,f.payload.byteOffset).getInt16(0,true),
    Boolean(f.payload[6]&0x80),
  ]),[[-842,true],[842,true],[-842,true],[0,false]])
  assert.deepEqual([...velPackets.at(-1).f.payload],Array(8).fill(0))
  assert(packets.every(p=>p.allowed))
  assert.equal(fake.writes.length,0)
})

test('manualJoystick reports async limit faults and soft-boundary notices, and STA loss gracefully stops BLE', async t => {
  const fake = mockBridge(), { bridge } = fake, peer = socketPeer(), signal = new AbortController().signal
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.mock.method(performance, 'now', () => bridge.lifecycle.now().atMs)
  const tick = async ms => { fake.advance(ms); t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  const link = await bridge.ble.connect('fixture', signal)
  const media = await bridge.rtmp.listen({}, signal)
  media.openStaControl = async () => peer.socket
  const views = []
  let gracefulStops = 0
  const origUpdate = bridge.display.update.bind(bridge.display)
  bridge.display.update = v => { views.push({ ...v }); origUpdate(v) }
  const services = {
    status: () => ({ rtmp: 'streaming', control: 'sta', ble: 'connected' }),
    interruptMotion() {},
    emit() {},
    quiet: () => true,
    report() {},
    async stopCameraStream() { gracefulStops++ },
  }
  const app = await mountPocket(bridge, link, media, services, {},
    { execute: true, confirmRisk: true, controlRoute: 'sta', delayMs: 0, jitterMs: 0 })
  t.after(() => app.stop(false))

  // Soft-boundary near +58° publishes a friendly soft-boundary notice, and releasing stick does NOT clobber it.
  peer.sendFrame(pose(1, { yaw: 57.5 }), 1)
  app.manualJoystick(-1, 0) // UI -x => +yaw (left toward +58°)
  await tick(40)
  peer.sendFrame(pose(2, { yaw: 57.5 }), 2)
  await tick(20)
  assert.ok(views.some(v => /已到达行程边界/.test(v.gimbalNotice || '')), 'expected soft-boundary gimbalNotice')
  fake.action('steerStop')
  await tick(20)
  assert.match(views.at(-1)?.gimbalNotice || '', /已到达行程边界/)
  // Re-engaging joystick at +57.5° and hitting hardware limit mid-motion triggers onEnd fault notice.
  app.manualJoystick(-1, 0)
  await tick(20)
  peer.sendFrame(pose(3, { yaw: 58.0, flags: 0x04 }), 3)
  await tick(20)
  assert.ok(views.some(v => /已到达.*限位/.test(v.gimbalNotice || '')), 'expected hardware limit gimbalNotice')

  // Synchronous push deeper into the active limit throws localized message and publishes notice.
  assert.throws(() => app.manualJoystick(-1, 0), /限位/)

  // A failed control re-handshake exhausts both attempts before graceful BLE stop.
  let retries = 0
  media.openStaControl = async () => { retries++; throw Error('offline') }
  fake.lifecycle({ type: 'link', link: 'sta', connected: false })
  await tick(0)
  await tick(500)
  assert.equal(gracefulStops, 0)
  await tick(1500)
  assert.equal(retries, 2)
  assert.equal(gracefulStops, 1)
})
