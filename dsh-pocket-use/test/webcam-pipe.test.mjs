import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {isAbsolute,join} from 'node:path'
import {PassThrough, Writable} from 'node:stream'
import test from 'node:test'
import {cropWebcam} from '../native/photo.mjs'
import {openWebcam} from '../native/webcam.mjs'

const helper = process.platform === 'win32' ? 'C:\\fixture\\pocket-use-win.exe' : '/fixture/pocket-use-mac'
const profile = {resolution:'720p',fps:30,audio:true}
const ready = {event:'ready',protocol:1,width:1280,height:720,audio:true,fps:30,controls:['panTilt','roll','zoom']}
const turn = () => new Promise(resolve=>setImmediate(resolve))
const b64 = bytes => Buffer.from(bytes).toString('base64')
// A synthetic one-component SOF/SOS stream for the bounded header parser.
const jpeg = (w=960,h=540) => b64([255,216,255,192,0,11,8,h>>8,h&255,w>>8,w&255,1,1,17,0,
  255,218,0,8,1,1,0,0,63,0,24,255,217])
const frame = {event:'frame',generation:0,ptsMs:1,jpeg:jpeg(),lumaGrid:b64(Buffer.alloc(144,1))}
const audio = {event:'camera',generation:0,sampleRateHz:48000,channels:2,pcm:b64([1,0,2,0])}
const control = {axis:'panTilt',pan:10,tilt:-25}
const wire = msg => JSON.stringify(msg)+'\n'
function begin(t,options=profile) {
  const lifetime = new AbortController()
  t.after(()=>lifetime.abort())
  const child = new EventEmitter(), written=[], killed=[]
  child.stdout = new PassThrough()
  child.stdin = new Writable({write(chunk,_,done){
    written.push(JSON.parse(chunk.toString()))
    done()
  }})
  child.kill = signal=>{ killed.push(signal); return true }
  let launch
  const opening = openWebcam(helper,options,lifetime.signal,(...args)=>{launch=args;return child})
  const send = msg => child.stdout.write(wire(msg))
  const ack = (id,generation,ok=true) => send({id,ok,generation})
  return {lifetime,child,opening,launch,send,ack,written,killed}
}
async function opened(t,options=profile,description=ready) {
  const f = begin(t,options)
  f.send(description)
  const lease = await f.opening
  const frames=[], chunks=[], faults=[]
  lease.onFrame(value=>frames.push(value))
  lease.onCameraPcm(value=>chunks.push(value))
  lease.onClose(err=>faults.push(err.code))
  return {...f,lease,frames,chunks,faults}
}

test('UVC reads are opt-in single-flight receipts and keep the media generation intact',async t=>{
  const inherited=process.env.POCKET_USE_WEBCAM_READBACK
  const old=await opened(t)
  assert.equal(old.launch[2].env.POCKET_USE_WEBCAM_READBACK,'1')
  assert.ok(old.launch[2].env!==process.env && process.env.POCKET_USE_WEBCAM_READBACK===inherited)
  assert.deepEqual(old.lease.info.controls,ready.controls)
  assert.equal(old.lease.info.readback,undefined)
  const signal=new AbortController().signal
  await assert.rejects(old.lease.readControl(signal))
  assert.deepEqual(old.written,[])
  const f=await opened(t,profile,{...ready,readback:true})
  const one=f.lease.readControl(signal)
  assert.deepEqual(f.written,[{id:1,op:'read'}])
  await assert.rejects(f.lease.setControl(control,signal))
  await assert.rejects(f.lease.readControl(signal))
  f.send(frame)
  const sample={panArcsec:-360,tiltArcsec:-31680,roll:-1,zoom:104}
  f.send({id:1,generation:0,ok:true,...sample})
  assert.deepEqual(await one,sample)
  await turn()
  assert.equal(f.frames.length,1)
  const failed=f.lease.readControl(signal)
  f.ack(2,0,false)
  await assert.rejects(failed,{code:'WEBCAM_UNAVAILABLE'})
  const pause=f.lease.setPrivacyPaused(true)
  f.ack(3,1)
  await pause
  await assert.rejects(f.lease.readControl(signal))
  assert.deepEqual(f.faults,[])
})

