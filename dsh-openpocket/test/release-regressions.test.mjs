// Offline safety and lifecycle checks. All devices, sockets, media, and storage are synthetic.
// Regression coverage for the pre-release review of ece1d2d.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createPocketHost, createPocketPanel, mockBridge, mountPocket } from '../lib/index.js'
import { encodeDuml, decodeDuml } from '../lib/duml.js'
import { parseDatagram } from '../lib/datalink.js'
import { socketPeer } from './fixtures/sta-peer.mjs'
import { createLocalAvBridge } from '../native/local-streams.mjs'
import { bindPocketCommands } from '../lib/pocket-command.js'
import { consoleSupport } from '../lib/platform.js'

const consent = {execute: true, confirmRisk: true}
const signal = () => new AbortController().signal
const pose = (seq, {blocked = false, yaw = 0} = {}) => {
  const payload = new Uint8Array(12)
  payload[6] = 6
  payload[10] = blocked ? 0x40 : 0
  new DataView(payload.buffer).setInt16(8, Math.round(yaw * 10), true)
  return encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq,flags:0,payload})
}
async function fixture(t, {vision = false} = {}) {
  const m = mockBridge(), s = signal(), counts = {video:0, audio:0, saved:0, captions:0}
  const host = createPocketHost({
    openpocketPlatform: {bridge:m.bridge, acceptsImages:()=>!vision,
      resolveCredential:()=>({}),
      async fetch(_url,{body}) {
        if (String(body).includes('data:image/jpeg;base64,')) counts.captions++
        return Response.json({choices:[{message:{content:'fixture'}}]})
      },
      speechProvider:{
      outputRateHz:24000, openSTT(){ throw Error('Unexpected speech') }, async *tts(){}
    }},
    attachments:{async saveImage({data}) {
      counts.saved++
      return {attachmentId:'synthetic',mediaType:'image/jpeg',bytes:data.length,width:2,height:2}
    }},
    emit(name){ if (name === 'openpocket/audio-input') counts.audio++ }
  }, vision ? {vision:{baseUrl:'https://example.invalid/v1',model:'mock',credentialRef:'fixture'}} : {})
  const link = await m.bridge.ble.connect('fixture',s)
  const media = await m.bridge.rtmp.listen({},s)
  await host.attach({...consent,sessionId:'fixture',link,media})
  host.onVideoFrame(()=>counts.video++)
  t.after(async()=>{
    m.lifecycle({type:'link',link:'rtmp',connected:false})
    await host.dispose()
  })
  function frame(received=m.bridge.lifecycle.now()) {
    m.frame({received,ptsMs:received.atMs,captureEarliestMs:received.atMs,
      jpeg:Uint8Array.of(255,216,255,217),lumaGrid:new Uint8Array(144)})
  }
  return {m, host, session:host.session('fixture'), counts, frame, link, s}
}

test('STA 刹停后不再重发未确认的原动作', async t=>{
  const m=mockBridge(), peer=socketPeer(), s=signal()
  const link=await m.bridge.ble.connect('fixture',s)
  const media=await m.bridge.rtmp.listen({},s)
  media.openStaControl=async()=>peer.socket
  const original=peer.socket.send, writes=[]
  peer.socket.send=async raw=>{
    const packet=parseDatagram(raw)
    if(packet.kind===5){
      const f=decodeDuml(packet.content)
      if(f.cmdSet===4 && f.cmdId===0x14) {writes.push(f.seq);return}
    }
    await original(raw)
  }
  const app=await mountPocket(m.bridge,link,media,{
    status:()=>({rtmp:'streaming',control:'sta',ble:'connected'}),
    interruptMotion(){},emit(){},quiet:()=>true,report(){}
  },undefined,{...consent,controlRoute:'sta',delayMs:0,jitterMs:0})
  t.after(()=>app.stop())
  m.advance(1)
  peer.sendFrame(pose(1),1)
  const moving=app.session.move(5,0,s).catch(()=>{})
  await wait(20)
  assert.equal(writes.length,1,'模拟链路应已发出第一条动作')
  const stopped = await app.session.stopGimbal({},s)
  assert.equal(stopped.stoppedMotion,true)
  await moving
  const before=writes.length
  await wait(500)
  assert.equal(writes.filter(seq=>seq===writes[0]).length,before,'已刹停的动作被重发')
})

