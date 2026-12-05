import assert from 'node:assert/strict'
import test from 'node:test'
import {EventEmitter} from 'node:events'
import {PassThrough, Writable} from 'node:stream'
import {createDesktopBridge,launchWindowsBridge} from 'dsh-openpocket'
import {openWindowsPort} from '../native/windows.mjs'
import {buildCommand} from '../lib/commands.js'
import {encodeDuml} from '../lib/duml.js'

const selected={enable:true,deviceId:'aabbccddeeff',localAddress:'192.168.10.1',publisher:'192.168.10.2'}
const signal=()=>new AbortController().signal
test('Windows cold QPC worker is sampled again over its existing private clock command',async t=>{
  let local=0
  t.mock.method(performance,'now',()=>local)
  for(const valid of [true,false]){
    const worker=new EventEmitter(),ops=[]
    let killed=false
    worker.stdout=new PassThrough()
    worker.stdin=new Writable({write(chunk,_encoding,cb){
      const m=JSON.parse(chunk);ops.push(m.op)
      local+=ops.length===1?330:1
      const stamp=valid||ops.length===1?local+1000:0
      worker.stdout.write(JSON.stringify({id:m.id,ok:true,value:stamp})+'\n');cb()
    }})
    worker.kill=()=>{killed=true}
    const opening=openWindowsPort(selected,{media:()=>worker,ble:()=>assert.fail('clock opened BLE')},signal())
    if(valid){
      const port=await opening
      assert.ok(port.now()>=local+1000 && port.now()<=local+1002)
      assert.ok(port.controlNow()<=local+1000)
      port.close()
    }else await assert.rejects(opening)
    assert.deepEqual(ops,['clock','clock']);assert.equal(killed,true)
  }
})
test('Windows port uses private workers, validates writes, preserves QPC and cancels only the audio lane',async()=>{
  let notify, stalled, wrote=false
  const calls=[], killed=[]
  function worker(kind){
    const child=new EventEmitter()
    child.stdout=new PassThrough()
    const send=p=>child.stdout.write(JSON.stringify(p)+'\n')
    child.stdin=new Writable({write(chunk,_encoding,cb){
      const m=JSON.parse(chunk);calls.push(m.op)
      if(m.op==='ble.connect')assert.equal(m.deviceId,selected.deviceId)
      if(m.op==='audio.end'){stalled();cb();return}
      if(m.op==='ble.write')wrote=true
      queueMicrotask(()=>send({id:m.id,ok:true,value:m.op==='clock'?performance.now():null}));cb()
    }})
    child.kill=()=>{killed.push(kind);child.emit('exit')}
    if(kind==='ble')notify=send
    return child
  }
  const port=await openWindowsPort(selected,{ble:()=>worker('ble'),media:()=>worker('media')},signal())
  const device=createDesktopBridge(port,selected)
  const link=await device.bridge.ble.connect(selected.deviceId,signal())
  const frames=[]
  await link.subscribeNotifications((_channel,bytes,stamp)=>frames.push([bytes,stamp]))
  await link.armNotifications(signal())
  await assert.rejects(async()=>link.writeFFF5(encodeDuml({sender:2,receiver:4,seq:2,flags:64,cmdSet:4,cmdId:255,payload:new Uint8Array()}),signal()))
  assert.equal(wrote,false)
  await link.writeFFF5(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},99),signal())
  const atMs=port.now()-50
  notify({event:'notification',channel:'FFF4',atMs,bytes:'AQA='})
  assert.equal(frames[0][1].atMs,atMs)
  const started=new Promise(r=>{stalled=r}), ac=new AbortController()
  const play=device.bridge.audioOut.play('test',(async function*(){yield Uint8Array.of(0,0)})(),24000,ac.signal)
  await started;ac.abort();await assert.rejects(play)
  await link.writeFFF5(buildCommand({kind:'readCameraVersion'},100),signal())
  assert.ok(calls.includes('audio.stop'))
  await device.close();assert.deepEqual(killed.sort(),['ble','media']);await assert.rejects(port.request('ble.scan',{},signal()))
})
test('Windows package entry refuses an incomplete device selection before spawning helpers',async()=>{
  await assert.rejects(launchWindowsBridge({...selected,publisher:'0.0.0.0'}, {}, signal()))
})