test('UVC reads reject partial, out-of-range, stale and unsolicited fields',async t=>{
  for (const patch of [{panArcsec:-126001},{tiltArcsec:324001},{roll:31},{zoom:100.3},{generation:1},
    {zoom:undefined},{name:'device'},{ok:false}]) {
    const f=await opened(t,profile,{...ready,readback:true})
    const req=f.lease.readControl(f.lifetime.signal)
    f.send({id:1,generation:0,ok:true,panArcsec:0,tiltArcsec:0,roll:0,zoom:100,...patch})
    await assert.rejects(req,{code:'WEBCAM_PROTOCOL'})
    assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
  }
  const f=await opened(t,profile,{...ready,controls:['zoom'],readback:true})
  const first=f.lease.readControl(f.lifetime.signal)
  f.send({id:1,generation:0,ok:true,zoom:100})
  assert.deepEqual(await first,{zoom:100})
  const second=f.lease.readControl(f.lifetime.signal)
  f.send({id:2,generation:0,ok:true,zoom:100,roll:0})
  await assert.rejects(second,{code:'WEBCAM_PROTOCOL'})
})

test('capture launches only explicit absolute helpers with a strict profile and a live caller',async()=>{
  const s = new AbortController()
  let launches = 0
  const spawn = () => {launches++; throw Error('sensitive path')}
  for (const patch of [{resolution:'480p'},{fps:24},{fps:'30'},{audio:1},{device:'default'},{audio:undefined}])
    await assert.rejects(openWebcam(helper,{...profile,...patch},s.signal,spawn),{code:'WEBCAM_FORMAT'})
  for (const path of ['helper','//remote/share.exe',helper+'\0','https://invalid'])
    await assert.rejects(openWebcam(path,profile,s.signal,spawn),{code:'WEBCAM_UNAVAILABLE'})
  s.abort()
  await assert.rejects(openWebcam(helper,profile,s.signal,spawn),{name:'AbortError'})
  assert.equal(launches,0)
  await assert.rejects(openWebcam(helper,profile,new AbortController().signal,spawn),
    {code:'WEBCAM_UNAVAILABLE',message:'WEBCAM_UNAVAILABLE'})
  const missing=new EventEmitter()
  missing.stdin=new PassThrough()
  await assert.rejects(openWebcam(helper,profile,new AbortController().signal,()=>missing),
    {code:'WEBCAM_UNAVAILABLE'})
  missing.emit('error',Error('private executable path'))
  assert.ok(missing.stdin.destroyed)
})

test('native launch errors are sanitized; wrong wire version or mismatched capture fails closed',async t=>{
  for (const [message,code] of [
    [{event:'error',code:'permission'},'PERMISSION'], [{event:'error',code:'ambiguous'},'AMBIGUOUS'],
    [{event:'error',code:'secret hardware id'},'PROTOCOL'], [frame,'PROTOCOL'], [audio,'PROTOCOL'],
    [{...ready,protocol:2},'PROTOCOL'], [{...ready,width:640},'PROTOCOL'], [{...ready,deviceID:'private'},'PROTOCOL'],
    [{...ready,controls:['exposure']},'PROTOCOL'], [{...ready,controls:['zoom','zoom']},'PROTOCOL'],
    [{...ready,readback:false},'PROTOCOL'], [{...ready,readback:1},'PROTOCOL'],
    [{...ready,controls:[],readback:true},'PROTOCOL'],
    [{...ready,fps:25},'FORMAT'], [{...ready,audio:false},'AUDIO'], [{...ready,width:1920,height:1080},'FORMAT'],
  ]) {
    const f=begin(t)
    f.send(message)
    await assert.rejects(f.opening,{code:'WEBCAM_'+code,message:'WEBCAM_'+code})
    assert.deepEqual(f.killed,['SIGKILL'])
  }
  const f=begin(t)
  f.child.emit('error',Error('secret helper path'))
  await assert.rejects(f.opening,{message:'WEBCAM_UNAVAILABLE'})
  const duplicate=begin(t)
  duplicate.child.stdout.write(wire(ready).replace('"protocol":1','"protocol":2,"protocol":1'))
  await assert.rejects(duplicate.opening,{code:'WEBCAM_PROTOCOL'})
})

test('capture accepts 4K@30 and 1080p@24 profiles with matching ready dimensions',async t=>{
  const f4k=begin(t,{resolution:'4k',fps:30,audio:false})
  f4k.send({...ready,width:3840,height:2160,fps:30,audio:false})
  const lease4k=await f4k.opening
  assert.equal(lease4k.info.width,3840)
  assert.equal(lease4k.info.height,2160)
  assert.equal(lease4k.info.fps,30)
  await lease4k.stop()

  const f24=begin(t,{resolution:'1080p',fps:24,audio:false})
  f24.send({...ready,width:1920,height:1080,fps:24,audio:false})
  const lease24=await f24.opening
  assert.equal(lease24.info.width,1920)
  assert.equal(lease24.info.fps,24)
  await lease24.stop()
})

