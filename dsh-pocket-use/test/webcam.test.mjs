import test from 'node:test'
import assert from 'node:assert/strict'
import {createPocketHost} from '../lib/index.js'
import {createPocketConsole} from '../lib/console.js'
import {createPocketMcpServer} from '../lib/mcp.js'
import {registerTools} from '../lib/agent-tools.js'
import {resolveConsoleIO} from '../lib/platform.js'
import {windowsConsoleIO} from '../native/windows.mjs'
import {validConnection,parseDeviceControlPayload} from '../lib/panel-validate.js'
import {validateStreamConfig} from '../lib/stream-config.js'
import {allowsConnection} from '../lib/capabilities.js'
import {validWebcamControl} from '../lib/webcam.js'
import {encodeDuml} from '../lib/duml.js'

const origin='http://127.0.0.1:31530', networkMode='usb_webcam'
const form={generation:0,networkMode}
const request=(path,body)=>new Request(origin+'/api/'+path,body?{method:'POST',body:JSON.stringify(body),
  headers:{origin,'content-type':'application/json','x-pocket-use-action':'1'}}:{})
const turn=()=>new Promise(resolve=>setImmediate(resolve))
const signal=()=>new AbortController().signal
const pan={axis:'panTilt',pan:-10,tilt:2}
const jpeg=Uint8Array.of(255,216,5,255,217)

test('Webcam grants require a local worker and a dedicated wireless-free profile',async()=>{
  const base={defaultHelper:()=>'/fixture',discover(){},launch(){},interfaces:()=>[]}
  const io={...base,openWebcam(){}}
  const caps=(await resolveConsoleIO({},io)).capabilities
  assert.equal(caps.usbWebcam,true)
  assert.equal((await resolveConsoleIO({},base)).capabilities.usbWebcam,false)
  assert.equal((await resolveConsoleIO({},{...io,capabilities:{...caps,usbWebcam:false}})).capabilities.usbWebcam,false)
  const win=windowsConsoleIO('C:\\fixture\\pocket-use-win.exe')
  assert.equal(typeof win.openWebcam,'function')
  assert.equal(win.capabilities.usbWebcam,true)
  const check=patch=>validConnection({...form,...patch},new Set(['stale']))
  const input=check({})
  assert.deepEqual(input,{deviceId:networkMode,networkMode,controlRoute:'uvc',localAddress:'',resolution:'720p',fps:30,
    ssid:'',password:'',webcamAudio:false,requireNewPairing:false})
  assert.equal(allowsConnection(caps,input),true)
  assert.equal(allowsConnection(caps,{...input,paired:true}),false)
  for (const patch of [{ssid:''},{password:'hidden'},{deviceId:'stale'},{localAddress:'10.0.0.2'},{controlRoute:'sta'},
    {requireNewPairing:false},{sdReadOnly:true},{copy2Sd:false},{useSavedWifi:true},{rememberWifi:true},{restoreSsid:'test'},
    {fps:60},{resolution:null},{resolution:'480p'},{webcamAudio:1},{webcamAudio:null},{maximumDelayMs:15},{publisher:'10.0.0.2'}])
    assert.equal(check(patch),null,Object.keys(patch)[0])
  const cfg={receiver:'',networkMode,ssid:'',password:'',resolution:'1080p',fps:25}
  validateStreamConfig(cfg)
  validateStreamConfig({...cfg,resolution:'4k',fps:30})
  validateStreamConfig({...cfg,resolution:'1080p',fps:24})
  for (const patch of [{receiver:'192.168.42.2'},{ssid:'wifi'},{fps:60},{resolution:'720p',fps:24},{bitrateKbps:2000},{resolution:'480p'},{copy2Sd:true}])
    assert.throws(()=>validateStreamConfig({...cfg,...patch}))
})

