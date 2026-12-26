import test from 'node:test'
import assert from 'node:assert/strict'
import {connectBridgeWire,createDesktopBridge,connectRemoteBridge} from 'dsh-pocket-use'
import {serveRemoteBridge} from '../lib/remote-bridge.js'
import {encodeDuml,decodeDuml} from '../lib/duml.js'
import {buildCommand} from '../lib/commands.js'
import {handshakePacket} from '../lib/datalink.js'

const root={enable:true,deviceId:'fictional-camera',localAddress:'192.168.20.5'}
const token='synthetic-auth-value-'.repeat(3), signal=()=>new AbortController().signal
function wires(){
  const callbacks=[],sent=[[],[]],gone=[false,false]
  const pair=[0,1].map(i=>({
    receive(fn,close){callbacks[i]={fn,close};return ()=>{callbacks[i]=undefined}},
    send(text){if(gone[i])throw Error();sent[i].push(JSON.parse(text));queueMicrotask(()=>callbacks[1-i]?.fn(text))},
    close(){if(!gone[i]){gone[i]=true;queueMicrotask(()=>callbacks[1-i]?.close())}},
  }))
  return {pair,sent,gone}
}
function server(options={}){
  const {pair,sent,gone}=wires()
  let publish,closed=0
  const calls=[]
  const edge={now:()=>performance.now(),close:()=>closed++,
    onEvent(fn){publish=fn;return ()=>{publish=undefined}},
    async request(method,args,s){calls.push(method);s.throwIfAborted()
      if(method==='ble.scan')return [{id:root.deviceId,name:'Synthetic'},{id:'other'}]
      if(method==='ble.write') {
        const f=decodeDuml(Buffer.from(args.bytes,'base64'))
        const ack=encodeDuml({...f,sender:4,receiver:2,flags:0xc0,payload:Uint8Array.of(0)})
        publish('notification',{channel:'FFF4',bytes:Buffer.from(ack).toString('base64')},performance.now())
      }
      if(method==='audio.chunk')await options.pause?.(s)
      return true
    }}
  const conn=serveRemoteBridge(pair[1],edge,{...root,secure:true,token})
  return {conn,client:pair[0],edge,calls,sent,gone,get closed(){return closed},
    emit:(name,data)=>publish(name,data,performance.now())}
}
test('package native port routes five primitives, actual DUML bytes, dual tracks and one monotonic epoch',async()=>{
  const f=server(),s=signal(),port=await connectBridgeWire(f.client,token,s),d=createDesktopBridge(port,root)
  const b=d.bridge
  assert.equal((await b.ble.scan(s)).length,1)
  await assert.rejects(b.ble.connect('other',s))
  const link=await b.ble.connect(root.deviceId,s)
  let ack
  const off=await link.subscribeNotifications((channel,raw)=>{ack=[channel,decodeDuml(raw)]})
  await link.armNotifications(s)
  await link.writeFFF5(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},19),s)
  assert.equal(ack[0],'FFF4');assert.equal(ack[1].seq,19)
  const media=await b.rtmp.listen({localAddress:root.localAddress,port:1935,app:'live',streamKey:'pocket'},s)
  const received=[]
  media.onFrame(v=>received.push(v));media.onCameraPcm(c=>received.push(c))
  await b.lifecycle.openUserMic(c=>received.push(c),s)
  const pcm={pcm:'AQACAA==',channels:1,sampleRateHz:48000}
  f.emit('frame',{jpeg:'/9j/2Q==',lumaGrid:Buffer.alloc(144).toString('base64'),ptsMs:0,captureEarliestMs:null})
  f.emit('camera',pcm);f.emit('mic',pcm)
  const sta=await media.openStaControl(s);await sta.send(handshakePacket(20),s)
  assert.deepEqual(received.map(v=>v.source??'jpeg'),['jpeg','camera_mic','user_mic'])
  assert.equal(received[0].received.epoch,port.epoch)
  const actions=[],playback=[]
  b.display.onAction(a=>actions.push(a));b.audioOut.onPlayback(p=>playback.push(p))
  b.display.update({layout:'embodied'});f.emit('action',{action:'toggleLayout'})
  async function* audio(){yield Uint8Array.of(1,0)}
  await b.audioOut.play('say',audio(),24000,s)
  f.emit('playback',{utteranceId:'say',phase:'end',route:'headphones'})
  await sta.close();await media.stop();await link.disconnect();off()
  assert.deepEqual(actions,['toggleLayout']);assert.equal(playback[0].route,'headphones')
  assert.ok(f.calls.includes('display.update')&&f.calls.includes('audio.end')&&f.calls.includes('sta.send'))
  await d.close();assert.equal(f.closed,1)
})
test('an urgent terminal stop aborts running work and later requests cannot replay',async()=>{
  const f=server({pause:s=>new Promise((_,fail)=>s.addEventListener('abort',()=>fail(Error()),{once:true}))})
  const p=await connectBridgeWire(f.client,token,signal())
  const pending=p.request('audio.chunk',{id:'x',bytes:'AQA='},signal())
  const failed=assert.rejects(pending)
  await new Promise(r=>setImmediate(r))
  await p.request('stop',{},signal());await failed
  await assert.rejects(p.request('audio.chunk',{id:'x',bytes:'AQA='},signal()))
  assert.equal(f.closed,1)
})
test('bad credentials, insecure URL and unapproved TLS cannot reach the device',async()=>{
  const f=server()
  await assert.rejects(connectBridgeWire(f.client,token+'bad',signal()))
  assert.deepEqual(f.calls,[])
  await assert.rejects(connectRemoteBridge('ws://unused.invalid',{...root,token},signal()))
  const w=wires()
  assert.throws(()=>serveRemoteBridge(w.pair[1],f.edge,{...root,token,secure:false}))
})