test('an early exit drains only a bounded startup error, never a late ready lease',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  for (const packet of [{event:'error',code:'permission'},ready,undefined]) {
    const f=begin(t)
    f.child.emit('exit',1)
    if (packet) f.send(packet)
    t.mock.timers.tick(251)
    await assert.rejects(f.opening,{code:packet?.event==='error'?'WEBCAM_PERMISSION':'WEBCAM_UNAVAILABLE'})
    assert.deepEqual(f.killed,[])
  }
})

test('fragmented and batched pipe messages deliver bounded JPEG and PCM, with one latest video per turn',async t=>{
  const f=begin(t)
  const [path,args,{env,...options}]=f.launch
  assert.equal(env.POCKET_USE_WEBCAM_READBACK,'1')
  assert.deepEqual([path,args,options],[helper,['--pocket-use-webcam-v1','720p','30','audio'],
    {stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true}])
  const batch=wire(ready)+wire(frame)+wire(audio)+wire({...frame,ptsMs:34})+wire({...audio,channels:1})
  for (let i=0;i<batch.length;i+=7) f.child.stdout.write(batch.slice(i,i+7))
  const lease=await f.opening
  assert.ok(Object.isFrozen(lease.info) && Object.isFrozen(lease.info.controls))
  assert.equal(lease.info.width,1280)
  const frames=[], chunks=[]
  const off=lease.onFrame(value=>frames.push(value))
  lease.onCameraPcm(value=>chunks.push(value))
  await turn()
  assert.equal(frames.length,1)
  assert.equal(frames[0].ptsMs,34)
  assert.equal(b64(frames[0].jpeg),frame.jpeg)
  assert.equal(frames[0].lumaGrid.length,144)
  assert.deepEqual(chunks.map(c=>[c.channels,c.sampleRateHz,b64(c.pcm)]),[[2,48000,audio.pcm],[1,48000,audio.pcm]])
  for (const field of [frames[0].jpeg,frames[0].lumaGrid,chunks[0].pcm])
    assert.equal(field.byteLength,field.buffer.byteLength)
  off()
  f.send({...frame,ptsMs:67})
  await turn()
  assert.equal(frames.length,1)
  assert.deepEqual(f.written,[])
})

test('portrait and silent mode accept matching video, never unsolicited capture from another audio source',async t=>{
  const f=await opened(t,{resolution:'1080p',fps:25,audio:false},{...ready,width:1080,height:1920,fps:25,audio:false,controls:[]})
  assert.deepEqual(f.launch[1],['--pocket-use-webcam-v1','1080p','25','silent'])
  await assert.rejects(f.lease.setControl(control,f.lifetime.signal))
  f.send({...frame,jpeg:jpeg(540,960)})
  await turn()
  assert.equal(f.frames.length,1)
  f.send(audio)
  assert.deepEqual(f.chunks,[])
  assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
})

test('malformed, oversized and stale media or ACKs close the lease and invalidate already queued frames',async t=>{
  for (const packet of [null,ready,{ok:true,id:1,generation:0},{event:'unknown'},frame,
    {...frame,ptsMs:-1},{...frame,ptsMs:2,jpeg:'//8='},{...frame,ptsMs:2,jpeg:jpeg(1280,1280)},
    {...frame,ptsMs:2,jpeg:jpeg(1920,1080)},{...frame,ptsMs:2,jpeg:jpeg(720,1280)},
    {...frame,ptsMs:2,jpeg:jpeg()+'\n'},{...frame,ptsMs:2,jpeg:b64(Buffer.alloc(1048577))},
    {...frame,ptsMs:2,lumaGrid:b64(Buffer.alloc(143))},{...frame,ptsMs:2,extra:'secret'},
    {...audio,channels:3},{...audio,generation:1},{...audio,pcm:'=='},{...audio,pcm:b64([1,2])},
    {...audio,pcm:b64(Buffer.alloc(192004))},{...audio,sampleRateHz:44100}]) {
    const f=await opened(t)
    f.send(frame)
    f.send(packet)
    await turn()
    assert.deepEqual(f.frames,[])
    assert.deepEqual(f.chunks,[])
    assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
    assert.deepEqual(f.killed,['SIGKILL'])
  }
  const f=await opened(t)
  for (let i=0;i<33;i++) f.child.stdout.write(Buffer.alloc(65536,65))
  assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
})