test('UVC commands have strict per-axis bounds and no passthrough',()=>{
  const payload=input=>parseDeviceControlPayload({scope:'webcam',epoch:1,input})
  for (const input of [pan,{...pan,pan:-35,tilt:-90},{...pan,pan:215,tilt:90},{axis:'roll',value:-30},
    {axis:'roll',value:30},{axis:'zoom',value:100},{axis:'zoom',value:400}]) {
    assert.ok(validWebcamControl(input))
    assert.deepEqual(payload(input),{scope:'webcam',input})
  }
  for(const input of [null,{},[],{...pan,pan:-36},{...pan,tilt:91},{...pan,pan:1.5},{...pan,value:0},
    {axis:'roll',value:-31},{axis:'zoom',value:99},{axis:'zoom',value:401},{axis:'roll',value:'2'},
    {axis:'zoom',value:NaN},{axis:'write',value:15},{axis:'panTilt',pan:3}]) assert.equal(payload(input),null)
  assert.equal(parseDeviceControlPayload({scope:'webcam',input:pan,op:'stop'}),null)
})

async function setup(t,{controls=['panTilt','zoom'],ready={},fail,manual=false,privacy,control,read,telemetry}={}) {
  const log={opened:[],forbidden:[],controls:[],frames:[],pcm:[],pauses:[],closed:0,saved:[],crop:[]}
  const host=createPocketHost({attachments:{async saveImage({data}){
    log.saved.push(data)
    return {attachmentId:'img'+log.saved.length,mediaType:'image/jpeg',bytes:data.length,width:2,height:2}
  }}})
  const forbid=label=>()=>{log.forbidden.push(label);throw Error('Unexpected '+label)}
  const frames=new Set(), chunks=new Set(), close=new Set()
  const sub=set=>fn=>{set.add(fn);return ()=>set.delete(fn)}
  let pts=0
  const frame=(level=3)=>{for(const f of frames) f({jpeg,ptsMs:++pts,lumaGrid:new Uint8Array(144).fill(level)})}
  const audio=()=>{for(const f of chunks) f({sampleRateHz:48000,channels:1,pcm:new Uint8Array(960)})}
  const disconnect=()=>{for(const fn of close) fn({code:'WEBCAM_DISCONNECTED'})}
  const gui=await createPocketConsole(host,{sessionId:'test',acceptsImages:()=>true,autoRecover:true,reconnectDelaysMs:[1,1,1]},{
    defaultHelper:()=>'/fixture/capture',interfaces:()=>[],discover:telemetry?.discover??forbid('scan'),deviceKey:forbid('deviceKey'),
    ...(telemetry ? {openWebcamBle:telemetry.openWebcamBle} : {}),
    launch:forbid('BLE/RTMP'),createSdMedia:forbid('FTP'),wifiNetworks:forbid('wifi'),wifiPassword:forbid('lookup'),
    joinCameraWifi:forbid('switch'),restoreWifi:forbid('restore'),
    createSavedWifiStore:()=>({loadMeta:async()=>null,readPassword:forbid('read'),save:forbid('write'),saveReconnectProfile:forbid('profile')}),
    createLocalAvBridge:()=>({status:()=>({enabled:false,port:14444}),async stopStream(){},
      pushFrame:b=>log.frames.push(b),pushAudio:b=>log.pcm.push(b),setPaused:p=>log.pauses.push(p)}),
    cropWebcam:async(_,bytes,region,s)=>{s.throwIfAborted();log.crop.push(region);return bytes},
    async openWebcam(_,profile,s) {
      log.opened.push(profile)
      s.throwIfAborted()
      if(fail) throw Object.assign(Error('secret device identifier'),{code:fail})
      const hd=profile.resolution==='1080p'
      if (!manual) setImmediate(()=>{frame();if(profile.audio)audio()})
      return {
        info:{width:hd?1080:1280,height:hd?1920:720,fps:profile.fps,audio:profile.audio,controls,...(read?{readback:true}:{}),...ready},
        ...(read?{readControl:read}:{}),
        onFrame:sub(frames),onCameraPcm:sub(chunks),onClose:sub(close),
        async setPrivacyPaused(p){log.pauses.push('worker:'+p);await privacy?.(p)},
        async setControl(cmd,s){s.throwIfAborted();log.controls.push(cmd);await control?.(cmd)},
        async stop(){log.closed++},
      }
    },
    listen:async()=>({url:origin,async close(){}}),
  })
  t.after(async()=>{
    await gui.close();await host.dispose()
    assert.deepEqual(log.forbidden,[])
    assert.equal(frames.size+chunks.size+close.size,0)
    assert.equal(log.closed,fail?0:log.opened.length)
    if (telemetry) {
      assert.deepEqual(telemetry.writes,[])
      for (const lease of telemetry.leases) {
        assert.equal(lease.closed,1)
        assert.equal(lease.notifications.size+lease.end.size,0)
      }
    }
    assert.ok(!host.diagnostics.snapshot().entries.some(e=>e.event.startsWith('recovery.')))
  })
  const api=(path,body)=>host.panel.handleLoopback(request(path,body))
  const paired=(path,body)=>host.panel.handlePaired(request(path,body))
  const state=async()=> (await api('state')).json()
  const connect=async patch=>{
    const result=await api('connect',{...form,...patch})
    assert.equal(result.status,204,await result.text())
    return host.session('test')
  }
  return {state,api,paired,connect,host,log,frame,audio,disconnect}
}