test('运动堵转后仍能执行宿主隐私暂停，或宿主已自动暂停',async t=>{
  const {m,session,s,counts,frame}=await fixture(t)
  m.advance(1000)
  m.notify(pose(1))
  const moving=session.moveVelocity({yawDps:10,durationMs:250},s)
  await wait(5)
  m.advance(20)
  m.notify(pose(2,{blocked:true}))
  await assert.rejects(moving,{code:'blocked'})
  let error
  try {await session.setPrivacyPause(true,s)} catch(e) {error=e.code}
  m.advance(5)
  frame()
  assert.equal(counts.video,0,'堵转后隐私暂停返回 '+(error??'OK')+'，订阅者不应收到画面')
})

test('停播指令发出后应立即停止向插件分发视频',async t=>{
  const {m,host,link,counts,frame}=await fixture(t)
  link.writeFFF5=async()=>{throw Error('模拟无法确认停播')}
  const stopped=host.stop()
  assert.equal(m.view.rtmp,'stopped')
  for(let i=0;i<4;i++){m.advance(120);frame()}
  await stopped
  assert.equal(counts.video,0)
})

test('恢复后拒收时间戳仍处在隐私暂停区间的 JPEG 和 PCM',async t=>{
  const {m,session,s,counts,frame}=await fixture(t)
  m.advance(1000)
  await session.setPrivacyPause(true,s)
  m.advance(800)
  const received=m.bridge.lifecycle.now()
  m.advance(200)
  await session.setPrivacyPause(false,s)
  m.advance(1)
  frame(received)
  m.pcm({received,source:'camera_mic',pcm:new Uint8Array(16),sampleRateHz:48000,channels:2})
  await wait(1)
  assert.deepEqual([counts.video,counts.audio],[0,0])
})

test('stopWatch 在关闭状态下重复执行仍然关闭', async t=>{
  const {m}=await fixture(t)
  assert.equal(m.view.watching,false)
  m.action('stopWatch')
  assert.equal(m.view.watching,false)
})

test('只返回状态的回中操作不产生图像附件或视觉请求', async t=>{
  const {m,session,s,counts,frame}=await fixture(t, {vision:true})
  m.advance(1000)
  m.notify(pose(1,{yaw:-50}))
  const center=session.recenter('center',s)
  m.notify(encodeDuml({...decodeDuml(m.writes.at(-1)),sender:4,receiver:2,flags:0x80,payload:Uint8Array.of(0)}))
  for(const [i,yaw] of [-10,0,0,0].entries()){
    m.advance(120)
    m.notify(pose(i+2,{yaw}))
  }
  m.advance(10)
  frame()
  await center
  assert.deepEqual({saved:counts.saved, captions:counts.captions},{saved:0, captions:0})
})

test('本机流关闭应覆盖尚未完成的启动',async t=>{
  const av=createLocalAvBridge({serverFactory:()=>{
    const server=new EventEmitter()
    server.listen=()=>queueMicrotask(()=>server.emit('listening'))
    server.address=()=>({port:14500})
    server.close=cb=>cb?.()
    return server
  }})
  t.after(()=>av.close())
  const opening=av.enable(0)
  await av.stopStream()
  await opening.catch(()=>{})
  assert.equal(av.status().enabled,false)
})

test('相机参数回读和转速曲线应能传给面板',async t=>{
  const p=createPocketPanel()
  t.after(()=>p.close())
  p.telemetry({device:{cameraParams:{iso:800,aeLock:true},steerCurve:'linear',presets:[]}})
  const resp=await p.handleLoopback(new Request('http://127.0.0.1:12345/api/state'))
  const d=(await resp.json()).telemetry.device
  assert.deepEqual([d.cameraParams?.iso,d.cameraParams?.aeLock,d.steerCurve],[800,true,'linear'])
})

