import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {socketWire,mount} from '../native/tls-websocket.mjs'
import {connectBridgeWire,createDesktopBridge} from 'dsh-pocket-use'

class Socket extends EventEmitter {
  writes=[];writableLength=0
  write(data){this.writes.push(data)}
  destroy(){this.emit('close')}
  end(){this.emit('close')}
}
function mask(op,text,fin=true){
  const body=Buffer.from(text),key=[19,27,35,43]
  const frame=Buffer.from([op|(fin?128:0),128|body.length,...key,...body])
  for(let i=0;i<body.length;i++)frame[6+i]^=key[i&3]
  return frame
}
test('TLS adapter reassembles masked fragmented messages and answers ping; clean RFC6455 bytes only',()=>{
  assert.throws(()=>mount(new EventEmitter(),'/bridge',()=>{}))
  const socket=new Socket(),wire=socketWire(socket),received=[]
  let failures=0
  const off=wire.receive(s=>received.push(s),()=>failures++)
  const bytes=Buffer.concat([mask(1,'{"kind"',false),mask(9,'t'),mask(0,':"event"}')])
  for(const byte of bytes)socket.emit('data',Buffer.of(byte))
  assert.deepEqual(received,['{"kind":"event"}']);assert.equal(failures,0)
  assert.deepEqual([...socket.writes[0]],[138,1,116])
  socket.emit('data',Buffer.of(129,2,10,10))
  assert.equal(failures,1);off();wire.close()
})
test('old generation events, unmatched expiry and disconnected callers cannot alter the next client',async()=>{
  let receive,closed=0
  const wire={receive(fn){receive=fn;return ()=>{}},close(){closed++},send(){queueMicrotask(()=>receive(JSON.stringify({
    v:1,kind:'ready',epoch:'native-memory-lease',atMs:15,expires:Date.now()+2000}))) }}
  const p=await connectBridgeWire(wire,'x'.repeat(32),new AbortController().signal)
  let count=0;p.onEvent(()=>count++)
  receive(JSON.stringify({v:1,kind:'event',epoch:'previous',seq:1,atMs:16,expires:Date.now()+1000,name:'action',data:{action:'center'}}))
  assert.equal(count,0);assert.equal(closed,1)
  await assert.rejects(p.request('ble.write',{},new AbortController().signal))
})


import {remoteEnvelopeWire,remoteAddress,serveRemoteBridge,connectRemoteBridge,acceptRemoteBridge} from 'dsh-pocket-use/remote-bridge'

const picked={enable:true,deviceId:'fixture',localAddress:'192.168.8.1'}
const secret='private-fixture-'.repeat(3)

function calibratedWire(clock,mode) {
  let receive,seq=0,closed=false
  const epoch='clock-fixture',sent=[]
  const remoteNow=()=>clock.time+10000
  const emit=p=>receive(JSON.stringify({v:1,epoch,expires:Date.now()+2000,...p}))
  const wire={
    receive(fn){receive=fn;return ()=>{}},close(){closed=true},
    send(text) {
      const p=JSON.parse(text);sent.push(p.kind)
      if(p.kind==='auth'){
        clock.time+=330 // the helper starts before it can read the first message
        emit({kind:'ready',atMs:remoteNow(),...(mode==='legacy'?{}:{clockProbe:true})})
      }else if(p.kind==='ping'){
        clock.time+=mode==='slow probe'?330:3
        const atMs=remoteNow()
        clock.time+=7 // asynchronous delivery of pong
        if(mode!=='silent')emit({kind:'pong',probe:mode==='replay'?'other':p.probe,
          epoch:mode==='old epoch'?'old':epoch,atMs:mode==='stale sample'?atMs-999:atMs})
      }else if(p.kind==='call')emit({kind:'reply',id:p.id,ok:true,value:true})
    }
  }
  return {wire,sent,remoteNow,get closed(){return closed},
    datagram(atMs){emit({kind:'event',name:'datagram',seq:++seq,atMs,data:{bytes:'AA=='}})}}
}