const webcamDeviceId='00000000-0000-4000-8000-000000000033'
const otherModel='00000000-0000-4000-8000-000000000044'
const readPose=async()=>({panArcsec:-36000,tiltArcsec:-31680,zoom:100})
function telemetryFixture() {
  const opened=[], leases=[], writes=[]
  const source={
    opened, leases, writes, scans:0,
    async discover(){
      source.scans++
      return [{id:otherModel,name:'Osmo Pocket 4',rssi:-48},{id:webcamDeviceId,name:'Osmo Pocket 3',rssi:-56}]
    },
    async openWebcamBle(path,id,s) {
      opened.push({path,id})
      s.throwIfAborted()
      if (source.fail) throw Error('private radio failure '+id)
      const notifications=new Set(), end=new Set()
      const lease={notifications,end,closed:0}
      leases.push(lease)
      return {
        onNotification(fn){notifications.add(fn);return ()=>notifications.delete(fn)},
        onClose(fn){end.add(fn);return ()=>end.delete(fn)},
        async close(){lease.closed++},
        writeFFF5(){writes.push('writeFFF5');throw Error('Unexpected BLE write')},
      }
    },
  }
  return source
}

// USB pan = -10°, tilt = -8.8°. The BLE heading has the opposite sign.
function telemetryPose(seq,yaw=10) {
  const payload=new Uint8Array(22), view=new DataView(payload.buffer)
  view.setInt16(0,-1798,true)
  view.setInt16(2,12,true)
  view.setInt16(4,yaw*10,true)
  view.setInt16(8,yaw*10,true)
  view.setInt16(20,88,true)
  payload[6]=0x82
  return encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq,flags:0,payload})
}

async function selectTelemetry(api) {
  const scan=await api('scan',{generation:0})
  assert.equal(scan.status,200)
  const {generation,candidates}=await scan.json()
  assert.ok(candidates.some(row=>row.id===webcamDeviceId))
  return {generation,webcamDeviceId}
}

test('Webcam BLE telemetry requires local opt-in and an explicit scanned Pocket 3',async t=>{
  const telemetry=telemetryFixture()
  const {connect,api,state,paired,log}=await setup(t,{telemetry,read:readPose})
  assert.equal((await state()).connection.capabilities.webcamTelemetry,true)
  assert.equal((await (await paired('state')).json()).connection.capabilities.webcamTelemetry,false)
  assert.equal((await api('connect',{...form,webcamDeviceId})).status,400)
  assert.equal(telemetry.scans,0)
  const choice=await selectTelemetry(api)
  assert.equal((await paired('connect',{...form,...choice})).status,403)
  for (const id of ['00000000-0000-4000-8000-000000000055','',true]) {
    const response=await api('connect',{...form,...choice,webcamDeviceId:id})
    assert.equal(response.status,400)
  }
  const rejected=await api('connect',{...form,...choice,webcamDeviceId:otherModel})
  assert.equal((await rejected.json()).code,'FORM_INVALID')
  assert.equal(log.opened.length,0)
  await connect({generation:(await state()).connection.generation})
  await turn()
  assert.equal((await state()).view.webcamTelemetry,undefined)
  assert.equal(telemetry.scans,1)
  assert.deepEqual(telemetry.opened,[])
})

