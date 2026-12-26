import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as turn} from 'node:timers/promises'
import {encodeDuml} from '../lib/duml.js'
import {watchWebcamTelemetry} from '../lib/webcam-telemetry.js'

function attitude(seq, yaw=1480, pitch=97, flags=0) {
  const payload=new Uint8Array(24)
  const view=new DataView(payload.buffer)
  view.setInt16(8,yaw,true)
  view.setInt16(20,pitch,true)
  return encodeDuml({sender:4,receiver:2,seq,flags,cmdSet:4,cmdId:5,payload})
}

async function setup(t) {
  const changes=[]
  let receive
  const observer=watchWebcamTelemetry(async()=>({
    onNotification(fn){receive=fn;return ()=>{}},
    onClose(){return ()=>{}},
    async close(){},
  }),v=>changes.push(v))
  t.after(()=>observer.stop())
  observer.compare({pan:212,tilt:-10,atMs:Date.now()})
  await turn()
  return {observer,changes,receive,latest:()=>changes.at(-1)}
}

test('Webcam pose decoding isolates characteristics, checks CRC and handles sequence wrap and physical yaw',async t=>{
  const {receive,latest}=await setup(t)
  const one=attitude(65535)
  receive('FFF4',one.slice(0,8))
  receive('FFF5',one.slice(8))
  const bad=attitude(1)
  bad[bad.length-1]^=1
  for(const data of [bad,attitude(1,1480,97,128),one.slice(8),one,attitude(65534),attitude(0)]) receive('FFF4',data)
  assert.deepEqual(latest(),{state:'waiting'})
  receive('FFF5',attitude(1))
  assert.deepEqual(latest(),{state:'live',yawDeg:-212,pitchDeg:-9.7,rollDeg:0})
})

test('stale or mismatched position cannot expose the battery or count toward a new target',async t=>{
  let now=100
  t.mock.method(performance,'now',()=>now)
  const {observer,receive,latest}=await setup(t)
  const samples=(...seqs)=>seqs.forEach(i=>receive('FFF4',attitude(i)))
  samples(1,2,3)
  assert.equal(latest().state,'live')
  now+=900
  samples(4,5)
  assert.deepEqual(latest(),{state:'lost'})
  samples(6)
  assert.equal(latest().state,'live')
  observer.compare()
  samples(7,8,9)
  assert.deepEqual(latest(),{state:'waiting'})
  observer.compare({pan:0,tilt:0,atMs:Date.now()})
  samples(10,11,12)
  const payload=new Uint8Array(24)
  payload[20]=74
  receive('FFF4',encodeDuml({sender:5,receiver:2,seq:13,flags:0,cmdSet:13,cmdId:2,payload}))
  assert.deepEqual(latest(),{state:'mismatch'})
  observer.compare({pan:212,tilt:-10,atMs:Date.now()})
  samples(14,15)
  assert.deepEqual(latest(),{state:'waiting'})
  now+=3200
  samples(16,17,18)
  assert.deepEqual(latest(),{state:'live',yawDeg:-212,pitchDeg:-9.7,rollDeg:0})
})

test('stopping before a late connection closes that radio without mounting callbacks',async()=>{
  const pending=Promise.withResolvers()
  let closes=0,subscriptions=0
  const monitor=watchWebcamTelemetry(()=>pending.promise,()=>{})
  monitor.compare({pan:0,tilt:0,atMs:Date.now()})
  await turn()
  const done=monitor.stop()
  pending.resolve({onNotification(){subscriptions++},onClose(){subscriptions++},async close(){closes++}})
  await done
  assert.equal(subscriptions,0)
  assert.equal(closes,1)
})