test('camera PCM backlog is bounded by both packet count and absolute bytes',async t=>{
  const f=await opened(t)
  for (let i=0;i<40;i++) f.send({...audio,pcm:b64([i,0,0,0])})
  await turn()
  assert.equal(f.chunks.length,32)
  assert.equal(f.chunks[0].pcm[0],8)
  f.chunks.length=0
  f.send({...audio,pcm:b64(Buffer.alloc(192000,1))})
  f.send({...audio,pcm:b64(Buffer.alloc(192000,2))})
  await turn()
  assert.equal(f.chunks.length,1)
  assert.equal(f.chunks[0].pcm[0],2)
})

test('absolute UVC writes require advertised controls, legal integer values and an unambiguous receipt',async t=>{
  const f=await opened(t), s=f.lifetime.signal
  for (const command of [
    {...control,pan:216},{...control,tilt:-91},{...control,pan:-36},{...control,tilt:91},{...control,pan:10.5},
    {...control,op:'stop'},{...control,id:3},{axis:'panTilt',pan:0},{axis:'roll',value:31},{axis:'zoom',value:99},
    {axis:'zoom',value:401},{axis:'roll',value:'30'},{axis:'device',value:1},
  ]) await assert.rejects(f.lease.setControl(command,s))
  const cancelled=new AbortController()
  cancelled.abort()
  await assert.rejects(f.lease.setControl(control,cancelled.signal),{name:'AbortError'})
  assert.equal(f.written.length,0)
  for (const command of [control,{axis:'roll',value:-30},{axis:'zoom',value:400}]) {
    const id=f.written.length+1
    const task=f.lease.setControl(command,s)
    await assert.rejects(f.lease.setControl(command,s))
    assert.deepEqual(f.written.at(-1),{id,op:'set',...command})
    f.ack(id,0)
    await task
  }
  const rejected=f.lease.setControl(control,s)
  f.ack(4,0,false)
  await assert.rejects(rejected)
  assert.equal(f.written.length,4)
  assert.deepEqual(f.faults,[])
  f.lifetime.abort()
  assert.deepEqual(f.faults,['WEBCAM_DISCONNECTED'])
  assert.equal(f.written.length,4)
})

test('privacy revokes in-flight and queued samples before pause ACK and gates resume on generation',async t=>{
  const f=await opened(t)
  f.send(frame)
  f.send(audio)
  const pausing=f.lease.setPrivacyPaused(true)
  const second=f.lease.setPrivacyPaused(true)
  f.send({...frame,ptsMs:2})
  f.send(audio)
  assert.deepEqual(f.written,[{id:1,op:'pause'}])
  f.ack(1,1)
  await Promise.all([pausing,second])
  await turn()
  await assert.rejects(f.lease.setControl(control,f.lifetime.signal))
  const resuming=f.lease.setPrivacyPaused(false)
  await assert.rejects(f.lease.setControl(control,f.lifetime.signal))
  f.send({...audio,generation:1})
  assert.deepEqual(f.written.at(-1),{id:2,op:'resume'})
  f.ack(2,2)
  await resuming
  assert.deepEqual(f.frames,[])
  assert.deepEqual(f.chunks,[])
  f.send({...frame,generation:2,ptsMs:3})
  f.send({...audio,generation:2})
  await turn()
  assert.equal(f.frames.length,1)
  assert.equal(f.chunks.length,1)
  f.send(audio)
  assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
  assert.equal(f.chunks.length,1)
})

test('rapid pause/resume/pause has no open gap, and failed privacy ACK tears down capture',async t=>{
  const f=await opened(t)
  const all=Promise.all([true,false,true].map(value=>f.lease.setPrivacyPaused(value)))
  f.ack(1,1)
  f.ack(2,2)
  f.send({...audio,generation:2})
  f.ack(3,3)
  await all
  await turn()
  assert.deepEqual(f.chunks,[])
  const resumed=f.lease.setPrivacyPaused(false)
  f.ack(4,3,false)
  await assert.rejects(resumed)
  assert.deepEqual(f.faults,['WEBCAM_PROTOCOL'])
  assert.deepEqual(f.killed,['SIGKILL'])
})

