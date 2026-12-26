import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {EventEmitter,once} from 'node:events'
import {syncBuiltinESMExports} from 'node:module'
import {isAbsolute,join} from 'node:path'
import {createInterface} from 'node:readline'
import {PassThrough,Writable} from 'node:stream'
import test from 'node:test'
import {discoverDesktop} from '../native/apple-bridge.mjs'
import {openWebcamBle,supportsWebcamBle} from '../lib/desktop-bridge.js'

const helper=process.execPath, mode='--pocket-use-webcam-ble-v1'
const id='01234567-89AB-CDEF-0123-456789ABCDEF', other='00000000-0000-0000-0000-000000000001'
const candidate={id,name:'Pocket 3',rssi:-62}
const signal=()=>new AbortController().signal
const apple={skip:process.platform!=='darwin'}

// Keep the actual line codec, token handshake, epoch checks and deadlines.
// No native helper, system radio or camera is invoked.
function fixture(t) {
  const launches=[],calls=[],probes=[]
  const f={launches,calls,probes,rows:[candidate],probe:'pocket-use-webcam-ble-v1\n',accepted:true}
  t.mock.method(childProcess,'execFile',(path,args,options,done)=>{
    probes.push({path,args,shell:options.shell})
    done(null,f.probe)
  })
  t.mock.method(childProcess,'spawn',(path,args,options)=>{
    const child=new EventEmitter(),stdout=new PassThrough(),secret=new PassThrough()
    const record={path,args,shell:options.shell,kills:0}
    launches.push(record)
    let token,seq=0
    secret.on('data',data=>{token=data.toString().trim()})
    const send=msg=>stdout.write(JSON.stringify({v:1,epoch:'test',expires:Date.now()+5000,...msg})+'\n')
    const event=(name,data,patch={})=>send({kind:'event',name,data,atMs:performance.now(),seq:++seq,...patch})
    f.event=event
    f.drop=()=>stdout.end()
    f.notify=(channel,bytes='AQID')=>event('notification',{channel,bytes})
    const stdin=new Writable({write(raw,_,done){
      const msg=JSON.parse(raw.toString())
      if (msg.kind==='auth') {
        if (token && token===msg.token) send({kind:'ready',motionPolicy:2,atMs:performance.now(),clockProbe:true})
        else stdout.end()
      } else if (msg.kind==='ping') send({kind:'pong',probe:msg.probe,atMs:performance.now()})
      else if (msg.kind==='call') {
        calls.push([msg.method,msg.args])
        const reply=value=>send({kind:'reply',ok:true,id:msg.id,value})
        if (msg.method==='ble.scan') {
          if (f.early) event('scanCandidate',candidate)
          else reply(f.rows)
        } else if (msg.method==='ble.connect') {
          if (f.cancel) f.cancel()
          else reply(f.accepted)
        } else if (msg.method==='ble.disconnect') reply(true)
        else stdout.end()
      }
      done()
    }})
    return Object.assign(child,{stdout,stdin,stdio:[stdin,stdout,null,secret],kill(){record.kills++;return true}})
  })
  syncBuiltinESMExports()
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports()})
  return f
}

test('Webcam telemetry rejects invalid paths, missing scans and cancelled calls',async()=>{
  for (const path of ['relative','//server/helper','/tmp/\0helper']) assert.equal(await supportsWebcamBle(path),false)
  if (process.platform!=='darwin') assert.equal(await supportsWebcamBle(helper),false)
  await assert.rejects(openWebcamBle(helper,id,signal()),{code:'BLE_CONNECT_FAILED'})
  await assert.rejects(openWebcamBle(helper,id,AbortSignal.abort()),{code:'START_CANCELLED'})
})

test('capability probing checks the exact reply and never passes a UUID',apple,async t=>{
  const f=fixture(t)
  assert.equal(await supportsWebcamBle(helper),true)
  f.probe='Offline. Use the DSH panel to scan and select a Pocket 3.\n'
  assert.equal(await supportsWebcamBle(helper),false)
  f.probe='pocket-use-webcam-ble-v1\nextra'
  assert.equal(await supportsWebcamBle(helper),false)
  assert.equal(f.probes.length,3)
  for (const probe of f.probes) assert.deepEqual(probe,{path:helper,args:[mode],shell:false})
  assert.deepEqual(f.launches,[])
})

test('only the last scan for the selected helper can authorize a passive subscription',apple,async t=>{
  const f=fixture(t)
  await discoverDesktop(helper,signal())
  for (const bad of [other,'','--pocket-use-private-ipc','usb_webcam',id+'\n'])
    await assert.rejects(openWebcamBle(helper,bad,signal()),{code:'BLE_CONNECT_FAILED'})
  await assert.rejects(openWebcamBle(helper+'-other',id,signal()),{code:'BLE_CONNECT_FAILED'})
  f.rows=[]
  await discoverDesktop(helper,signal())
  await assert.rejects(openWebcamBle(helper,id,signal()),{code:'BLE_CONNECT_FAILED'})
  assert.deepEqual(f.calls,[['ble.scan',{}],['ble.scan',{}]])
  assert.equal(f.launches.length,2)
})