test('native error replies expose only a registered code and bounded ATT status',async()=>{
  const s=signal(),{pair}=wires(),epoch='synthetic-epoch'
  const privateText='synthetic-private-diagnostic'
  let error={code:'BLE_NOTIFY_FAILED',attStatus:7,message:privateText}
  pair[1].receive(json=>{
    const req=JSON.parse(json)
    const reply=req.kind==='auth' ? {kind:'ready',atMs:100} :
      {kind:'reply',id:req.id,ok:false,value:privateText,error}
    pair[1].send(JSON.stringify({...reply,v:1,epoch,expires:Date.now()+5000}))
  },()=>{})
  const port=await connectBridgeWire(pair[0],token,s)
  await assert.rejects(port.request('ble.arm',{},s),e=>{
    assert.equal(e.stage,'gatt');assert.equal(e.code,'BLE_NOTIFY_FAILED')
    assert.deepEqual(e.detail,{attStatus:7})
    return !e.message.includes(privateText)
  })
  error={code:'BLE_NOTIFY_FAILED',attStatus:256}
  await assert.rejects(port.request('ble.arm',{},s),e=>Object.keys(e.detail).length===0)
  error={code:privateText}
  await assert.rejects(port.request('ble.arm',{},s),{message:'Bridge session unavailable'})
  port.close()
})
test('a private local bridge survives a wall-clock step or event-loop stall that ages its envelope deadlines',async()=>{
  const s=signal(),{pair,gone}=wires(),epoch='synthetic-epoch'
  pair[1].receive(json=>{
    const req=JSON.parse(json)
    const reply=req.kind==='auth' ? {kind:'ready',atMs:100} : {kind:'reply',id:req.id,ok:true,value:'pong'}
    // The child's clock and Node's disagree by a minute: all deadlines look expired here.
    pair[1].send(JSON.stringify({...reply,v:1,epoch,expires:Date.now()-60000}))
  },()=>{})
  const port=await connectBridgeWire(pair[0],token,s)
  const events=[]
  port.onEvent(e=>events.push(e.name))
  pair[1].send(JSON.stringify({v:1,kind:'event',epoch,seq:1,atMs:150,name:'action',data:{action:'center'},expires:Date.now()-60000}))
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(events,['action'])
  assert.equal(await port.request('ble.arm',{},s),'pong')
  assert.equal(gone[0],false)
  // A malformed deadline is still a protocol violation.
  pair[1].send(JSON.stringify({v:1,kind:'event',epoch,seq:2,atMs:160,name:'action',data:{action:'center'},expires:'later'}))
  await new Promise(r=>setImmediate(r))
  assert.equal(gone[0],true)
})
test('edge rejects expired, duplicate and wrong-epoch requests plus unregistered DUML writes',async()=>{
  for(const variant of ['expired','replay','epoch','raw','wrong-bind']){
    const f=server(),p=await connectBridgeWire(f.client,token,signal())
    await p.request('ble.scan',{},signal())
    let m={v:1,kind:'call',epoch:p.epoch,id:2,expires:Date.now()+2000,method:'ble.scan',args:{}}
    if(variant==='expired')m.expires=0
    if(variant==='replay')m.id=1
    if(variant==='epoch')m.epoch='expired-epoch'
    if(variant==='raw'){m.method='ble.write';m.args.bytes=Buffer.from(encodeDuml({sender:2,receiver:4,seq:5,flags:64,cmdSet:4,cmdId:255,payload:new Uint8Array()})).toString('base64')}
    if(variant==='wrong-bind'){m.method='rtmp.listen';m.args.localAddress='0.0.0.0'}
    f.client.send(JSON.stringify(m))
    await new Promise(r=>setImmediate(r))
    assert.equal(f.closed,1);assert.deepEqual(f.calls,['ble.scan'])
  }
})