test('Webcam telemetry waits for valid UVC readback before opening Bluetooth',async t=>{
  const telemetry=telemetryFixture()
  let unavailable=true
  const {connect,api,frame}=await setup(t,{telemetry,read:async()=>{
    if (unavailable) throw Error('No sample')
    return readPose()
  }})
  const s=await connect(await selectTelemetry(api))
  await turn()
  assert.deepEqual(telemetry.opened,[])
  frame()
  assert.equal((await api('preview')).status,200)
  unavailable=false
  await s.webcamControl({axis:'read'},signal())
  await turn()
  assert.deepEqual(telemetry.opened,[{path:'/fixture/capture',id:webcamDeviceId}])
})

test('Webcam telemetry never opens a reader without USB pan and tilt feedback',async t=>{
  for (const profile of [{},{controls:['zoom'],read:async()=>({zoom:100})}]) {
    const telemetry=telemetryFixture()
    const {connect,api,frame}=await setup(t,{...profile,telemetry})
    await connect(await selectTelemetry(api))
    await turn()
    frame()
    assert.equal((await api('preview')).status,200)
    assert.deepEqual(telemetry.opened,[])
  }
})

test('Webcam telemetry verifies three matching poses, stays local, and revokes the old reader on pause and stop',async t=>{
  const telemetry=telemetryFixture()
  const {api,state,connect,paired,frame,log}=await setup(t,{telemetry,read:readPose})
  const session=await connect(await selectTelemetry(api))
  const current=async()=> (await state()).view.webcamTelemetry
  await turn()
  assert.deepEqual(telemetry.opened,[{path:'/fixture/capture',id:webcamDeviceId}])
  const first=telemetry.leases[0]
  const [push]=first.notifications
  push('FFF4',telemetryPose(1))
  push('FFF4',telemetryPose(2))
  assert.deepEqual(await current(),{state:'waiting'})
  const payload=new Uint8Array(24)
  payload[20]=72
  new DataView(payload.buffer).setInt32(5,450,true)
  push('FFF5',encodeDuml({sender:5,receiver:2,cmdSet:13,cmdId:2,seq:3,flags:0,payload}))
  push('FFF4',telemetryPose(4))
  await turn()
  assert.deepEqual(await current(),{state:'live',yawDeg:10,pitchDeg:-8.8,rollDeg:1.2,batteryPercent:72,charging:true})
  const remote=await (await paired('state')).json()
  assert.equal(remote.view.webcamTelemetry,undefined)
  assert.equal(remote.telemetry.attitude,null)
  assert.equal(session.status().control,'uvc')
  assert.equal(session.status().canConfirmPostMotionFrame,false)
  await session.setPrivacyPause(true,signal())
  await turn()
  assert.equal(first.closed,1)
  push('FFF4',telemetryPose(5))
  assert.equal(await current(),undefined)
  await session.setPrivacyPause(false,signal())
  await turn()
  assert.equal(telemetry.leases.length,2)
  for(const seq of [6,7,8]) push('FFF4',telemetryPose(seq))
  assert.deepEqual(await current(),{state:'waiting'})
  const [resumed]=telemetry.leases[1].notifications
  for(const seq of [1,2,3]) resumed('FFF4',telemetryPose(seq))
  assert.equal((await current()).state,'live')
  for(const seq of [4,5,6]) resumed('FFF4',telemetryPose(seq,20))
  assert.deepEqual(await current(),{state:'mismatch'})
  frame()
  assert.equal((await api('preview')).status,200)
  assert.deepEqual(log.controls,[])
  assert.equal((await api('stop',{})).status,204)
  resumed('FFF4',telemetryPose(7))
  assert.equal(await current(),undefined)
})

test('Webcam telemetry resumes after an older step read finishes across a privacy cycle',async t=>{
  const telemetry=telemetryFixture()
  const pending=Promise.withResolvers()
  let reads=0
  const {api,connect,state,log}=await setup(t,{telemetry,read:()=>++reads===2?pending.promise:readPose()})
  const session=await connect(await selectTelemetry(api))
  await turn()
  const cancelled=assert.rejects(session.webcamControl({axis:'step',pan:2,tilt:0},signal()))
  assert.equal(reads,2)
  await session.setPrivacyPause(true,signal())
  const resume=session.setPrivacyPause(false,signal())
  await turn()
  pending.resolve(await readPose())
  await Promise.all([cancelled,resume])
  await turn()
  assert.deepEqual(log.controls,[])
  assert.equal(reads,3)
  assert.equal(telemetry.leases.length,2)
  assert.deepEqual((await state()).view.webcamTelemetry,{state:'waiting'})
})