test('wrong control receipt and caller cancellation close the lease without replaying the write',async t=>{
  for (const reason of ['unknown','stale','extra','abort','stop']) {
    const f=await opened(t), caller=new AbortController()
    const action=f.lease.setControl(control,caller.signal)
    if (reason==='unknown') f.ack(2,0)
    if (reason==='stale') f.ack(1,1)
    if (reason==='extra') f.send({id:1,ok:true,generation:0,value:'private'})
    if (reason==='abort') caller.abort()
    if (reason==='stop') await f.lease.stop()
    await assert.rejects(action)
    await assert.rejects(f.lease.setControl(control,f.lifetime.signal))
    assert.equal(f.written.length,1)
    assert.deepEqual(f.killed,['SIGKILL'])
    let delivered=0
    f.lease.onClose(()=>delivered++)
    assert.equal(delivered,reason==='stop'?0:1)
  }
})

test('startup, control, video and requested audio have independent deadlines; privacy suspends media deadlines',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const tick=ms=>t.mock.timers.tick(ms)
  const stalled=begin(t)
  tick(30001)
  await assert.rejects(stalled.opening,{code:'WEBCAM_UNAVAILABLE'})
  assert.deepEqual(stalled.killed,['SIGKILL'])
  const f=await opened(t)
  const paused=f.lease.setPrivacyPaused(true)
  f.ack(1,1)
  await paused
  tick(60000)
  assert.deepEqual(f.faults,[])
  const resuming=f.lease.setPrivacyPaused(false)
  tick(4000)
  f.ack(2,2)
  await resuming
  tick(5999)
  f.send({...frame,generation:2})
  tick(2)
  assert.deepEqual(f.faults,['WEBCAM_AUDIO'])
  const g=await opened(t)
  tick(5999)
  g.send(audio)
  tick(2)
  assert.deepEqual(g.faults,['WEBCAM_DISCONNECTED'])
  const h=await opened(t)
  const action=h.lease.setControl(control,h.lifetime.signal)
  tick(2001)
  await assert.rejects(action)
  assert.equal(h.written.length,1)
  assert.deepEqual(h.killed,['SIGKILL'])
})

test('stop revokes media synchronously, waits for exit, and forcibly reaps a silent child once',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  for (const graceful of [true,false]) {
    const f=await opened(t)
    f.send(frame)
    const stop=f.lease.stop()
    assert.equal(stop,f.lease.stop())
    assert.deepEqual(f.written,[{id:1,op:'stop'}])
    if (graceful) f.child.emit('exit',0)
    t.mock.timers.tick(1501)
    await stop
    await turn()
    assert.deepEqual(f.frames,[])
    assert.deepEqual(f.faults,[])
    assert.deepEqual(f.killed,graceful?[]:['SIGKILL'])
  }
})

test('cancellation during startup and spontaneous helper disconnect leave no pending child or media',async t=>{
  const cancelled=begin(t)
  cancelled.lifetime.abort()
  await assert.rejects(cancelled.opening,{code:'WEBCAM_DISCONNECTED'})
  assert.deepEqual(cancelled.killed,['SIGKILL'])
  const f=await opened(t)
  f.send(frame)
  f.child.stdout.end()
  await turn()
  f.child.emit('exit',1)
  f.child.emit('error',Error('sensitive hardware details'))
  assert.deepEqual(f.frames,[])
  assert.deepEqual(f.faults,['WEBCAM_DISCONNECTED'])
  assert.deepEqual(f.killed,['SIGKILL'])
})

test('webcam crop rejects invalid regions, excessive input and cancellation before launching a decoder',()=>{
  const bytes=Buffer.from(frame.jpeg,'base64'), lifetime=new AbortController()
  const region={x:0.1,y:0.2,width:0.5,height:0.5}
  const crop=(patch,input=bytes)=>cropWebcam(helper,input,{...region,...patch},lifetime.signal,
    ()=>assert.fail('invalid crop launched a decoder'))
  for (const patch of [
    {x:-0.1},{y:-0.1},{x:0.6},{y:0.6},{width:0},{height:0},{width:-0.1},{height:-1},
    {x:NaN},{y:Infinity},{width:'0.3'},{height:undefined},{width:0.049},{height:0.049},
  ]) assert.throws(()=>crop(patch),/Invalid webcam region/)
  assert.throws(()=>crop({},Buffer.alloc(1048577)),/Invalid webcam region/)
  assert.throws(()=>crop({},Buffer.alloc(3)),/Invalid camera photo size/)
  lifetime.abort()
  assert.throws(()=>crop({}),{name:'AbortError'})
})