for (const platform of ['darwin','win32']) test(`已配对侧栏可以读取网页实际生成的带版本号预览 URL (${platform})`,async t=>{
  const panel=createPocketPanel()
  panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'synthetic'})
  panel.setPreview('synthetic',Uint8Array.of(255,216,255,217))
  let handler,command
  const prefix='/p/'+'b'.repeat(64)+'/'
  const mac=bindPocketCommands({
    connection:platform==='win32'?{fetch:{register(){return async()=>{}}}}:undefined,
    get:key=>key==='webServer'?{register:r=>{handler=r.handler;return ()=>{}}}:
      key==='remoteWebUiPairing'?{isPairedDevice:()=>true}:undefined,
    commands:{register:c=>command=c}
  }, {panel},{helperPath:'/synthetic/pocket'},{support:consoleSupport(platform),
    listen:async()=>({url:'http://127.0.0.1:31000'+prefix,close:async()=>{}}),open:async()=>{assert.equal(platform,'darwin')}})
  t.after(async()=>{await mac.dispose();panel.close()})
  const result=await command.handler({agent:{id:'fixture'},signal:signal(),rawInput:''})
  assert.equal(result.kind,'success')
  const get=path=>new Promise(resolve=>{
    let status
    const res=Object.assign(new EventEmitter(),{writeHead(s){status=s},write(){return true},end(){resolve(status)}})
    handler({url:'/sidebar/openpocket'+prefix+path,method:'GET',headers:{}},res)
  })
  assert.equal(await get('api/preview'),200)
  assert.equal(await get('api/preview?v=1'),200)
})

test('巡航尚未返回时，刹停和隐私暂停仍能立即提交',async t=>{
  const {readFile}=await import('node:fs/promises')
  const {runInNewContext}=await import('node:vm')
  const panel=createPocketPanel(), held=Promise.withResolvers(), received=[]
  t.after(()=>{held.resolve();panel.close()})
  panel.bindConnection({interfaces:async()=>[],wifiNetworks:async()=>[]})
  panel.display.onAction(()=>{})
  panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'fixture'})
  panel.telemetry({device:{presets:['A','B']}})
  panel.bindDeviceControl(async req=>{
    received.push(req.action??(req.path?'patrol':req.scope))
    if(req.path)await held.promise
    return {applied:['synthetic'],status:{}}
  })
  class Element {
    dataset={}; attributes={}; listeners=new Map(); value=''; checked=false
    addEventListener(k,fn){this.listeners.set(k,fn)}
    click(){if(!this.disabled)this.listeners.get('click')?.({preventDefault(){}})}
    setAttribute(k,v){this.attributes[k]=v}
    getAttribute(k){return this.attributes[k]??null}
    removeAttribute(k){delete this.attributes[k]}
    append(){} replaceChildren(){} querySelectorAll(){return []}
  }
  const elements=new Map()
  const byId=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)}
  const document={getElementById:byId,querySelectorAll:()=>[],createElement:()=>new Element()}
  let view
  class EventSource {addEventListener(name,fn){if(name==='view')view=fn}}
  const origin='http://127.0.0.1:31000'
  const fetch=(path,init={})=>panel.handleLoopback(new Request(origin+'/'+path,{
    ...init,headers:{...init.headers,Origin:origin}
  }))
  const code=await readFile(new URL('../web/panel.mjs',import.meta.url),'utf8')
  runInNewContext(code,{document,EventSource,fetch,AbortSignal})
  view({data:await (await fetch('api/state')).text()})
  await wait(5)
  byId('preset-patrol').click()
  await wait(5)
  assert.deepEqual(received,['patrol'])
  byId('gimbal-brake').click()
  byId('privacy-toggle').click()
  await wait(5)
  assert.deepEqual(received,['patrol','stop_gimbal','privacy'])
})

test('shared sessions cannot override another session or the operator after an idempotent pause',async t=>{
  const {host,session,m,s,counts,frame}=await fixture(t)
  host.setSessionScope('shared')
  const other=host.session('other')
  await session.setPrivacyPause(true,s)
  await other.setPrivacyPause(true,s)
  await assert.rejects(other.setPrivacyPause(false,s),/隐私暂停/)
  assert.equal((await session.setPrivacyPause(false,s)).paused,false)
  m.action('togglePrivacy')
  assert.equal(m.view.privacyPaused,true)
  for (const caller of [other,session,host.session()]) {
    await caller.setPrivacyPause(true,s)
    await assert.rejects(caller.setPrivacyPause(false,s),/隐私暂停/)
  }
  m.advance(100);frame()
  assert.equal(counts.video,0)
  m.action('togglePrivacy')
  m.advance(100);frame()
  assert.equal(counts.video,1)
})

