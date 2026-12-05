import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {Duplex} from 'node:stream'
import {desktopReceiver} from '../native/desktop-rtmp.mjs'
import {StartupError} from '../lib/startup-diagnostics.js'

const bind={localAddress:'172.20.10.5',port:1935,app:'live',streamKey:'pocket'}
const tick=()=>new Promise(resolve=>setImmediate(resolve))

test('local RTMP bind exposes errno categories without any OS error text',async()=>{
  for(const [errno,code] of [['EADDRINUSE','RTMP_BIND_PORT'],['EADDRNOTAVAIL','RTMP_BIND_ADDRESS'],['EACCES','RTMP_BIND']]) {
    const native={close(){},onClose(){return ()=>{}}}
    const server=Object.assign(new EventEmitter(),{
      close(){},listen(){queueMicrotask(()=>this.emit('error',Object.assign(Error('private-fixture'),{code:errno})))},
    })
    const receiver=desktopReceiver(native,bind,()=>server)
    await assert.rejects(receiver.request('rtmp.listen',bind,AbortSignal.timeout(1000)),error=>
      error.code===code && !error.message.includes('private-fixture'))
    receiver.close()
  }
})

test('TCP, publish and failure report once for the admitted generation and preserve BLE cleanup',async()=>{
  let accept, nativeEvent, more=false, closes=0, feedCount=0
  const calls=[], events=[]
  const native={epoch:'synthetic',now:()=>1,onClose(){return ()=>{}},close(){closes++},
    onEvent(fn){nativeEvent=fn;return ()=>{}},
    async request(op){
      calls.push(op)
      if(op!=='rtmp.pipeFeed')return true
      feedCount++
      if(more)throw new StartupError('RTMP_MEDIA')
      nativeEvent({name:'lifecycle',epoch:this.epoch,atMs:1,
        data:{type:'rtmpPhase',phase:'published',unrelated:'private-fixture'}})
      return {bytes:'',done:false,published:true}
    }}
  const receiver=desktopReceiver(native,bind,fn=>{
    accept=fn
    return Object.assign(new EventEmitter(),{close(){},listen(_opts,cb){cb()}})
  })
  receiver.onEvent(e=>events.push(e))
  const s=AbortSignal.timeout(1000)
  await receiver.request('rtmp.listen',bind,s)
  const peer=new Duplex({read(){},write(_bytes,_enc,cb){cb()}})
  Object.assign(peer,{localAddress:bind.localAddress,remoteAddress:'172.20.10.8',setTimeout(){}})
  accept(peer)
  peer.push(Buffer.of(3));await tick()
  assert.equal(feedCount,1)
  more=true;peer.push(Buffer.of(4));await tick()
  assert.deepEqual(events.map(e=>e.data),[
    {type:'rtmpPhase',phase:'tcp'},{type:'rtmpPhase',phase:'published'},
    {type:'rtmpPhase',phase:'failed',code:'RTMP_MEDIA'}])
  assert.ok(events.every(e=>e.epoch==='synthetic'))
  assert.equal(closes,0)
  assert.equal(calls.at(-1),'rtmp.stop')
  // The host can still stop the camera over its already granted control pipe.
  await receiver.request('ble.disconnect',{},s)
  assert.equal(calls.at(-1),'ble.disconnect')
  receiver.close()
})