test('post-auth clock probe removes 330 ms process startup while preserving strict motion freshness',async t=>{
  const clock={time:0}
  t.mock.method(performance,'now',()=>clock.time)
  for(const mode of ['warm probe','slow probe','legacy']){
    const f=calibratedWire(clock,mode),s=new AbortController().signal
    const port=await connectBridgeWire(f.wire,secret,s),device=createDesktopBridge(port,picked)
    assert.deepEqual(f.sent,mode==='legacy'?['auth']:['auth','ping'])
    assert.ok(port.now()>=f.remoteNow() && port.controlNow()<=f.remoteNow())
    const media=await device.bridge.rtmp.listen({localAddress:picked.localAddress,port:1935,app:'live',streamKey:'pocket'},s)
    const sta=await media.openStaControl(s),stamps=[]
    sta.onDatagram((_bytes,stamp)=>stamps.push(stamp.atMs))
    const first=port.now();clock.time+=500
    assert.equal(port.now(),first+500)
    const current=f.remoteNow()
    f.datagram(current-251);f.datagram(current);f.datagram(current+5000)
    // Wide uncertainty only suppresses motion. Neither an old nor a future event passes.
    assert.deepEqual(stamps,mode==='warm probe'?[current]:[])
    await device.close()
  }
})

test('an advertised probe must finish within the authenticated lease before any hardware call',async t=>{
  const clock={time:0}
  t.mock.method(performance,'now',()=>clock.time)
  for(const mode of ['replay','old epoch','stale sample','silent']){
    const f=calibratedWire(clock,mode),abort=new AbortController()
    const opened=connectBridgeWire(f.wire,secret,abort.signal)
    if(mode==='silent')abort.abort()
    await assert.rejects(opened,/Bridge session unavailable/)
    assert.equal(f.closed,true)
    assert.deepEqual(f.sent,['auth','ping'])
  }
})

function pair() {
  const slots=[],sent=[[],[]]
  const ends=[false,false]
  return {sent,wires:[0,1].map(i=>({
    receive(fn,onClose){slots[i]={fn,onClose};return ()=>{slots[i]=null}},
    send(txt){if(ends[i])throw Error();sent[i].push(JSON.parse(txt));queueMicrotask(()=>slots[1-i]?.fn(txt))},
    close(){if(!ends[i]){ends[i]=true;queueMicrotask(()=>slots[1-i]?.onClose())}}
  }))}
}

test('remote canonical envelope rejects missing primitive/expiry, payload overflow and prior-lease writes',async()=>{
  for(const variant of ['primitive','expired','oversize','replay','previous lease']){
    const {wires,sent}=pair(),calls=[];let closed=false
    const api=serveRemoteBridge(remoteEnvelopeWire(wires[1]),{now:()=>500,request:async(m)=>{calls.push(m);return true},
      onEvent:()=>()=>{},close(){closed=true}},{...picked,secure:true,token:secret})
    const signal=new AbortController().signal
    const port=await connectBridgeWire(remoteEnvelopeWire(wires[0]),secret,signal)
    await port.request('ble.scan',{},signal)
    const call=sent[0].at(-1)
    assert.equal(call.version,1);assert.equal(call.primitive,'ble');assert.equal(call.requestId,1)
    assert.ok(call.deadline>Date.now());assert.equal(call.method,'ble.scan');assert.equal(call.epoch,port.epoch)
    const next={...call,requestId:2}
    if(variant==='primitive') delete next.primitive
    if(variant==='expired') next.deadline=1
    if(variant==='oversize') next.args={bytes:'x'.repeat(2*1024*1024)}
    if(variant==='replay') next.requestId=1
    if(variant==='previous lease') next.epoch='other'
    wires[0].send(JSON.stringify(next));await new Promise(r=>setImmediate(r))
    assert.equal(closed,true);assert.deepEqual(calls,['ble.scan'])
    await assert.rejects(port.request('ble.arm',{},signal));api.close()
  }
})

test('capture evidence is bounded by the holder calibration and never manufactured by the client clock',async()=>{
  for(const bound of [undefined,100]){
    const {wires}=pair();let emit
    const api=serveRemoteBridge(remoteEnvelopeWire(wires[1]),{now:()=>500,request:async()=>true,
      onEvent(fn){emit=fn;return ()=>{}},close(){}},{...picked,secure:true,token:secret,maximumDelayMs:bound})
    const port=await connectBridgeWire(remoteEnvelopeWire(wires[0]),secret,new AbortController().signal)
    const received=[];port.onEvent(e=>received.push(e.data.captureEarliestMs))
    for (const value of [null,500,510,399]) emit('frame',{captureEarliestMs:value},500)
    await new Promise(r=>setImmediate(r))
    assert.deepEqual(received,bound?[null,400,null,399]:[null,null,null,null])
    api.close();port.close()
  }
})

