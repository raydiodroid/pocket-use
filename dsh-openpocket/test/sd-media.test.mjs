import test from 'node:test'
import assert from 'node:assert/strict'
import {createPocketHost,mockBridge,createPocketConsole} from '../lib/index.js'
import {registerTools} from '../lib/agent-tools.js'
import {normalizePhoto} from '../native/photo.mjs'
import {PassThrough} from 'node:stream'

const turn=()=>new Promise(resolve=>setImmediate(resolve))
const jpeg=Uint8Array.of(255,216,255,192,0,11,8,0,32,0,64,1,1,17,0,255,218,0,8,1,1,0,0,63,0,1,255,217)
const path='/DCIM/100MEDIA/PRIVATE_001.JPG'
const entries=[
  {path:'/DCIM/100MEDIA/video.mp4',extension:'mp4',bytes:8800},
  {path,extension:'jpg',bytes:jpeg.length,extra:'private'},
  {path:'/DCIM/../../oops.jpg',extension:'jpg'},
  {path:'/DCIM/100MEDIA/RAW.DNG',extension:'dng',bytes:24},
]
async function fixture(t,patch={}) {
  const m=mockBridge(), reads=[], saved=[]
  const reader={async list(){return entries},async fetch(file){reads.push(file);return jpeg},...patch.reader}
  const host=createPocketHost({openpocketPlatform:{
    bridge:m.bridge,acceptsImages:()=>true,sdMedia:()=>reader,normalizePhoto:patch.normalize,cropImage:patch.crop,
  },attachments:{async saveImage({data},options){
    saved.push({data,signal:options.signal})
    if (patch.pending) await patch.pending
    return {attachmentId:'original',width:64,height:32,mediaType:'image/jpeg',bytes:data.length}
  }}})
  const controller=new AbortController(), signal=controller.signal
  const link=await m.bridge.ble.connect('fixture',signal), media=await m.bridge.rtmp.listen({},signal)
  await host.attach({sessionId:'main',link,media,execute:true,confirmRisk:true})
  const tools=new Map()
  registerTools({tools:{register(tool){tools.set(tool.name,tool)}}},id=>host.session(id))
  const tool=tools.get('pocket_fetch_media')
  const run=args=>tool.execute(args,{agent:{id:'main'},signal})
  const privacy=paused=>host.session('main').setPrivacyPause(paused,signal)
  t.after(async()=>{m.lifecycle({type:'link',link:'rtmp',connected:false});await host.dispose()})
  return {tool,run,privacy,controller,reads,saved,m,host}
}

test('agent lists opaque references and renders one valid DSH JPEG without a camera path',async t=>{
  const f=await fixture(t)
  const list=await f.run({action:'list'})
  assert.deepEqual(list.files.map(x=>x.extension),['mp4','jpg','dng'])
  assert.ok(!/DCIM|private|PRIVATE|100MEDIA/.test(JSON.stringify(list)))
  assert.equal(f.reads.length,0)
  await assert.rejects(f.run({action:'fetch_file',file_id:list.files[0].file_id}))
  const result=await f.run({action:'fetch_file',file_id:list.files[1].file_id})
  assert.deepEqual(f.reads,[path])
  const parts=f.tool.output.render({},result)
  assert.equal(parts.length,2)
  assert.equal(parts[1].type,'image')
  assert.equal(parts[1].attachment.attachmentId,'original')
  assert.ok(!JSON.stringify(parts).includes('PRIVATE'))
  const latest=await f.run({action:'fetch_latest_photo'})
  assert.equal(latest.attachment.mediaType,'image/jpeg')
  assert.deepEqual(f.reads,[path,path])
  assert.deepEqual(f.saved[0].data,jpeg)
  assert.equal((await f.run({action:'list',limit:1})).files.length,1)
  await assert.rejects(f.run({action:'fetch_file',file_id:list.files[1].file_id}))
})

test('invalid tool arguments cannot change peers, read arbitrary paths or fetch video as an image', async t=>{
  const f=await fixture(t)
  for (const args of [{action:'list',limit:31},{action:'list',host:'10.0.0.2'},{action:'list',port:21},
    {action:'fetch_latest_photo',path},{action:'fetch_file',path:'/DCIM/../private.jpg'},{action:'fetch_file',path:'bad.jpg'},
    {action:'fetch_file',path:'/DCIM/test.jpg\n'},{action:'fetch_file',path:'/DCIM/video.mp4'},
    {action:'fetch_file',file_id:'x',path},{action:'unknown'}]) await assert.rejects(f.run(args))
  assert.deepEqual(f.reads,[])
})

test('a full-resolution download is normalized before attachment, including supported raw photos',async t=>{
  const big=new Uint8Array(2*1024*1024)
  big.set([255,216,255]);big.set([255,217],big.length-2)
  let conversions=0
  const f=await fixture(t,{reader:{async fetch(name){return name.endsWith('DNG')?Uint8Array.of(73,73,42,0):big}},
    async normalize(bytes,signal){signal.throwIfAborted();conversions++;assert.ok(bytes===big||bytes[0]===73);return jpeg}})
  const result=await f.run({action:'fetch_file',path})
  assert.equal(result.originalBytes,big.length)
  assert.equal(result.attachment.bytes,jpeg.length)
  await f.run({action:'fetch_file',path:'/DCIM/100MEDIA/RAW.DNG'})
  assert.equal(conversions,2)
  assert.ok(f.saved.every(item=>item.data===jpeg))
})