for(const failure of ['open','disconnect']) test('Webcam BLE '+failure+' failure leaves USB preview and controls active',async t=>{
  const telemetry=telemetryFixture()
  telemetry.fail=failure==='open'
  const {api,state,connect,frame,log}=await setup(t,{telemetry,read:readPose})
  const s=await connect(await selectTelemetry(api))
  await turn()
  if (!telemetry.fail) {
    const [lost]=telemetry.leases[0].end
    lost()
    await turn()
  }
  const snapshot=await state()
  assert.deepEqual(snapshot.view.webcamTelemetry,{state:'lost'})
  assert.equal(snapshot.connection.stage,'connected')
  assert.ok(!JSON.stringify(snapshot).includes(webcamDeviceId))
  frame()
  assert.equal((await api('preview')).status,200)
  const result=await s.webcamControl(pan,signal())
  assert.ok(result.applied.includes('webcam=panTilt'))
  assert.deepEqual(log.controls,[pan])
  assert.equal(telemetry.opened.length,1)
  assert.deepEqual((await state()).view.webcamTelemetry,{state:'lost'})
})

test('silent video reaches panel, AI look, crop, comparison and local output with no network session',async t=>{
  const {connect,state,api,paired,log,frame,audio}=await setup(t,{controls:[]})
  assert.equal((await state()).connection.capabilities.usbWebcam,true)
  assert.equal((await (await paired('state')).json()).connection.capabilities.usbWebcam,false)
  assert.equal((await paired('connect',form)).status,403)
  assert.equal(log.opened.length,0)
  const session=await connect()
  assert.deepEqual(log.opened,[{resolution:'720p',fps:30,audio:false}])
  const info=session.status()
  assert.equal(info.networkMode,networkMode)
  assert.equal(info.control,'none')
  assert.equal(info.canConfirmPostMotionFrame,false)
  assert.equal(info.rtmp,'stopped')
  assert.equal(info.ble,'disconnected')
  assert.deepEqual(info.activeInputs,[])
  assert.equal((await state()).connection.stage,'connected')
  assert.equal((await state()).view.muted,true)
  frame();audio()
  assert.equal(log.frames.length,1)
  assert.equal(log.pcm.length,0)
  assert.deepEqual(new Uint8Array(await (await api('preview')).arrayBuffer()),jpeg)
  const view=await session.look('stable',signal())
  assert.equal(view.captureEarliestMs,null)
  assert.equal(view.attachment.attachmentId,'img1')
  const region={x:0,y:0,width:0.5,height:0.5}
  assert.equal((await session.zoom(region,signal())).attachment.attachmentId,'img2')
  assert.deepEqual(log.crop,[region])
  await session.compareFrames({action:'snapshot'},signal())
  frame(235)
  assert.equal((await session.compareFrames({action:'compare'},signal())).baselineInitialized,false)
  await assert.rejects(session.webcamControl(pan,signal()))
  await assert.rejects(session.fetchMedia({action:'list'},signal()))
  assert.throws(()=>session.move(1,2,signal()))
  assert.equal((await api('stop',{})).status,204)
  assert.equal(session.status().webcam,undefined)
  assert.equal((await api('preview')).status,404)
})

test('portrait opt-in waits for both tracks, revokes previews, PCM and stale baselines on pause and disconnect',async t=>{
  const {state,api,connect,log,frame,audio,disconnect,host}=await setup(t,{manual:true})
  const pending=connect({webcamAudio:true,resolution:'1080p',fps:25})
  await turn()
  frame()
  await turn()
  assert.notEqual((await state()).connection.stage,'connected')
  audio()
  const session=await pending
  assert.deepEqual(session.status().activeInputs,['camera_mic'])
  assert.equal(session.status().webcam.height,1920)
  frame();audio();await turn()
  assert.equal(log.pcm.length,1)
  assert.equal(log.pcm[0].source,'camera_mic')
  await session.compareFrames({action:'snapshot'},signal())
  await session.setPrivacyPause(true,signal())
  frame();audio();await turn()
  assert.equal(log.pcm.length,1)
  assert.equal(log.frames.length,1)
  assert.equal((await api('preview')).status,404)
  await assert.rejects(session.look('stable',signal()))
  await assert.rejects(session.webcamControl(pan,signal()))
  await session.setPrivacyPause(false,signal())
  assert.deepEqual(log.pauses,[true,'worker:true','worker:false',false])
  frame(105)
  assert.equal((await session.compareFrames({action:'compare'},signal())).baselineInitialized,true)
  disconnect()
  await turn();await turn()
  assert.equal(host.session('test'),undefined)
  assert.equal((await api('preview')).status,404)
  assert.equal(log.closed,1)
  assert.equal(log.opened.length,1)
})