test('only explicit numeric loopback enables cleartext and credential errors are redacted',async()=>{
  assert.equal(remoteAddress('ws://127.0.0.1/test',true).hostname,'127.0.0.1')
  assert.equal(remoteAddress('ws://[::1]/test',true).hostname,'[::1]')
  for(const addr of ['ws://127.0.0.1/test','ws://example.invalid','wss://u:p@example.invalid','wss://example.invalid/?token=x'])
    assert.throws(()=>remoteAddress(addr))
  assert.throws(()=>remoteAddress('ws://192.168.8.1/test',true))
  const requested=[]
  await assert.rejects(connectRemoteBridge('wss://example.invalid/',{...picked,credentialRef:'vault-entry',
    resolveCredential(ref){requested.push(ref);throw Error(secret)}},new AbortController().signal),
    e=>!e.message.includes(secret) && e.message==='Bridge session unavailable')
  assert.deepEqual(requested,['vault-entry'])
})

test('public WebSocket client resolves the host credential and sends canonical authenticated calls', async t=>{
  const {wires,sent}=pair(),requests=[],refs=[]
  serveRemoteBridge(remoteEnvelopeWire(wires[1]),{now:()=>100,request:async m=>{requests.push(m);return []},
    onEvent:()=>()=>{},close(){}},{...picked,token:secret,secure:true})
  class MemorySocket extends EventTarget {
    readyState=1;bufferedAmount=0
    constructor(address) {
      super()
      assert.equal(address.href,'wss://fixture.invalid/pocket')
      wires[0].receive(data=>this.dispatchEvent(new MessageEvent('message',{data})),()=>this.dispatchEvent(new Event('close')))
      queueMicrotask(()=>this.dispatchEvent(new Event('open')))
    }
    send(text){wires[0].send(text)}
    close(){wires[0].close()}
  }
  const original=globalThis.WebSocket
  t.after(()=>{globalThis.WebSocket=original})
  globalThis.WebSocket=MemorySocket
  const signal=new AbortController().signal
  const d=await connectRemoteBridge('wss://fixture.invalid/pocket',{...picked,credentialRef:'test-ref',
    resolveCredential(ref){refs.push(ref);return {Authorization:'Bearer '+secret}}},signal)
  assert.deepEqual(await d.bridge.ble.scan(signal),[])
  assert.deepEqual(refs,['test-ref']);assert.deepEqual(requests,['ble.scan'])
  assert.equal(sent[0].find(m=>m.kind==='call').primitive,'ble')
  await d.close()
})

test('acceptRemoteBridge accepts outbound remote camera connection over pre-established Wire', async()=>{
  const {wires,sent}=pair(),requests=[]
  serveRemoteBridge(remoteEnvelopeWire(wires[1]),{now:()=>100,request:async m=>{requests.push(m);return []},
    onEvent:()=>()=>{},close(){}},{...picked,token:secret,secure:true})
  const signal=new AbortController().signal
  const d=await acceptRemoteBridge(wires[0],{...picked,credentialRef:'test-ref',
    authenticatePeer:async (wire,id)=>wire===wires[0] && id===picked.deviceId,
    resolveCredential:()=>({Authorization:'Bearer '+secret})},signal)
  assert.deepEqual(await d.bridge.ble.scan(signal),[])
  assert.deepEqual(requests,['ble.scan'])
  assert.equal(sent[0].find(m=>m.kind==='call').primitive,'ble')
  await d.close()
})


test('reverse bridge rejects unauthenticated, rejected, failed or cancelled peers before credential lookup', async()=>{
  for (const authenticatePeer of [undefined, () => false, () => 'true', () => {throw Error(secret)}, () => new Promise(()=>{})]) {
    let closed=0, sent=0, resolved=0
    const client={close(){closed++},send(){sent++},receive(){throw Error('unexpected handshake')}}
    const abort=new AbortController()
    const accepted=acceptRemoteBridge(client,{...picked,credentialRef:'test-ref',authenticatePeer,
      resolveCredential(){resolved++; return {Authorization:'Bearer '+secret}}},abort.signal)
    setImmediate(()=>abort.abort())
    await assert.rejects(accepted,e=>e.message==='Bridge session unavailable')
    assert.deepEqual({closed,sent,resolved},{closed:1,sent:0,resolved:0})
  }
})