test('stopping a stalled PCM iterator releases playback without waiting for the provider',async()=>{
  const f=server(),port=await connectBridgeWire(f.client,token,signal()),d=createDesktopBridge(port,root)
  let consumed
  const reached=new Promise(ok=>{consumed=ok})
  const source={[Symbol.asyncIterator](){return {next(){consumed();return new Promise(()=>{})}}}}
  const playback=d.bridge.audioOut.play('stream',source,24000,signal())
  const cancelled=assert.rejects(playback)
  await reached;await d.bridge.audioOut.stop();await cancelled
  assert.equal(f.calls.filter(m=>m==='audio.stop').length,1)
  await d.close()
})

import {PassThrough} from 'node:stream'
import {EventEmitter} from 'node:events'
import {attachGatePipe} from '../native/apple-ble.mjs'
import {launchDesktopBridge} from 'dsh-pocket-use'
import {fileURLToPath} from 'node:url'

function nativeMemory() {
  let receive,closed
  const calls=[]
  return {epoch:'desktop-test',now:()=>10000,onEvent(fn){receive=fn;return ()=>{}},
    onClose(fn){closed=fn;return ()=>{}},close(){closed?.()},calls,
    async request(op){calls.push(op);return true},
    emit(name,data,atMs=10000,epoch='desktop-test'){receive({name,data,atMs,epoch})}}
}

test('delayed BLE control notifications retain original time and epoch; stale RTMP failures survive until revocation',async()=>{
  const port=nativeMemory(),d=createDesktopBridge(port,root),s=signal()
  const link=await d.bridge.ble.connect(root.deviceId,s)
  const stamps=[],events=[]
  const off=await link.subscribeNotifications((_channel,_raw,stamp)=>stamps.push(stamp))
  d.bridge.lifecycle.onEvent(event=>events.push(event))
  const packet={channel:'FFF4',bytes:'AQA='}
  port.emit('notification',packet,8500)
  port.emit('notification',packet,7999)
  port.emit('notification',packet,10000,'previous-epoch')
  assert.deepEqual(stamps,[{epoch:port.epoch,atMs:8500}])
  const failure={type:'rtmpPhase',phase:'failed',code:'RTMP_COMMAND'}
  port.emit('lifecycle',{...failure,code:'arbitrary input'},1)
  port.emit('lifecycle',failure,1,'previous-epoch')
  port.emit('lifecycle',failure,1)
  port.emit('lifecycle',{type:'link',link:'rtmp',connected:false},1)
  assert.deepEqual(events.map(e=>[e.type,e.code??e.connected]),[['rtmpPhase','RTMP_COMMAND'],['link',false]])
  off();await d.close()
})