test('pending resume cannot leak media before its ACK, and a newer pause wins',async t=>{
  let release
  const {connect,state,frame,audio,log,host,paired}=await setup(t,{privacy:p=>p?undefined:new Promise(resolve=>{release=resolve})})
  const session=await connect({webcamAudio:true})
  await session.setPrivacyPause(true,signal())
  const epoch=(await state()).epoch
  assert.equal((await paired('device-control',{epoch,scope:'privacy',paused:false})).status,403)
  assert.equal((await paired('action',{epoch,action:'togglePrivacy'})).status,403)
  host.setSessionScope('shared')
  const other=host.session('other')
  const resume=session.setPrivacyPause(false,signal())
  frame();audio()
  assert.equal((await state()).view.privacyPaused,true)
  await other.setPrivacyPause(true,signal())
  release()
  await resume
  frame();audio()
  assert.equal(session.status().privacyPaused,true)
  assert.equal(log.pcm.length+log.frames.length,0)
  await assert.rejects(session.setPrivacyPause(false,signal()),/隐私暂停/)
  const allowed=other.setPrivacyPause(false,signal())
  release()
  await allowed
  assert.equal(session.status().privacyPaused,false)
})

test('panel and agent share one serialized UVC target, no DUML fallback, no retry or assumed settle',async t=>{
  let done
  const {connect,log,paired,api,state}=await setup(t,{control:()=>new Promise(resolve=>{done=resolve})})
  const session=await connect()
  const epoch=(await state()).epoch
  assert.equal(session.status().control,'uvc')
  const body={scope:'webcam',epoch,input:pan}
  assert.deepEqual((await (await paired('state')).json()).view.webcam.controls,[])
  assert.equal((await paired('device-control',body)).status,403)
  assert.equal((await api('device-control',{epoch,scope:'gimbal',joystick:{x:1,y:0}})).status,409)
  const tools=new Map()
  registerTools({tools:{register:t=>tools.set(t.name,t)}},session)
  const run=args=>tools.get('pocket_gimbal_settings').execute(args,{signal:signal()})
  await assert.rejects(run({webcam:pan,speed:'slow'}))
  await assert.rejects(run({webcam:{axis:'roll',value:1}}))
  const task=run({webcam:pan})
  await turn()
  await assert.rejects(run({webcam:pan}))
  assert.deepEqual(log.controls,[pan])
  done()
  const result=await task
  assert.match(result.notes[0],/未确认/)
  const zoom={axis:'zoom',value:125}
  const sent=api('device-control',{...body,input:zoom})
  await turn()
  done()
  const reply=await sent
  assert.equal(reply.status,200,await reply.text())
  assert.deepEqual(log.controls,[pan,zoom])
})

test('MCP and watch continue on Webcam video without a fake RTMP publisher or motion timestamp',async t=>{
  const {connect,host,log,frame}=await setup(t)
  const session=await connect()
  const server=createPocketMcpServer({session,getConsoleInfo:()=>({url:origin})})
  const call=async name=>{
    const output=await server.handleMessage({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}})
    assert.equal(output.result.isError,false)
    return JSON.parse(output.result.content[0].text)
  }
  const result=await call('pocket_console')
  assert.equal(result.connected,true)
  assert.match(result.hint,/Webcam/)
  assert.equal((await call('pocket_reconnect')).alreadyConnected,true)
  await assert.rejects(host.setInputMode('user_mic'))
  await assert.rejects(session.trackSubject({action:'stop'},signal()))
  await assert.rejects(session.cameraControl({action:'photo'},signal()))
  host.setWatch(true)
  await session.webcamControl(pan,signal())
  frame(2);frame(249)
  await turn()
  assert.ok(log.saved.length>0)
  assert.equal(session.status().canConfirmPostMotionFrame,false)
})