test('a video-only host can start and a stale mic producer cannot rejoin after interruption',async t=>{
  const m=mockBridge(), s=signal(), microphones=[], samples=[]
  m.bridge.lifecycle.openUserMic=async fn=>{microphones.push(fn);return ()=>{}}
  const host=createPocketHost({
    openpocketPlatform:{bridge:m.bridge,acceptsImages:()=>true},
    attachments:{async saveImage(){throw Error('unexpected image')}},
    emit(event,payload){if(event==='openpocket/audio-input')samples.push(payload.pcm[0])}
  })
  t.after(async()=>{m.lifecycle({type:'link',link:'rtmp',connected:false});await host.dispose()})
  await host.attach({...consent,sessionId:'fixture',link:await m.bridge.ble.connect('fixture',s),
    media:await m.bridge.rtmp.listen({},s)})
  await host.setInputMode('user_mic')
  const mic=(index,byte)=>{
    m.advance(50)
    microphones[index]({received:m.bridge.lifecycle.now(),source:'user_mic',sampleRateHz:16000,
      channels:1,pcm:Uint8Array.of(byte,0)})
  }
  mic(0,1);mic(0,2)
  m.lifecycle({type:'micInvalidated'})
  assert.deepEqual(m.view.activeInputs,[])
  await host.setInputMode('user_mic')
  assert.deepEqual(m.view.activeInputs,['user_mic'])
  mic(0,3);mic(1,4)
  await wait(1)
  assert.deepEqual(samples,[1,4])
})

test('resume filters stale capture times and overlapping microphone buffers while fresh data flows',async t=>{
  const {m,session,s,frame,counts}=await fixture(t)
  m.advance(40)
  await session.setPrivacyPause(true,s)
  m.advance(100)
  await session.setPrivacyPause(false,s)
  m.advance(1)
  const received=m.bridge.lifecycle.now()
  m.frame({received,ptsMs:141,captureEarliestMs:130,jpeg:Uint8Array.of(1)})
  m.pcm({source:'camera_mic',received,sampleRateHz:48000,channels:2,pcm:new Uint8Array(1920)})
  assert.deepEqual([counts.video,counts.audio],[0,0])
  m.advance(20)
  frame()
  m.pcm({source:'camera_mic',received:m.bridge.lifecycle.now(),sampleRateHz:48000,channels:2,pcm:new Uint8Array(1920)})
  assert.deepEqual([counts.video,counts.audio],[1,1])
})

test('a failed privacy callback shuts down both media and the device session',async()=>{
  const m=mockBridge(),s=signal(),events=[]
  const link=await m.bridge.ble.connect('fixture',s), media=await m.bridge.rtmp.listen({},s)
  const app=await mountPocket(m.bridge,link,media,{
    status:()=>({rtmp:'streaming',control:'ble',ble:'connected'}),
    emit(){},quiet:()=>true,report(){},interruptMotion(){},async stopCameraStream(){events.push('closed')},
    setPrivacyPaused(){throw Error('unavailable')},stopping(){throw Error('unavailable')},
    videoFrame:()=>events.push('frame')
  },undefined,{...consent,delayMs:0,jitterMs:0})
  await assert.rejects(app.session.setPrivacyPause(true,s),/Session stopped/)
  m.frame({received:m.bridge.lifecycle.now(),ptsMs:0,captureEarliestMs:0,jpeg:Uint8Array.of(1)})
  await app.stop()
  assert.equal(m.view.rtmp,'stopped')
  assert.deepEqual(events,['closed'])
})