test('Gate anonymous pipe handshake, FFF5 channel, explicit ARM/write ACK and process loss',async()=>{
  const backend=nativeMemory(),child=new EventEmitter(),commands=[]
  child.stdout=new PassThrough();child.stdin=new PassThrough();child.kill=()=>{}
  const picked={...root,deviceId:'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'}
  const frame=buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},19)
  child.stdin.on('data',bytes=>{
    const cmd=bytes.toString().trim()
    commands.push(cmd)
    const responses={SCAN:'CANDIDATES '+JSON.stringify([{id:picked.deviceId}]),CONNECT:'READY '+picked.deviceId,
      ARM:'ARMED',DISCONNECT:'DISCONNECTED'}
    if(cmd.startsWith('WRITE ')){
      const split='FRAME FFF5 10000 '+Buffer.from(frame).toString('hex')+'\n'
      child.stdout.write(split.slice(0,9));child.stdout.write(split.slice(9)+'WRITTEN\n')
    }else child.stdout.write(responses[cmd]+'\n')
  })
  const s=signal(), port=attachGatePipe(backend,picked,s,()=>child), d=createDesktopBridge(port,picked)
  const b=d.bridge
  assert.equal((await b.ble.scan(s))[0].id,picked.deviceId)
  const link=await b.ble.connect(picked.deviceId,s)
  let seen
  const off=await link.subscribeNotifications((chan,raw)=>{seen=[chan,Buffer.from(raw).toString('hex')]})
  assert.deepEqual(commands,['SCAN','CONNECT'])
  await link.armNotifications(s);await link.writeFFF5(frame,s)
  assert.deepEqual(seen,['FFF5',Buffer.from(frame).toString('hex')])
  await link.disconnect();off()
  assert.deepEqual(commands,['SCAN','CONNECT','ARM','WRITE '+seen[1],'DISCONNECT'])
  child.emit('exit')
  await assert.rejects(port.request('ble.scan',{},s))
})

test('media overload retains newest thumbnail and PCM with a source gap, stale safety revokes immediately',async()=>{
  const port=nativeMemory(),d=createDesktopBridge(port,root),s=signal(),b=d.bridge,frames=[],audio=[],life=[],actions=[]
  b.lifecycle.onEvent(e=>life.push(e));b.display.onAction(a=>actions.push(a))
  const media=await b.rtmp.listen({localAddress:root.localAddress,port:1935,app:'live',streamKey:'pocket'},s)
  media.onFrame(f=>frames.push(f));media.onCameraPcm(c=>audio.push(c.pcm[0]))
  for(let i=0;i<12;i++){
    port.emit('frame',{ptsMs:i,captureEarliestMs:null,jpeg:'/9j/2Q==',lumaGrid:Buffer.alloc(144).toString('base64')})
    port.emit('camera',{sampleRateHz:48000,channels:1,pcm:Buffer.from([i,0]).toString('base64')})
  }
  port.emit('action',{action:'center'},1);port.emit('action',{action:'emergencyStop'},1,'previous-epoch')
  port.emit('action',{action:'emergencyStop'},1)
  port.emit('lifecycle',{type:'link',link:'ble',connected:true},1)
  port.emit('lifecycle',{type:'link',link:'ble',connected:false},1)
  assert.deepEqual(actions,['emergencyStop'])
  assert.deepEqual(life.map(e=>e.connected),[false])
  await new Promise(queueMicrotask)
  assert.deepEqual(frames.map(f=>f.ptsMs),[11]);assert.equal(frames[0].captureEarliestMs,null)
  assert.deepEqual(audio,[4,5,6,7,8,9,10,11])
  assert.deepEqual(life.slice(1).map(e=>[e.stream,e.dropped]),[['camera_mic',4]])
  port.emit('frame',{ptsMs:12,jpeg:'/9j/2Q==',lumaGrid:'AQ=='})
  await new Promise(queueMicrotask)
  assert.equal(frames.length,1)
  await d.close()
})