test('an unconfirmed target is never retried, and a new sample is required for comparison',async t=>{
  const {connect,frame,log}=await setup(t,{control:()=>{ throw Error('private driver name') }})
  const session=await connect()
  frame()
  await session.compareFrames({action:'snapshot'},signal())
  await assert.rejects(session.webcamControl(pan,signal()),/部分目标可能已执行/)
  await assert.rejects(session.compareFrames({action:'compare'},signal()),/尚未收到/)
  frame(5)
  assert.equal((await session.compareFrames({action:'compare'},signal())).baselineInitialized,true)
  assert.deepEqual(log.controls,[pan])
})

test('UVC readback, session slots and steps use fresh raw values and isolate paired viewers',async t=>{
  const p={panArcsec:-360,tiltArcsec:-31680,zoom:100}
  const {connect,api,state,log,paired}=await setup(t,{read:async()=>({...p}),control:cmd=>{
    p.panArcsec=cmd.pan*3600;p.tiltArcsec=cmd.tilt*3600
  }})
  const s=await connect()
  const exec=input=>s.webcamControl(input,signal())
  const status=s.status()
  const pos=status.webcamState.position
  assert.equal(pos.pan,-.1)
  assert.equal(pos.tilt,-8.8)
  assert.equal(status.attitude,null)
  assert.equal((await (await paired('state')).json()).view.webcamState,undefined)
  assert.equal((await (await paired('state')).json()).view.webcam.readback,undefined)
  const slot=action=>({axis:'preset',action,slot:'A'})
  await exec(slot('save'))
  assert.deepEqual((await state()).view.webcamState.presets.A,{pan:0,tilt:-9})
  await s.setPrivacyPause(true,signal())
  assert.equal(s.status().webcamState,undefined)
  await assert.rejects(exec({axis:'read'}))
  await s.setPrivacyPause(false,signal())
  assert.equal(s.status().webcamState.position,undefined)
  assert.deepEqual((await state()).view.webcamState.presets.A,{pan:0,tilt:-9})
  p.panArcsec=5*3600
  const step={axis:'step',pan:2,tilt:2}
  const reply=await api('device-control',{epoch:(await state()).epoch,scope:'webcam',input:step})
  assert.equal((await reply.json()).webcamMatch,true)
  assert.deepEqual(log.controls,[{axis:'panTilt',pan:7,tilt:-7}])
  assert.equal((await exec(slot('goto'))).webcamMatch,true)
  assert.deepEqual(log.controls[1],{axis:'panTilt',pan:0,tilt:-9})
  await exec(slot('clear'))
  await assert.rejects(exec(slot('goto')))
  p.panArcsec=215*3600
  await assert.rejects(exec(step),/边界/)
  for (const invalid of [{...step,pan:6},{...step,pan:.5},{axis:'step',pan:0,tilt:0},
      {axis:'read',value:0},{...slot('save'),slot:'G'},{...slot('clear'),label:'private'}]) {
    assert.equal(parseDeviceControlPayload({scope:'webcam',input:invalid}),null)
    await assert.rejects(exec(invalid))
  }
  assert.equal(log.controls.length,2)
  await api('stop',{})
  assert.equal(s.status().webcamState,undefined)
})