test('a selected early scan candidate can connect without an IP, arm or command channel',apple,async t=>{
  const f=fixture(t), scan=new AbortController()
  f.early=true
  await assert.rejects(discoverDesktop(helper,scan.signal,()=>scan.abort()),{code:'START_CANCELLED'})
  const source=await openWebcamBle(helper,id,signal())
  t.after(()=>source.close())
  assert.deepEqual(Object.keys(source).sort(),['close','onClose','onNotification'])
  assert.ok(Object.isFrozen(source))
  assert.deepEqual(f.launches[1],{path:helper,args:[mode,id],shell:false,kills:0})
  const got=[]
  source.onNotification((_,bytes)=>{bytes[0]=255;throw Error('bad listener')})
  const off=source.onNotification((ch,bytes)=>got.push([ch,...bytes]))
  f.event('notification',{channel:'FFF4',bytes:'AQID'},{atMs:performance.now()+1000})
  f.notify('FFF4')
  f.notify('FFF5','BAU=')
  off()
  f.notify('FFF4')
  assert.deepEqual(got,[['FFF4',1,2,3],['FFF5',4,5]])
  let faults=0
  source.onClose(()=>faults++)
  const first=source.close()
  assert.equal(first,source.close())
  await first
  assert.deepEqual(f.calls,[['ble.scan',{}],['ble.connect',{id}],['ble.disconnect',{}]])
  assert.deepEqual(f.launches.map(v=>v.kills),[1,1])
  assert.equal(faults,0)
})

test('loss, cancellation and invalid notifications revoke only the BLE lease once',apple,async t=>{
  const f=fixture(t)
  await discoverDesktop(helper,signal())
  for (const fail of [
    ()=>f.event('lifecycle',{type:'link',link:'ble',connected:false}),
    ()=>f.drop(), owner=>owner.abort(),
    ()=>f.notify('FFF6'), ()=>f.notify('FFF4','AB=='), ()=>f.notify('FFF5',''),
    ()=>f.notify('FFF4',Buffer.alloc(4097).toString('base64')),
    ()=>f.event('notification',{channel:'FFF4',bytes:'AA==',private:'data'}),
    ()=>f.event('notification',{channel:'FFF4',bytes:'AA=='},{epoch:'stale'}),
  ]) {
    const owner=new AbortController()
    const source=await openWebcamBle(helper,id,owner.signal)
    let frames=0,closed=0,removed=0
    source.onNotification(()=>frames++)
    source.onClose(()=>removed++)()
    source.onClose(()=>{throw Error('bad observer')})
    source.onClose(()=>closed++)
    fail(owner)
    await new Promise(resolve=>setImmediate(resolve))
    await source.close()
    source.onClose(()=>closed++)
    assert.deepEqual({frames,closed,removed},{frames:0,closed:2,removed:0})
    assert.equal(f.launches.at(-1).kills,1)
  }
  assert.ok(f.calls.every(([op])=>op==='ble.scan'||op==='ble.connect'))
})

test('a failed connect or startup abort cannot leak the helper or return a live source',apple,async t=>{
  const f=fixture(t)
  await discoverDesktop(helper,signal())
  f.accepted=false
  await assert.rejects(openWebcamBle(helper,id,signal()),{code:'BLE_CONNECT_FAILED'})
  const owner=new AbortController()
  f.cancel=()=>owner.abort()
  await assert.rejects(openWebcamBle(helper,id,owner.signal),{code:'START_CANCELLED'})
  assert.deepEqual(f.launches.map(row=>row.kills),[1,1,1])
  assert.deepEqual(f.calls,[['ble.scan',{}],['ble.connect',{id}],['ble.connect',{id}]])
})

// Optional offline build, shared with webcam-pipe.test.mjs. Never scan or
// submit a valid connection request. All calls must stop at the native router.
const appleDir=process.env.POCKET_USE_TEST_APPLE_DIR
if (appleDir) test('the passive Apple router rejects out-of-scope RPC before any device is opened',apple,async()=>{
  assert.ok(isAbsolute(appleDir))
  const path=join(appleDir,'pocket-use-mac')
  assert.equal(await supportsWebcamBle(path),true)
  const child=childProcess.spawn(path,[mode,id],{
    shell:false,stdio:['pipe','pipe','ignore','pipe'],timeout:5000,
  })
  const done=once(child,'exit')
  const token=randomBytes(32).toString('hex')
  const input=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const send=msg=>child.stdin.write(JSON.stringify({v:1,expires:Date.now()+4500,...msg})+'\n')
  const read=async()=>JSON.parse((await input.next()).value)
  try {
    child.stdio[3].end(token+'\n')
    send({kind:'auth',token})
    const {kind,epoch}=await read()
    assert.equal(kind,'ready')
    let serial=0
    for (const [method,args] of [
      ['ble.arm',{}],['ble.write',{bytes:'bad'}],['ble.connect',{id:'not-a-uuid'}],
      ['ble.disconnect',{extra:true}],['rtmp.listen',{extra:true}],['ap.open',{extra:true}],
      ['sta.open',{extra:true}],['display.update',{}],['mic.open',{extra:true}],
    ]) {
      send({kind:'call',epoch,id:++serial,method,args})
      const reply=await read()
      assert.equal(reply.id,serial)
      assert.equal(reply.ok,false)
      assert.equal(reply.error?.code,'NATIVE_REJECTED')
    }
  } finally {
    child.stdin.destroy()
    child.kill()
    await done
  }
})