test('crop fallback is bounded and rejects invalid output without saving anything',async t=>{
  const big=jpeg.slice()
  big[9]=16
  let calls=0
  const f=await fixture(t,{reader:{async fetch(){return big}},
    async crop(bytes,region){calls++;assert.deepEqual(region,{x:0,y:0,width:1,height:1});return big}})
  await assert.rejects(f.run({action:'fetch_latest_photo'}),/预算/)
  assert.equal(calls,1)
  assert.deepEqual(f.saved,[])
})

test('privacy pause blocks listing, invalidates IDs and aborts a queued attachment even after resume',async t=>{
  const hold=Promise.withResolvers()
  const f=await fixture(t,{pending:hold.promise})
  const list=await f.run({action:'list'})
  const fetch={action:'fetch_file',file_id:list.files[1].file_id}
  const reading=assert.rejects(f.run(fetch))
  await turn()
  assert.equal(f.saved.length,1)
  await f.privacy(true)
  assert.ok(f.saved[0].signal.aborted)
  await assert.rejects(f.run({action:'list'}),/隐私暂停/)
  await assert.rejects(f.run(fetch),/隐私暂停/)
  await f.privacy(false)
  hold.resolve()
  await reading
  await assert.rejects(f.run(fetch))
  assert.equal(f.reads.length,1)
})

test('privacy cancels active transfers and suppresses a late JPEG, concurrent calls fail closed',async t=>{
  const hold=Promise.withResolvers()
  let transfer
  const f=await fixture(t,{reader:{fetch(_,signal){transfer=signal;return hold.promise}}})
  const reading=assert.rejects(f.run({action:'fetch_file',path}))
  await turn()
  await assert.rejects(f.run({action:'list'}),/正在读取/)
  await f.privacy(true)
  await f.privacy(false)
  assert.equal(transfer.aborted,true)
  hold.resolve(jpeg)
  await reading
  assert.deepEqual(f.saved,[])
})

test('only pipe arguments and bytes reach the constrained native photo adapter',async()=>{
  const signal=new AbortController().signal
  const result=await normalizePhoto('/synthetic/helper',jpeg,signal,(_path,args,options,done)=>{
    assert.deepEqual(args,['--openpocket-photo'])
    assert.equal(options.shell,false)
    assert.equal(options.maxBuffer,1048576)
    const stdin=new PassThrough()
    stdin.on('data',chunk=>{assert.deepEqual(new Uint8Array(chunk),jpeg);done(null,chunk)})
    return {stdin}
  })
  assert.deepEqual(result,jpeg)
})

test('the console grants only the verified publisher, and paired connections receive no reader',async t=>{
  const host=createPocketHost({}), panel=host.panel
  const origin='http://127.0.0.1:38888', id='00000000-0000-4000-8000-000000000007'
  const target='192.168.40.2', localAddress='192.168.40.3'
  let choice,platform
  const granted=[]
  host.startOnBridge=async (device,p)=>{
    platform=p
    if (choice.confirmPublisher) assert.equal(await choice.confirmPublisher(target,device.signal),true)
  }
  const gui=await createPocketConsole(host,{sessionId:'main',localConsole:true},{
    defaultHelper:()=>'/synthetic/helper', interfaces:()=>[{address:localAddress,name:'lan'}],
    async discover(){return [{id,name:'Pocket 3',rssi:null}]},
    createSdMedia(ctx){granted.push(ctx);return {}},
    async launch(_,args){choice=args;return {bridge:{},async close(){}}},
    async listen(){return {url:origin,async close(){}}},
  })
  t.after(async()=>{await gui.close();await host.dispose()})
  for (const kind of ['handleLoopback','handlePaired']) {
    const api=(path,body)=>panel[kind](new Request(origin+'/api/'+path,body?{method:'POST',
      headers:{origin,'content-type':'application/json','x-openpocket-action':'1'},body:JSON.stringify(body)}:{}))
    const state=await (await api('state')).json()
    assert.equal(state.connection.capabilities.sdReadOnly,kind==='handleLoopback')
    const scan=await (await api('scan',{generation:state.connection.generation})).json()
    const form={generation:scan.generation,deviceId:id,localAddress,networkMode:'sta',
      ssid:'fixture',password:'',resolution:'720p',controlRoute:'sta',requireNewPairing:false}
    assert.equal((await api('connect',form)).status,204)
    if (kind==='handleLoopback') {
      assert.equal(granted.length,0)
      platform.sdMedia()
      assert.deepEqual(granted,[{cameraIp:target,confirmed:true,localAddress}])
    } else assert.equal(platform.sdMedia,undefined)
    assert.equal((await api('stop',{})).status,204)
    assert.equal(platform.sdMedia?.(),undefined)
  }
})