test('Webcam zoom and recenter use the shared tools, report differences and never resend',async t=>{
  let fails=false
  const {connect,log}=await setup(t,{read:async()=>{
    if (fails) throw Error('private path')
    return {panArcsec:0,tiltArcsec:0,zoom:104}
  }})
  const session=await connect()
  const tools=new Map()
  registerTools({tools:{register:t=>tools.set(t.name,t)}},session)
  const run=(name,args)=>tools.get('pocket_'+name).execute(args,{signal:signal()})
  for(const args of [{zoom:1.05,extra:true},{zoom:1.05,sync_params:true},{action:'photo'},{sync_params:false}])
    await assert.rejects(run('camera_control',args))
  await assert.rejects(run('recenter',{mode:'center',extra:0}))
  await assert.rejects(run('recenter',{mode:'selfie'}))
  assert.deepEqual(log.controls,[])
  const result=await run('camera_control',{zoom:1.05})
  assert.equal(result.webcamMatch,false)
  assert.match(result.notes[0],/偏差/)
  assert.equal((await run('camera_control',{sync_params:true})).status.webcamState.position.zoom,104)
  assert.equal((await run('recenter',{mode:'center'})).webcamState.position.pan,0)
  fails=true
  const partial=await run('gimbal_settings',{webcam:pan})
  assert.equal(partial.webcamMatch,undefined)
  assert.equal(partial.status.webcamState.position,undefined)
  assert.match(partial.notes[0],/读回失败/)
  await assert.rejects(run('gimbal_settings',{webcam:{axis:'step',pan:1,tilt:1}}),/无法读取/)
  assert.deepEqual(log.controls,[{axis:'zoom',value:105},{axis:'panTilt',pan:0,tilt:0},pan])
})

test('privacy cycles invalidate pending UVC step reads even after a fast resume',async t=>{
  let pending
  const data={panArcsec:0,tiltArcsec:0,zoom:100}
  const {connect,log}=await setup(t,{read:async()=>pending?.promise??data})
  const s=await connect()
  pending=Promise.withResolvers()
  const step=s.webcamControl({axis:'step',pan:1,tilt:1},signal())
  await s.setPrivacyPause(true,signal())
  await s.setPrivacyPause(false,signal())
  pending.resolve(data)
  await assert.rejects(step)
  assert.equal(s.status().webcamState.position,undefined)
  assert.deepEqual(log.controls,[])
})

test('UVC writes fence image tools, while the preview and read-only control still work',async t=>{
  const write=Promise.withResolvers()
  const {connect,frame,log}=await setup(t,{control:()=>write.promise,read:async()=>({panArcsec:0,tiltArcsec:0,zoom:100})})
  const s=await connect()
  frame(1)
  await s.compareFrames({action:'snapshot'},signal())
  await s.webcamControl({axis:'read'},signal())
  frame(2)
  assert.equal((await s.compareFrames({action:'compare'},signal())).baselineInitialized,false)
  const task=s.webcamControl(pan,signal())
  const count=log.frames.length
  frame(3)
  assert.ok(log.frames.length>count)
  await assert.rejects(s.look('stable',signal()),/构图/)
  await assert.rejects(s.zoom({x:0,y:0,width:.5,height:.5},signal()),/构图/)
  await assert.rejects(s.compareFrames({action:'compare'},signal()),/构图/)
  write.resolve()
  await task
  frame(4)
  assert.equal((await s.compareFrames({action:'compare'},signal())).baselineInitialized,true)
})

test('stopping while the first camera sample is pending releases the helper once',async t=>{
  const {api,log,host,frame}=await setup(t,{manual:true})
  const starting=api('connect',form)
  await turn()
  assert.equal(log.opened.length,1)
  assert.equal((await api('stop',{})).status,204)
  assert.notEqual((await starting).status,204)
  frame()
  assert.equal(log.frames.length,0)
  assert.equal(host.session('test'),undefined)
  assert.equal(log.closed,1)
})

test('startup disconnect, permission denial, format mismatch and pause failure close cleanly',async t=>{
  const first=await setup(t,{manual:true})
  const pending=first.api('connect',form)
  await turn()
  first.disconnect()
  assert.equal((await (await pending).json()).code,'WEBCAM_DISCONNECTED')
  const second=await setup(t,{fail:'WEBCAM_PERMISSION'})
  const message=await (await second.api('connect',form)).json()
  assert.equal(message.code,'WEBCAM_PERMISSION')
  assert.ok(!JSON.stringify(message).includes('secret'))
  const third=await setup(t,{ready:{audio:true}})
  assert.equal((await (await third.api('connect',form)).json()).code,'WEBCAM_FORMAT')
  const fourth=await setup(t,{privacy:()=>{throw Error('fixture')}})
  const session=await fourth.connect()
  await assert.rejects(session.setPrivacyPause(true,signal()),/已停止/)
  await turn()
  assert.equal(fourth.host.session('test'),undefined)
})
