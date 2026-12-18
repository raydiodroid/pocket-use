// Synthetic RTMP client, in-memory Duplex, real private Apple pipe. No socket listens or device opens.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Duplex} from 'node:stream'
import {EventEmitter} from 'node:events'
import {randomUUID} from 'node:crypto'
import {desktop} from '../../dsh-openpocket/native/apple-bridge.mjs'
import {desktopReceiver} from '../../dsh-openpocket/native/apple-rtmp.mjs'
import {createDesktopBridge} from '../../dsh-openpocket/lib/index.js'
import {connectAppleBridgeWire} from '../../dsh-openpocket/lib/remote-bridge.js'

const source=readFileSync(0)
assert.ok(source.length>0 && source.length<8192)
const selected={enable:true,deviceId:randomUUID(),localAddress:'192.168.9.1',publisher:'192.168.9.2'}
const signal=AbortSignal.timeout(5000)
const {wire,token}=await desktop(process.argv[2],selected)
const native=await connectAppleBridgeWire(wire,token,signal)
let accept
const server=Object.assign(new EventEmitter(),{listen(opts,ready){queueMicrotask(ready)},close(){}})
const d=createDesktopBridge(desktopReceiver(native,selected,fn=>{accept=fn;return server}),selected)
try {
  const media=await d.bridge.rtmp.listen({localAddress:selected.localAddress,app:'live',streamKey:'pocket',port:1935},signal)
  const frames=[],audio=[]
  const observed=new Promise((ok,no)=>{
    signal.addEventListener('abort',()=>no(Error('Missing decoded dual tracks')),{once:true})
    const check=()=>{if(frames.length && audio.length)ok()}
    media.onFrame(f=>{frames.push(f);check()});media.onCameraPcm(a=>{audio.push(a);check()})
  })
  let handshake=false
  const camera=new Duplex({read(){},write(block,_enc,done){
    if(!handshake) {
      handshake=true;assert.equal(block.length,3073)
      this.push(block.subarray(1,1537));this.push(source)
    }
    done()
  }})
  Object.assign(camera,{remoteAddress:selected.publisher,localAddress:selected.localAddress,setTimeout(){}})
  accept(camera)
  camera.push(Buffer.concat([Buffer.of(3),Buffer.alloc(1536)]))
  await observed
  assert.equal(frames[0].received.epoch,native.epoch)
  assert.equal(frames[0].captureEarliestMs,null)
  assert.equal(frames[0].lumaGrid.length,144);assert.equal(frames[0].jpeg[0],255)
  assert.equal(audio[0].sampleRateHz,48000);assert.equal(audio[0].source,'camera_mic')
  console.log('Synthetic Node RTMP receiver -> private Apple AVC/AAC -> plugin JPEG, 16x9 luma and 48 kHz PCM passed')
} finally { await d.close() }