test('desktop entry rejects missing consent, relative paths, directories and non-executables', async()=>{
  const file=fileURLToPath(new URL('../package.json',import.meta.url))
  await assert.rejects(launchDesktopBridge(file,{...root,enable:false},signal()))
  for(const path of ['relative-helper',file,fileURLToPath(new URL('../src/',import.meta.url))])
    await assert.rejects(launchDesktopBridge(path,root,signal()))
})

import {Duplex} from 'node:stream'
import {desktopReceiver} from '../native/apple-rtmp.mjs'

test('desktop RTMP binds selected address, rejects other publishers and permits STA only after publish',async()=>{
  const backend=nativeMemory(),calls=[],replies=[]
  backend.request=async(op,args)=>{
    calls.push([op,args])
    if(op==='rtmp.pipeFeed') return {bytes:Buffer.from('reply').toString('base64'),published:true,done:false}
    return true
  }
  let accept,bind
  const listener=Object.assign(new EventEmitter(),{close(){},listen(options,cb){bind=options;queueMicrotask(cb)}})
  const selected={...root,publisher:'192.168.20.6'},s=signal()
  const broker=desktopReceiver(backend,selected,fn=>{accept=fn;return listener})
  await broker.request('rtmp.listen',{localAddress:root.localAddress,port:1935,app:'live',streamKey:'pocket'},s)
  assert.equal(bind.host,root.localAddress);assert.equal(bind.port,1935)
  await assert.rejects(broker.request('sta.open',{},s))
  const bad={remoteAddress:'192.168.20.7',localAddress:root.localAddress,destroy(){this.destroyed=true}}
  accept(bad);assert.equal(bad.destroyed,true);assert.deepEqual(calls,[])
  const peer=new Duplex({read(){},write(chunk,enc,cb){replies.push(chunk.toString());cb()}})
  Object.assign(peer,{localAddress:root.localAddress,remoteAddress:selected.publisher,setTimeout(){}})
  accept(peer);peer.push(Buffer.from([3,0,0]))
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(calls.slice(0,2),[['rtmp.pipeStart',{peer:selected.publisher}],['rtmp.pipeFeed',{bytes:'AwAA'}]])
  assert.deepEqual(replies,['reply'])
  await broker.request('sta.open',{},s)
  peer.push(null);await new Promise(r=>setImmediate(r))
  await assert.rejects(broker.request('sta.open',{},s))
  assert.equal(calls.at(-1)[0],'rtmp.stop');broker.close()
})

import {createWindowsHostBridge} from 'dsh-pocket-use'
test('Windows host binds WASAPI and WinRT explicitly and missing adapters report unavailable',async()=>{
  const underlying=nativeMemory(),ops=[]
  const host=createWindowsHostBridge({...underlying,display:async()=>true,wasapi:async op=>{ops.push(op);return true}},root)
  const off=await host.bridge.lifecycle.openUserMic(()=>{},signal());off()
  await assert.rejects(host.bridge.ble.scan(signal()),/unavailable/)
  await assert.rejects(host.bridge.rtmp.listen({localAddress:root.localAddress,port:1935,app:'live',streamKey:'pocket'},signal()),/unavailable/)
  assert.deepEqual(ops,['mic.open','mic.close'])
  await host.close()
})