test('BLE control also waits for publisher approval before delivering media',async()=>{
  const m=mockBridge(), s=signal(), pending=Promise.withResolvers(), events=[]
  const link=await m.bridge.ble.connect('fixture',s),media=await m.bridge.rtmp.listen({},s)
  media.verifyPublisher=async()=>{events.push('check');await pending.promise}
  const opening=mountPocket(m.bridge,link,media,{
    status:()=>({rtmp:'streaming',control:'ble',ble:'connected'}),
    emit(){},quiet:()=>false,report(){},interruptMotion(){},async stopCameraStream(){},
    videoFrame:()=>events.push('frame')
  },undefined,{...consent,delayMs:0,jitterMs:0})
  await wait(0)
  m.frame({received:m.bridge.lifecycle.now(),ptsMs:0,captureEarliestMs:0,jpeg:Uint8Array.of(1)})
  pending.reject(Error('declined'))
  await assert.rejects(opening,/declined/)
  assert.deepEqual(events,['check'])
})

test('a repeated start preserves the wake budget across paths, presets and tracking',async t=>{
  const m=mockBridge(), s=signal(), started=Promise.withResolvers()
  const link=await m.bridge.ble.connect('fixture',s), media=await m.bridge.rtmp.listen({},s)
  const app=await mountPocket(m.bridge,link,media,{
    status:()=>({rtmp:'streaming',control:'ble',ble:'connected'}),
    emit(){},quiet:()=>false,report:assert.fail,interruptMotion(){},async stopCameraStream(){},
    async wake(_frames,signal){
      started.resolve(signal)
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve('NO_OP'),{once:true}))
    }
  },undefined,{...consent,delayMs:0,jitterMs:0})
  t.after(()=>app.stop())
  m.advance(1000)
  m.notify(pose(1))
  app.watch(true)
  for (const value of [0,255]) {
    m.advance(1)
    const received=m.bridge.lifecycle.now()
    m.frame({received,ptsMs:received.atMs,captureEarliestMs:received.atMs,
      jpeg:Uint8Array.of(1),lumaGrid:Uint8Array.of(value)})
  }
  const wake=await started.promise
  const preset=action=>({preset:{action,slot:'A'}})
  await app.session.gimbalSettings(preset('save'),s)
  await app.session.runGimbalPath({presets:['A','A'],loops:1,dwellMs:0},s)
  m.action('startWatch')
  assert.equal(wake.aborted,false)
  await app.session.gimbalSettings(preset('goto'),s)
  assert.throws(()=>app.session.gimbalSettings(preset('goto'),s),/budget/)
  assert.throws(()=>app.session.trackSubject({action:'start'},s),/budget/)
  await assert.rejects(app.session.runGimbalPath({presets:['A','A'],loops:1,dwellMs:0},s),/budget/)
  await app.manualSettings(preset('goto'),s)
  app.watch(false)
  assert.equal(wake.aborted,true)
})

test('emergency stop gates media immediately and retains the STA link for the final brake',async t=>{
  const m=mockBridge(),peer=socketPeer(),s=signal(),events=[],video=[]
  const link=await m.bridge.ble.connect('fixture',s),media=await m.bridge.rtmp.listen({},s)
  media.openStaControl=async()=>peer.socket
  const app=await mountPocket(m.bridge,link,media,{
    status:()=>({rtmp:'streaming',control:'sta',ble:'connected'}),
    emit(){},quiet:()=>true,report(){},interruptMotion(){},videoFrame:f=>video.push(f),
    trace:e=>events.push(e),async stopCameraStream(){}
  },undefined,{...consent,controlRoute:'sta',delayMs:0,jitterMs:0})
  t.after(()=>app.stop())
  m.advance(1)
  peer.sendFrame(pose(1),1)
  const move=app.session.moveVelocity({yawDps:10,durationMs:1000},s)
  const cancelled=assert.rejects(move)
  await wait(10)
  m.action('emergencyStop')
  m.advance(50)
  m.frame({received:m.bridge.lifecycle.now(),ptsMs:51,captureEarliestMs:51,jpeg:Uint8Array.of(1)})
  assert.equal(m.view.rtmp,'stopped')
  await Promise.all([cancelled,app.stop()])
  assert.equal(video.length,0)
  const velocity=peer.sent.filter(p=>p.cmdSet===4 && p.cmdId===12)
  assert.equal(velocity.length,2)
  assert.deepEqual(velocity.at(-1).payload,new Uint8Array(8))
  assert.equal(events.find(e=>e.event==='gimbal.shutdown_brake')?.fields.result,'acked')
  assert.equal(peer.closed(),true)
})