test('webcam crop sends bytes through a bounded private decoder pipe and rejects a late or malformed result',async()=>{
  const bytes=Buffer.from(frame.jpeg,'base64'), part=Buffer.from(jpeg(480,270),'base64')
  const region={x:0.1,y:0.2,width:0.5,height:0.5}
  for (const mode of ['success','late','malformed','oversized','error']) {
    const lifetime=new AbortController()
    const action=cropWebcam(helper,bytes,region,lifetime.signal,(path,args,options,done)=>{
      assert.equal(path,helper)
      assert.deepEqual(args,['--crop','0.1','0.2','0.5','0.5'])
      assert.deepEqual(options,{signal:lifetime.signal,shell:false,windowsHide:true,encoding:'buffer',
        timeout:12000,maxBuffer:1048576})
      const stdin=new PassThrough()
      stdin.once('data',chunk=>{
        assert.deepEqual(chunk,bytes)
        if (mode==='late') lifetime.abort()
        if (mode==='error') return done(Error('private decoder details'))
        const result=mode==='malformed'?part.subarray(0,-1):
          mode==='oversized'?Buffer.concat([part,Buffer.alloc(1048576),part]):part
        done(null,result)
      })
      return {stdin}
    })
    if (mode==='success') assert.deepEqual(await action,new Uint8Array(part))
    else await assert.rejects(action,{message:'Camera image decoder unavailable'})
  }
})

// Opt in with POCKET_USE_TEST_APPLE_DIR=/absolute/path/to/offline/build.
// Only the self-test emits synthetic media. The production binary runs --crop
// exclusively. The fake stream stays open while the one-shot fixture is read.
const appleDir=process.env.POCKET_USE_TEST_APPLE_DIR
function appleFixture(env) {
  assert.equal(process.platform,'darwin')
  assert.ok(isAbsolute(appleDir))
  return execFileSync(join(appleDir,'selftest'),['--webcam-fixture'],{
    env,stdio:['ignore','pipe','pipe'],timeout:12000,maxBuffer:2097152,
  })
}
if (appleDir) test('Apple v1 helpers retain the seven-field handshake for legacy readers',()=>{
  const env={...process.env}
  delete env.POCKET_USE_WEBCAM_READBACK
  const fixture=appleFixture(env)
  assert.deepEqual(JSON.parse(fixture.subarray(0,fixture.indexOf(10)).toString()),ready)
})
if (appleDir) test('Apple synthetic JPEG and camera PCM pass through the JS pipe and native crop',async t=>{
  const f=begin(t)
  const fixture=appleFixture(f.launch[2].env)
  for (let i=0;i<fixture.length;i+=1024) f.child.stdout.write(fixture.subarray(i,i+1024))
  const lease=await f.opening
  assert.equal(lease.info.readback,true)
  assert.deepEqual(lease.info.controls,ready.controls)
  const frames=[], chunks=[], faults=[]
  lease.onFrame(value=>frames.push(value))
  lease.onCameraPcm(value=>chunks.push(value))
  lease.onClose(error=>faults.push(error.code))
  await turn()
  assert.deepEqual(faults,[])
  assert.equal(frames.length,1)
  assert.ok(Math.abs(frames[0].ptsMs-1001)<0.01)
  assert.deepEqual(frames[0].lumaGrid,new Uint8Array(144).fill(255))
  assert.equal(chunks.length,1)
  assert.equal(chunks[0].sampleRateHz,48000)
  assert.equal(chunks[0].channels,1)
  assert.deepEqual(chunks[0].pcm,new Uint8Array(1920))
  const {jpeg}=frames[0]
  const crop=await cropWebcam(join(appleDir,'pocket-use-mac'),jpeg,
    {x:0.25,y:0.25,width:0.5,height:0.5},f.lifetime.signal)
  const dimensions=data=>{
    const bytes=Buffer.from(data)
    const sof=bytes.indexOf(Buffer.from([255,192,0,17,8]))
    assert.ok(sof>=0)
    return [bytes.readUInt16BE(sof+7),bytes.readUInt16BE(sof+5)]
  }
  assert.deepEqual(dimensions(jpeg),[960,540])
  assert.deepEqual(dimensions(crop),[480,270])
  assert.deepEqual(f.written,[])
})
