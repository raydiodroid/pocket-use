import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {Duplex} from 'node:stream'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {discoverDesktop} from '../native/apple-bridge.mjs'
import {desktopReceiver} from '../native/apple-rtmp.mjs'

test('discovery authenticates a scan-only private helper and returns bounded picker fields',
  {skip:process.platform!=='darwin'},async t=>{
    const dir=await mkdtemp(join(tmpdir(),'pocket-use-picker-test-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const fake=join(dir,'picker.mjs')
    await writeFile(fake,`#!${process.execPath}
import {readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import assert from 'node:assert/strict'
assert.deepEqual(process.argv.slice(2),['--pocket-use-discover'])
const token=readFileSync(3,'utf8').trim()
const epoch='scan-only-fixture'
let authenticated=false
const send=p=>console.log(JSON.stringify({v:1,epoch,expires:Date.now()+5000,...p}))
for await (const line of createInterface({input:process.stdin})){
  const p=JSON.parse(line)
  if(!authenticated){
    assert.equal(p.kind,'auth');assert.equal(p.token,token);authenticated=true
    send({kind:'ready',atMs:performance.now()})
  }else{
    assert.equal(p.kind,'call');assert.equal(p.epoch,epoch);assert.equal(p.method,'ble.scan');assert.deepEqual(p.args,{})
    send({kind:'reply',id:p.id,ok:true,value:[{id:'12345678-0000-0000-0000-000000000000',
      name:'Pocket 3 test',rssi:-52,extra:'omit'}]})
  }
}`,{mode:0o700})
    const rows=await discoverDesktop(fake,AbortSignal.timeout(3000))
    assert.deepEqual(rows,[{id:'12345678-0000-0000-0000-000000000000',name:'Pocket 3 test',rssi:-52}])
  })

test('cancel before discovery skips helper lookup and launch',async()=>{
  const reason=new Error('user cancelled')
  await assert.rejects(discoverDesktop('missing',AbortSignal.abort(reason)),error=>error===reason)
})

test('missing and unauthenticated discovery helpers return a safe helper diagnostic', {skip:process.platform!=='darwin'},async()=>{
  const missing=join(tmpdir(),randomUUID(),'missing-private-fixture')
  // Node rejects the helper argument; no radio can open during the failed handshake.
  for(const executable of [missing,process.execPath]){
    await assert.rejects(discoverDesktop(executable,AbortSignal.timeout(4000)),
      error=>error.code==='HELPER_START' && !error.message.includes(executable))
  }
})

test('unspecified camera IP binds one private RTMP peer but cannot authorize BLE media or STA alone',async()=>{
  const local='192.168.20.8', signal=AbortSignal.timeout(2000), calls=[]
  let accept
  const server=Object.assign(new EventEmitter(),{listen(_opts,ready){queueMicrotask(ready)},close(){}})
  const receiver=desktopReceiver({onClose:()=>()=>{},close(){},
    async request(op,args){calls.push([op,args])
      if(op==='rtmp.pipeFeed')return {bytes:'',published:true,done:false}
      return true
    }},{localAddress:local},fn=>{accept=fn;return server})
  await receiver.request('rtmp.listen',{localAddress:local,port:1935,app:'live',streamKey:'pocket'},signal)
  const wrong={localAddress:local,remoteAddress:'198.51.100.2',destroy(){this.discarded=true}}
  accept(wrong);assert.equal(wrong.discarded,true);assert.deepEqual(calls,[])
  const peer=new Duplex({read(){},write(_chunk,_encoding,cb){cb()}})
  Object.assign(peer,{localAddress:local,remoteAddress:'192.168.20.32',setTimeout(){}})
  accept(peer);peer.push(Buffer.of(3));await new Promise(r=>setImmediate(r))
  assert.deepEqual(calls.map(([op])=>op),['rtmp.pipeStart','rtmp.pipeFeed'])
  assert.equal(calls[0][1].peer,peer.remoteAddress)
  await assert.rejects(receiver.verifyPublisher(signal))
  await assert.rejects(receiver.request('sta.open',{},signal))
  const second={...wrong,discarded:false,remoteAddress:'192.168.20.33'}
  accept(second);assert.equal(second.discarded,true)
  await receiver.request('rtmp.stop',{},signal);receiver.close()
})

for (const route of ['sta','ble']) test(route+' verifies the one live publisher and revokes stale, declined and cancelled decisions',async()=>{
  for(const decision of ['confirm','decline','end','cancel','stop','sta.close']){
    const ip='192.168.25.8', local='192.168.25.1', calls=[], abort=new AbortController()
    let accept, prompted, answer, promptSignal
    const asked=new Promise(resolve=>{prompted=resolve})
    const receiver=desktopReceiver({onClose:()=>()=>{},close(){},async request(method,args){
      calls.push([method,args])
      if(method==='rtmp.pipeFeed')return {published:true,bytes:'',done:false}
      return true
    }},{localAddress:local,confirmPublisher(peerIP,signal){
      assert.equal(peerIP,ip);promptSignal=signal;prompted()
      return new Promise(resolve=>{answer=resolve})
    }},fn=>{accept=fn;return Object.assign(new EventEmitter(),{listen(_o,cb){cb()},close(){}})})
    const s=AbortSignal.timeout(2000)
    await receiver.request('rtmp.listen',{localAddress:local,port:1935,app:'live',streamKey:'pocket'},s)
    await assert.rejects(receiver.request('sta.open',{},s))
    const peer=new Duplex({read(){},write(_chunk,_enc,cb){cb()}})
    Object.assign(peer,{localAddress:local,remoteAddress:ip,setTimeout(){}})
    accept(peer);peer.push(Buffer.of(3));await new Promise(r=>setImmediate(r))
    await assert.rejects(receiver.request('rtmp.pipeOpenSta',{peer:ip},s))
    const op=route==='sta'?receiver.request('sta.open',{},abort.signal):receiver.verifyPublisher(abort.signal)
    const denied=decision==='confirm'?undefined:assert.rejects(op)
    await asked
    await assert.rejects(receiver.request('sta.open',{},s))
    switch(decision){
    case 'confirm': answer(true); assert.equal(await op,route==='sta'?true:undefined);break
    case 'decline': answer(false);break
    case 'end': peer.push(null);break
    case 'cancel': abort.abort();break
    case 'stop': await receiver.request('rtmp.stop',{},s);break
    case 'sta.close': await receiver.request('sta.close',{},s);break
    }
    if(denied){
      await denied
      if(decision!=='decline')assert.ok(promptSignal.aborted)
      answer(true)
      await new Promise(r=>setImmediate(r))
    }
    assert.deepEqual(calls.filter(([method])=>method==='rtmp.pipeOpenSta'),
      decision==='confirm' && route==='sta'?[['rtmp.pipeOpenSta',{peer:ip}]]:[])
    receiver.close()
  }
})
