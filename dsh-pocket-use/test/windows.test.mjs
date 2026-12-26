import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {EventEmitter} from 'node:events'
import {PassThrough, Writable} from 'node:stream'
import {createDesktopBridge,createPocketHost,launchWindowsBridge} from 'dsh-pocket-use'
import {openWindowsPort,windowsConsoleIO,windowsFilesReady,windowsNativeCropImage,windowsSavedWifiStore,windowsWifiPicker,windowsWifiPickerReady} from '../native/windows.mjs'
import {resolveBundledBinary,resolveDefaultHelper} from '../native/binary-resolver.mjs'
import {validatePlatformConfig} from '../lib/platform-config.js'
import {unpackBytes} from '../lib/desktop-bridge.js'
import {createPocketConsole} from '../lib/console.js'
import {resolveConsoleIO} from '../lib/platform.js'
import {buildCommand} from '../lib/commands.js'
import {encodeDuml} from '../lib/duml.js'

const selected={enable:true,deviceId:'aabbccddeeff',localAddress:'192.168.10.1',publisher:'192.168.10.2'}
const signal=()=>new AbortController().signal
test('Windows cold QPC worker is sampled again over its existing private clock command',async t=>{
  let local=0
  t.mock.method(performance,'now',()=>local)
  for(const valid of [true,false]){
    const worker=new EventEmitter(),ops=[]
    let killed=false
    worker.stdout=new PassThrough()
    worker.stdin=new Writable({write(chunk,_encoding,cb){
      const m=JSON.parse(chunk);ops.push(m.op)
      local+=ops.length===1?330:1
      const stamp=valid||ops.length===1?local+1000:0
      worker.stdout.write(JSON.stringify({id:m.id,ok:true,value:stamp})+'\n');cb()
    }})
    worker.kill=()=>{killed=true}
    const opening=openWindowsPort(selected,{media:()=>worker,ble:()=>assert.fail('clock opened BLE')},signal())
    if(valid){
      const port=await opening
      assert.ok(port.now()>=local+1000 && port.now()<=local+1002)
      assert.ok(port.controlNow()<=local+1000)
      port.close()
    }else await assert.rejects(opening,{code:'WINDOWS_WORKER_START',message:/升级/})
    assert.deepEqual(ops,['clock','clock']);assert.equal(killed,true)
  }
})

test('Windows privacy uses first input time and keeps decoded samples from one TCP read distinct',async t=>{
  let now=500
  t.mock.method(performance,'now',()=>now)
  const worker=new EventEmitter(), received=[]
  worker.stdout=new PassThrough()
  worker.kill=()=>{}
  const send=msg=>worker.stdout.write(JSON.stringify(msg)+'\n')
  worker.stdin=new Writable({write(chunk,_encoding,done){
    const {id,op}=JSON.parse(chunk)
    send({id,ok:true,value:op==='clock'?now:true})
    done()
  }})
  const port=await openWindowsPort({...selected,maximumDelayMs:100},{media:()=>worker},signal())
  t.after(()=>port.close())
  port.onEvent(e=>received.push([e.name,e.atMs]))
  const pause=privacyPaused=>port.request('display.update',{view:{privacyPaused}},signal())
  const frame=sourceAtMs=>send({event:'frame',atMs:now,sourceAtMs})
  const audio=sourceAtMs=>send({event:'camera',atMs:now,sourceAtMs,
    pcm:Buffer.alloc(3840).toString('base64'),sampleRateHz:48000,channels:2}) // 20 ms
  await pause(true)
  now=800
  audio(600)
  frame(600)
  now=1000
  await pause(false)
  now=1300
  frame(700)
  audio(700)
  frame(undefined)
  audio(undefined)
  frame(1101) // QPC clock uncertainty adds 1 ms at the resume boundary
  audio(1121)
  assert.deepEqual(received,[])
  frame(1122)
  audio(1122)
  now++
  audio(1122)
  assert.deepEqual(received,[['frame',1300],['camera',1300],['camera',1301]])
  await pause(true)
  await pause(false)
  now=1500
  audio(1121)
  frame(1121)
  assert.equal(received.length,3)
})
test('Windows port uses private workers, validates writes, preserves QPC and cancels only the audio lane',async()=>{
  let notify, stalled, wrote=false
  const calls=[], killed=[]
  function worker(kind){
    const child=new EventEmitter()
    child.stdout=new PassThrough()
    const send=p=>child.stdout.write(JSON.stringify(p)+'\n')
    child.stdin=new Writable({write(chunk,_encoding,cb){
      const m=JSON.parse(chunk);calls.push(m.op)
      if(m.op==='ble.connect')assert.equal(m.deviceId,selected.deviceId)
      if(m.op==='audio.end'){stalled();cb();return}
      if(m.op==='ble.write')wrote=true
      queueMicrotask(()=>send({id:m.id,ok:true,value:m.op==='clock'?performance.now():null}));cb()
    }})
    child.kill=()=>{killed.push(kind);child.emit('exit')}
    if(kind==='ble')notify=send
    return child
  }
  const port=await openWindowsPort(selected,{ble:()=>worker('ble'),media:()=>worker('media')},signal())
  const device=createDesktopBridge(port,selected)
  const link=await device.bridge.ble.connect(selected.deviceId,signal())
  const frames=[]
  await link.subscribeNotifications((_channel,bytes,stamp)=>frames.push([bytes,stamp]))
  await link.armNotifications(signal())
  await assert.rejects(async()=>link.writeFFF5(encodeDuml({sender:2,receiver:4,seq:2,flags:64,cmdSet:4,cmdId:255,payload:new Uint8Array()}),signal()))
  assert.equal(wrote,false)
  await link.writeFFF5(buildCommand({kind:'angle',yawDeg:5,pitchDeg:0},99),signal())
  const atMs=port.now()-50
  notify({event:'notification',channel:'FFF4',atMs,bytes:'AQA='})
  assert.equal(frames[0][1].atMs,atMs)
  const started=new Promise(r=>{stalled=r}), ac=new AbortController()
  const play=device.bridge.audioOut.play('test',(async function*(){yield Uint8Array.of(0,0)})(),24000,ac.signal)
  await started;ac.abort();await assert.rejects(play)
  await link.writeFFF5(buildCommand({kind:'readCameraVersion'},100),signal())
  assert.ok(calls.includes('audio.stop'))
  await device.close();assert.deepEqual(killed.sort(),['ble','media']);await assert.rejects(port.request('ble.scan',{},signal()))
})
test('Windows package entry refuses an incomplete device selection before spawning helpers',async()=>{
  await assert.rejects(launchWindowsBridge({...selected,publisher:'0.0.0.0'}, {}, signal()))
  await assert.rejects(launchWindowsBridge({...selected,publisher:undefined}, {}, signal()),/confirm/)
  await assert.rejects(launchWindowsBridge({...selected,publisher:selected.localAddress}, {}, signal()),/confirm/)
})

const paths={ble:'C:/Fixture/PocketUseBLE.exe',python:'C:/Fixture/python.exe',
  worker:'C:/Fixture/bridges/windows/worker.py',ffmpeg:'C:/Fixture/ffmpeg.exe'}
test('Windows checks helper files and sibling Python modules without running the helpers',async()=>{
  const checked=[]
  const inspect=async name=>{checked.push(name);return {isFile:()=>true}}
  assert.equal(await windowsFilesReady(undefined,inspect),false)
  assert.deepEqual(checked,[])
  assert.equal(await windowsFilesReady(paths,inspect),true)
  assert.ok(checked.includes('C:\\Fixture\\bridges\\windows\\rtmp_receiver.py'))
  assert.ok(checked.includes('C:\\Fixture\\bridges\\windows\\win_audio.py'))
  assert.equal(await windowsFilesReady(paths,async name=>({isFile:()=>name!==paths.ffmpeg})),false)
  assert.equal(await windowsFilesReady(paths,async()=>{throw Error('access denied')}),false)
})
test('Windows WLAN picker invokes only the SSID reader, filters and falls back to manual entry',async()=>{
  const output=await windowsWifiPicker(paths,(exe,args,options,done)=>{
    assert.equal(exe,paths.python)
    assert.deepEqual(args,['-I','-B','C:\\Fixture\\bridges\\windows\\win_wifi.py'])
    assert(options.windowsHide&&options.timeout>0)
    const networks=['other','测试热点','bad\nname','other'].map(ssid=>({ssid,current:ssid==='测试热点',saved:true,password:'omit'}))
    done(null,JSON.stringify({networks,keychainAvailable:true,autoWifiAvailable:true}))
  })
  assert.deepEqual(output.networks,[{ssid:'测试热点',current:true,saved:true},{ssid:'other',current:false,saved:true}])
  assert.equal(output.keychainAvailable,false)
  assert.equal(output.autoWifiAvailable,false)
  for(const result of [[Error('unavailable')],[null,'not JSON'],[null,'{}']])
    assert.deepEqual((await windowsWifiPicker(paths,(_e,_a,_o,done)=>done(...result))).networks,[])
})

test('frame unpacking preserves binary data and rejects malformed or oversized payloads',()=>{
  const frame=Buffer.from(Array.from({length:100001},(_,index)=>index%256))
  assert.deepEqual(unpackBytes(frame.toString('base64'),frame.length),new Uint8Array(frame))
  for(const value of [frame.toString('base64'),'not valid data!',3,''])assert.throws(()=>unpackBytes(value,frame.length-1))
})

test('Windows pipe reassembles fragmented previews, adjacent replies and split UTF-8 within the line bound',async t=>{
  t.mock.method(performance,'now',()=>1)
  const worker=new EventEmitter(),events=[]
  worker.stdout=new PassThrough()
  let killed=false
  worker.kill=()=>{killed=true}
  const frame={event:'frame',atMs:1,jpeg:'A'.repeat(1398100),ptsMs:0}
  const camera={event:'camera',atMs:2,pcm:'AAA='}
  worker.stdin=new Writable({write(chunk,_encoding,done){
    const {id,op}=JSON.parse(chunk)
    if(op==='clock'){
      worker.stdout.write(JSON.stringify({id,ok:true,value:performance.now()})+'\n')
    }else{
      const line=Buffer.from(JSON.stringify(frame))
      for(let i=0;i<line.length;i+=4096)worker.stdout.write(line.subarray(i,i+4096))
      const rest=Buffer.from('\n'+JSON.stringify(camera)+'\n'+JSON.stringify({id,ok:true,value:'完成'})+'\n')
      const boundary=rest.indexOf('完')+1
      worker.stdout.write(rest.subarray(0,boundary))
      worker.stdout.write(rest.subarray(boundary))
    }
    done()
  }})
  const port=await openWindowsPort(selected,{media:()=>worker},signal())
  t.after(()=>port.close())
  port.onEvent(e=>events.push(e))
  assert.equal(await port.request('sta.close',{},signal()),'完成')
  assert.deepEqual(events.map(e=>e.name),['frame','camera'])
  assert.equal(events[0].data.jpeg,frame.jpeg)
  assert.equal(events[1].data.pcm,camera.pcm)
  for(let i=0;i<32;i++)worker.stdout.write(Buffer.alloc(65536,32))
  assert.equal(killed,false)
  worker.stdout.write(' ')
  assert.equal(killed,true)
})

test('Windows coalesces only overdue previews across pipe reads and cancels the pending frame on stop',async t=>{
  t.mock.method(performance,'now',()=>1000)
  t.mock.timers.enable({apis:['setTimeout']})
  for(const stop of ['rtmp.stop','disconnect','close']){
    const worker=new EventEmitter(),events=[]
    worker.stdout=new PassThrough()
    worker.kill=()=>{}
    const send=p=>worker.stdout.write(JSON.stringify(p)+'\n')
    worker.stdin=new Writable({write(chunk,_encoding,done){
      const {id,op}=JSON.parse(chunk)
      send({id,ok:true,value:op==='clock'?1000:true})
      done()
    }})
    const port=await openWindowsPort(selected,{media:()=>worker},signal())
    t.after(()=>port.close())
    port.onEvent(({name,atMs})=>events.push([name,atMs]))
    const frame=atMs=>send({event:'frame',atMs,ptsMs:atMs})
    frame(810)
    send({event:'camera',atMs:820})
    frame(840)
    send({event:'camera',atMs:850})
    send({event:'datagram',atMs:860})
    assert.equal(await port.request('sta.close',{},signal()),true)
    assert.deepEqual(events,[['camera',820],['camera',850],['datagram',860]])
    t.mock.timers.tick(1)
    assert.deepEqual(events.at(-1),['frame',840])
    frame(880)
    frame(990)
    assert.deepEqual(events.at(-1),['frame',990])
    t.mock.timers.tick(2)
    assert.deepEqual(events.filter(e=>e[0]==='frame'),[['frame',840],['frame',990]])
    // A new read burst may contain a late frame immediately before teardown.
    frame(930)
    if(stop==='rtmp.stop')await port.request('rtmp.stop',{},signal())
    else if(stop==='disconnect')send({event:'lifecycle',type:'link',link:'rtmp',connected:false,atMs:1000})
    else port.close()
    t.mock.timers.tick(2)
    assert.deepEqual(events.filter(e=>e[0]==='frame'),[['frame',840],['frame',990]])
    port.close()
  }
})

test('Windows private store passes credentials only via stdin and sanitizes worker failures',async()=>{
  const password='fictitious-example', ssid='测试网络', calls=[]
  const inspect=async()=>({isFile:()=>true})
  const baseDir=await mkdtemp(join(tmpdir(),'pocket-use-win-wifi-'))
  try{
    assert.equal(await windowsSavedWifiStore(undefined,inspect),undefined)
    assert.equal(await windowsSavedWifiStore(paths,async()=>{throw Error()}),undefined)
    const store=await windowsSavedWifiStore(paths,inspect,(exe,args,options,done)=>{
      assert.equal(exe,paths.python)
      assert.deepEqual(args,['-I','-B','C:\\Fixture\\bridges\\windows\\win_saved_wifi.py','--private-saved-wifi'])
      assert.ok(options.windowsHide && options.timeout && options.maxBuffer<=4096)
      const stdin=new PassThrough()
      stdin.once('data',raw=>{
        const request=JSON.parse(raw)
        calls.push(request.action)
        if(request.action==='save') {
          assert.deepEqual(request,{action:'save',ssid,password})
          done(null,JSON.stringify({ok:true,ssid,hasPassword:true,savedAt:new Date().toISOString(),password}))
        }else if(request.action==='password'){
          if(request.ssid!==ssid)return done(Error(password))
          done(null,JSON.stringify({ok:true,password}))
        }else done(null,JSON.stringify({ok:true,empty:true}))
      })
      return {stdin}
    },baseDir)
    assert.equal(await store.loadMeta(),null)
    assert.equal((await store.save(ssid,password)).password,undefined)
    assert.equal(await store.readPassword(ssid),password)
    await assert.rejects(store.readPassword('other'),e=>e.code==='WIFI_SAVED_UNAVAILABLE' && !String(e).includes(password))
    await assert.rejects(store.readPassword(ssid,AbortSignal.abort()),{code:'START_CANCELLED'})
    await store.clear()
    assert.deepEqual(calls,['metadata','save','password','password','clear'])
  }finally{
    await rm(baseDir,{recursive:true,force:true})
  }
})

test('optional Windows features require their own helpers and never select the other platform helper',async()=>{
  assert.equal(await windowsWifiPickerReady(undefined,()=>assert.fail('unexpected lookup')),false)
  assert.equal(await windowsWifiPickerReady(paths,async file=>{
    assert.equal(file,'C:\\Fixture\\bridges\\windows\\win_wifi.py')
    return {isFile:()=>true}
  }),true)
  assert.equal(await windowsWifiPickerReady(paths,async()=>{throw Error('missing')}),false)
  const savedWifiStore={loadMeta(){assert.fail('capability resolution must not read saved data')}}
  const source=windowsConsoleIO(paths,{pickerAvailable:false,savedWifiStore})
  const {io,path,capabilities}=await resolveConsoleIO({windowsPaths:paths,helperPath:'/unused/helper'},source)
  assert.equal(path,paths.ble)
  assert.equal(io.wifiNetworks,undefined)
  assert.equal(io.createSavedWifiStore(),savedWifiStore)
  assert.deepEqual(capabilities,{bridgeReady:true,cameraAp:false,wifiPicker:false,wifiAutoSwitch:false,
    wifiLookup:false,wifiStore:true,debugAccess:false,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
})

function fixture(configured=true,auto=false) {
  const calls=[]
  const io=windowsConsoleIO(configured ? paths : undefined,{
    async wifi(){
      calls.push('wifi')
      return {networks:[{ssid:'fixture-only',current:true,saved:true}],security:'unknown',currentHidden:false}
    },
    async list(executable,options) {
      calls.push('list')
      assert.equal(executable,paths.ble)
      assert.deepEqual(options,{enable:true})
      return [{id:selected.deviceId,name:'Pocket 3 AA:BB:CC:DD:EE:FF',rssi:-47},
        {id:selected.deviceId.toUpperCase(),name:'duplicate'},{id:'000000000000',name:'invalid'}]
    },
    async launch(choice,tools) {
      calls.push('launch')
      assert.deepEqual(tools,paths)
      if(auto){
        assert.equal(choice.publisher,undefined)
        assert.equal(await choice.confirmPublisher(selected.publisher,signal()),true)
      }else assert.deepEqual(choice,{...selected,maximumDelayMs:undefined})
      return {
        bridge:{ble:{
          async scan(){return [{id:selected.deviceId,name:selected.deviceId}]},
          async connect(id){calls.push('connect');assert.equal(id,selected.deviceId)},
        }},
        async close(){calls.push('close')},
      }
    },
  })
  return {io,calls}
}
test('Windows scans rotate opaque IDs and map only the selected candidate to a private BLE worker',async()=>{
  const {io,calls}=fixture(), s=signal()
  assert.deepEqual(calls,[])
  const first=await io.discover('',s)
  assert.equal(first.length,1)
  assert.equal(first[0].rssi,-47)
  assert.match(first[0].id,/^[a-f0-9-]{36}$/)
  assert.ok(!JSON.stringify(first).replace(/[:-]/g,'').toLowerCase().includes(selected.deviceId))
  const [{id}]=await io.discover('',s)
  assert.notEqual(first[0].id,id)
  for(const deviceId of [first[0].id,selected.deviceId]) {
    await assert.rejects(io.launch('',{...selected,deviceId},s),{code:'FORM_INVALID'})
  }
  const lease=await io.launch('',{...selected,deviceId:id},s)
  assert.deepEqual(await lease.bridge.ble.scan(s),[{id,name:null}])
  await assert.rejects(lease.bridge.ble.connect(selected.deviceId,s))
  await lease.bridge.ble.connect(id,s)
  await lease.close()
  assert.deepEqual(calls,['list','list','launch','connect','close'])
})

async function panelFixture(t,configured,auto=false) {
  const {io,calls}=fixture(configured,auto), host=createPocketHost({})
  const origin='http://127.0.0.1:39123'
  const request=(route,data)=>host.panel.handleLoopback(new Request(origin+'/api/'+route,data && {
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Pocket-Use-Action':'1'},
    body:JSON.stringify(data),
  }))
  const state=async()=> (await request('state')).json()
  host.startOnBridge=async (device,platform)=>platform.bridge.ble.connect(device.deviceId,device.signal)
  const lease=await createPocketConsole(host,{sessionId:'synthetic',windowsPaths:configured?paths:undefined},{
    ...io,
    interfaces:()=>[{name:'Wi-Fi',address:selected.localAddress}],
    createLocalAvBridge:()=>({status:()=>({enabled:false,port:14444}),async stopStream(){}}),
    listen:async()=>({url:origin,async close(){}}),
  })
  t.after(async()=>{await lease.close();await host.dispose()})
  return {request,state,calls,panel:host.panel,origin}
}
test('Windows panel opens without local paths and never attempts implicit helper discovery',async t=>{
  const {request,state,calls}=await panelFixture(t,false)
  const initial=await state()
  assert.equal(initial.connection.platform,undefined)
  assert.equal(initial.connection.windowsBridgeReady,undefined)
  const {setupHint,...features}=initial.connection.capabilities
  assert.deepEqual(features,{bridgeReady:false,cameraAp:false,wifiPicker:false,wifiAutoSwitch:false,
    wifiLookup:false,wifiStore:false,debugAccess:false,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
  assert.match(setupHint,/windowsPaths/)
  assert.doesNotMatch(setupHint,/Fixture|[\\/]/)
  assert.equal(initial.connection.available,false)
  assert.equal(initial.debugAccess,undefined)
  assert.equal(initial.savedWifi,undefined)
  assert.equal(initial.localStream.enabled,false)
  for(const route of ['debug-access','saved-wifi','wifi-networks','confirm-publisher']) {
    assert.equal((await request(route)).status,404)
  }
  assert.equal((await (await request('interfaces')).json())[0].address,selected.localAddress)
  const scan=await request('scan',{generation:initial.connection.generation})
  assert.equal(scan.status,503)
  assert.equal((await scan.json()).code,'HELPER_START')
  assert.deepEqual(calls,[])
})
test('Windows panel accepts STA with a pinned publisher and manual credentials',async t=>{
  const {request,state,calls}=await panelFixture(t,true)
  assert.deepEqual(calls,[])
  const {connection}=await state()
  assert.deepEqual(connection.capabilities,{bridgeReady:true,cameraAp:false,wifiPicker:true,wifiAutoSwitch:false,
    wifiLookup:false,wifiStore:false,debugAccess:false,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
  assert.equal(connection.available,true)
  const scan=await (await request('scan',{generation:connection.generation})).json()
  const form={deviceId:scan.candidates[0].id,scanGeneration:scan.scanGeneration,networkMode:'sta',
    localAddress:selected.localAddress,publisher:selected.publisher,ssid:'Fixture',password:'synthetic',
    resolution:'720p',controlRoute:'sta',requireNewPairing:false}
  const connect=async patch=>request('connect',{...form,...patch,generation:(await state()).connection.generation})
  for(const patch of [{publisher:'127.0.0.1'},{publisher:selected.localAddress},{rememberWifi:true},
    {useSavedWifi:true,password:''},{useKeychainPassword:true,password:''},
    {networkMode:'ap',localAddress:'192.168.2.2',ssid:'',password:''}]) {
    const refused=await connect(patch)
    assert.equal(refused.status,400)
    assert.equal((await refused.json()).code,'FORM_INVALID')
  }
  assert.deepEqual(calls,['list'])
  assert.equal((await connect({})).status,204)
  assert.equal((await request('stop',{})).status,204)
  assert.deepEqual(calls,['list','launch','connect','close'])
})

test('Windows picker is main-only and the current TCP peer fills in automatically',async t=>{
  const {request,state,calls,panel,origin}=await panelFixture(t,true,true)
  const paired=await panel.handlePaired(new Request(origin+'/api/wifi-networks'))
  assert.equal(paired.status,403)
  assert.deepEqual(calls,[])
  const picker=await request('wifi-networks')
  assert.equal(picker.headers.has('x-pocket-use-platform'),false)
  assert.equal(picker.headers.get('x-pocket-use-keychain-available'),'0')
  assert.equal(picker.headers.get('x-pocket-use-auto-wifi-available'),'0')
  assert.deepEqual(await picker.json(),[{ssid:'fixture-only',current:true,saved:true}])
  assert(!JSON.stringify(await state()).includes('fixture-only'))
  const scan=await (await request('scan',{generation:(await state()).connection.generation})).json()
  const connect=request('connect',{generation:(await state()).connection.generation,deviceId:scan.candidates[0].id,
    scanGeneration:scan.scanGeneration,networkMode:'sta',localAddress:selected.localAddress,ssid:'fixture-only',
    password:'synthetic',resolution:'720p',controlRoute:'sta',requireNewPairing:false})
  assert.equal((await connect).status,204)
  const {detectedPublisher:address,generation}= (await state()).connection
  assert.equal(address,selected.publisher)
  assert.equal((await request('confirm-publisher',{generation,address})).status,405)
  assert.equal((await request('stop',{})).status,204)
  assert.equal((await state()).connection.detectedPublisher,undefined)
  assert.deepEqual(calls,['wifi','list','launch','connect','close'])
})

test('Windows verifies the live TCP peer for BLE and STA and revokes pending approval on disconnect',async t=>{
  const worker=new EventEmitter(),calls=[]
  worker.stdout=new PassThrough()
  const emit=data=>worker.stdout.write(JSON.stringify(data)+'\n')
  let peer=selected.publisher,approved=true,asked=0
  worker.stdin=new Writable({write(chunk,_enc,done){
    const {id,op,args}=JSON.parse(chunk)
    calls.push({op,args})
    const value=op==='clock'?performance.now():op==='rtmp.peer'?peer:undefined
    queueMicrotask(()=>emit({id,ok:true,value}));done()
  }})
  worker.kill=()=>{}
  const port=await openWindowsPort({...selected,publisher:undefined,async confirmPublisher(ip){
    assert.equal(ip,selected.publisher);asked++
    return typeof approved==='function'?approved():approved
  }},{media:()=>worker},signal())
  t.after(()=>port.close())
  const device=createDesktopBridge(port,selected)
  const listener=await device.bridge.rtmp.listen({localAddress:selected.localAddress,port:1935,app:'live',streamKey:'pocket'},signal())
  for(peer of ['127.0.0.1',selected.localAddress,'203.0.113.3'])await assert.rejects(listener.verifyPublisher(signal()))
  assert.equal(asked,0)
  peer=selected.publisher
  approved=()=>{peer='192.168.10.9';return true}
  await assert.rejects(listener.verifyPublisher(signal()))
  peer=selected.publisher
  await assert.rejects(listener.openStaControl(signal()))
  peer=selected.publisher
  approved=true
  await listener.verifyPublisher(signal())
  approved=false
  await assert.rejects(listener.openStaControl(signal()))
  assert(!calls.some(c=>c.op==='sta.open'))
  approved=true
  const sta=await listener.openStaControl(signal())
  assert.deepEqual(calls.at(-1),{op:'sta.open',args:{peer}})
  await sta.close()
  const waiting=Promise.withResolvers()
  approved=()=>{waiting.resolve();return new Promise(()=>{})}
  const pending=listener.verifyPublisher(signal())
  await waiting.promise
  emit({event:'lifecycle',atMs:performance.now(),type:'link',link:'rtmp',connected:false})
  await assert.rejects(pending)
  await assert.rejects(listener.verifyPublisher(signal()))
  await device.close()
})

test('Windows port cancelling an in-flight sta.send rejects only that send without closing the bridge', async t => {
  const worker = new EventEmitter()
  worker.stdout = new PassThrough()
  const emit = data => worker.stdout.write(JSON.stringify(data) + '\n')
  let killed = false, heldId = null, heldSent = null
  const staSent = []
  worker.stdin = new Writable({
    write(chunk, _enc, done) {
      const { id, op } = JSON.parse(chunk)
      if (op === 'sta.send') {
        staSent.push(id)
        if (staSent.length === 1) {
          heldId = id
          heldSent?.()
          done()
          return
        }
      }
      queueMicrotask(() => emit({ id, ok: true, value: op === 'clock' ? performance.now() : null }))
      done()
    },
  })
  worker.kill = () => { killed = true }
  const port = await openWindowsPort(selected, { media: () => worker }, signal())
  t.after(() => port.close())
  const device = createDesktopBridge(port, selected)
  const listener = await device.bridge.rtmp.listen({ localAddress: selected.localAddress, port: 1935, app: 'live', streamKey: 'pocket' }, signal())
  const sta = await listener.openStaControl(signal())

  const { handshakePacket } = await import('../lib/datalink.js')
  const waited = new Promise(r => { heldSent = r })
  const ac = new AbortController()
  const first = sta.send(handshakePacket(7), ac.signal)
  await waited
  ac.abort()
  await assert.rejects(first)
  // Late reply for the cancelled sta.send must be ignored cleanly without killing the worker.
  emit({ id: heldId, ok: true, value: null })
  assert.equal(killed, false)
  // Subsequent sta.send succeeds on the exact same live bridge!
  await sta.send(handshakePacket(7), signal())
  assert.equal(staSent.length, 2)
  assert.equal(killed, false)
  await device.close()
})

test('Windows port releases only STA when an uncertain sta.open is cancelled, keeping the RTMP worker alive', async t => {
  const worker = new EventEmitter()
  worker.stdout = new PassThrough()
  const emit = data => worker.stdout.write(JSON.stringify(data) + '\n')
  const ops = []
  let killed = false, holdOpen = true, heldOpen
  worker.stdin = new Writable({
    write(chunk, _enc, done) {
      const { id, op } = JSON.parse(chunk)
      ops.push(op)
      if (op === 'sta.open' && holdOpen) { holdOpen = false; heldOpen?.(); done(); return }
      queueMicrotask(() => emit({ id, ok: true, value: op === 'clock' ? performance.now() : null }))
      done()
    },
  })
  worker.kill = () => { killed = true }
  const port = await openWindowsPort(selected, { media: () => worker }, signal())
  t.after(() => port.close())
  const device = createDesktopBridge(port, selected)
  const listener = await device.bridge.rtmp.listen({ localAddress: selected.localAddress, port: 1935, app: 'live', streamKey: 'pocket' }, signal())
  const reached = new Promise(r => { heldOpen = r })
  const ac = new AbortController()
  const opening = listener.openStaControl(ac.signal)
  await reached
  ac.abort()
  await assert.rejects(opening)
  await new Promise(r => setImmediate(r))
  assert.equal(killed, false, 'L1 STA retry must not kill the worker carrying the live RTMP stream')
  assert.ok(ops.includes('sta.close'), 'an uncertain sta.open releases only the STA socket')
  const sta = await listener.openStaControl(signal())
  await sta.close()
  assert.equal(killed, false)
  await device.close()
})

test('Windows port isolates BLE worker loss without terminating active media worker', async t => {
  const media = new EventEmitter(), ble = new EventEmitter()
  media.stdout = new PassThrough(); ble.stdout = new PassThrough()
  let mediaKilled = false, bleKilled = false
  const emitMedia = d => media.stdout.write(JSON.stringify(d) + '\n')
  const emitBle = d => ble.stdout.write(JSON.stringify(d) + '\n')
  media.stdin = new Writable({
    write(chunk, _enc, done) {
      const { id, op } = JSON.parse(chunk)
      queueMicrotask(() => emitMedia({ id, ok: true, value: op === 'clock' ? performance.now() : null }))
      done()
    },
  })
  ble.stdin = new Writable({
    write(chunk, _enc, done) {
      const { id, op } = JSON.parse(chunk)
      if (op === 'ble.connect') queueMicrotask(() => emitBle({ id, ok: true, value: null }))
      done()
    },
  })
  media.kill = () => { mediaKilled = true }
  ble.kill = () => { bleKilled = true }

  const port = await openWindowsPort(selected, { media: () => media, ble: () => ble }, signal())
  t.after(() => port.close())
  const events = []
  port.onEvent(e => events.push(e))
  await port.request('ble.connect', { id: selected.deviceId }, signal())

  // Simulate BLE GATT drop via { lost: true }: BLE worker drops and emits lifecycle link=ble connected=false,
  // while media worker remains alive and responsive!
  emitBle({ lost: true })
  await new Promise(r => setImmediate(r))
  assert.equal(bleKilled, true)
  assert.equal(mediaKilled, false)
  assert.ok(events.some(e => e.name === 'lifecycle' && e.data.type === 'link' && e.data.link === 'ble' && e.data.connected === false))
  // Further BLE calls fail closed without re-spawning a fresh BLE worker, while media calls still succeed.
  await assert.rejects(port.request('ble.disconnect', {}, signal()))
  assert.equal(await port.request('sta.close', {}, signal()), null)
  assert.equal(mediaKilled, false)
})

test('windowsConsoleIO exposes a stable hashed deviceKey across rotating ephemeral scan UUIDs without leaking raw BLE MAC', async () => {
  const rawMac = 'a1b2c3d4e5f6'
  const io = windowsConsoleIO(paths, {
    list: async () => [{ id: rawMac, name: 'OsmoPocket3', rssi: -50 }],
    pickerAvailable: false,
  })
  const first = await io.discover('', signal())
  const key1 = io.deviceKey(first[0].id)
  const second = await io.discover('', signal())
  const key2 = io.deviceKey(second[0].id)
  assert.notEqual(first[0].id, second[0].id)
  assert.equal(key1, key2)
  assert.match(key1, /^[a-f0-9]{64}$/)
  assert.equal(key1.includes(rawMac), false)
  assert.equal(io.deviceKey('00000000-0000-4000-8000-000000000000'), null)
})

test('Windows unified single-binary mode runs BLE, Wi-Fi, saved credentials, and WIC crop without Python or FFmpeg', async t => {
  const exe = 'C:\\Profiles\\sample\\AppData\\Local\\PocketUse\\bin\\pocket-use-win.exe'
  const checked = []
  const inspect = async file => { checked.push(file); return { isFile: () => true } }
  assert.equal(await windowsFilesReady(exe, inspect), true)
  assert.deepEqual(checked, [exe])
  assert.equal(await windowsWifiPickerReady(exe, inspect), true)

  const wifi = await windowsWifiPicker(exe, (cmd, args, options, done) => {
    assert.equal(cmd, exe)
    assert.deepEqual(args, ['--wifi-networks'])
    assert.equal(options.windowsHide, true)
    done(null, JSON.stringify({ networks: [{ ssid: 'Studio5G', current: true, saved: true }] }))
  })
  assert.deepEqual(wifi.networks, [{ ssid: 'Studio5G', current: true, saved: true }])

  const baseDir = await mkdtemp(join(tmpdir(), 'pocket-use-win-unified-'))
  t.after(() => rm(baseDir, { recursive: true, force: true }))
  const store = await windowsSavedWifiStore(exe, inspect, (cmd, args, options, done) => {
    assert.equal(cmd, exe)
    assert.deepEqual(args, ['--private-saved-wifi'])
    assert.equal(options.windowsHide, true)
    const stdin = new PassThrough()
    stdin.once('data', raw => {
      const req = JSON.parse(raw)
      if (req.action === 'metadata') done(null, JSON.stringify({ ok: true, empty: true }))
      else done(null, JSON.stringify({ ok: true }))
    })
    return { stdin }
  }, baseDir)
  assert.equal(await store.loadMeta(), null)

  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  const croppedB64 = await windowsNativeCropImage(
    exe,
    { jpeg: fakeJpeg.toString('base64'), x: 0.1, y: 0.2, width: 0.5, height: 0.5 },
    signal(),
    (cmd, args, options, done) => {
      assert.equal(cmd, exe)
      assert.deepEqual(args, ['--crop', '0.1', '0.2', '0.5', '0.5'])
      assert.equal(options.encoding, 'buffer')
      const stdin = new PassThrough()
      stdin.once('data', buf => {
        assert.deepEqual(buf, fakeJpeg)
        done(null, fakeJpeg)
      })
      return { stdin }
    },
  )
  assert.equal(croppedB64, fakeJpeg.toString('base64'))

  const io = windowsConsoleIO(exe, {
    list: async (bin, opts) => {
      assert.equal(bin, exe)
      assert.deepEqual(opts, { enable: true })
      return [{ id: selected.deviceId, name: 'OsmoPocket3', rssi: -55 }]
    },
    launch: async (_choice, target) => {
      assert.equal(target, exe)
      return {
        bridge: { ble: { async scan() { return [] }, async connect() {} } },
        async close() {},
      }
    },
    savedWifiStore: store,
  })
  assert.equal(io.defaultHelper(), exe)
  assert.equal(io.capabilities.bridgeReady, true)
  assert.equal(io.capabilities.wifiPicker, true)
  assert.equal(io.capabilities.wifiStore, true)
  const found = await io.discover('', signal())
  assert.equal(found.length, 1)
  const lease = await io.launch('', { ...selected, deviceId: found[0].id }, signal())
  await lease.close()

  validatePlatformConfig({ helperPath: exe })
  validatePlatformConfig({ helperPath: '/usr/local/bin/pocket-use-mac' })
  for (const bad of [
    '\\\\server\\share\\pocket-use-win.exe',
    'C:\\Tools\\pocket-use-win.bat',
    'C:\\Tools\\pocket-use-win.exe:ads',
    'relative\\pocket-use-win.exe',
  ]) {
    assert.throws(() => validatePlatformConfig({ helperPath: bad }))
  }
})

test('binary-resolver prefers bundled npm platform packages and falls back to user install paths', () => {
  const root = resolve('/fake')
  const winPkgBin = join(root, 'node_modules', '@raydiodroid', 'pocket-use-win32-x64', 'bin', 'pocket-use-win.exe')
  const macPkgBin = join(root, 'node_modules', '@raydiodroid', 'pocket-use-darwin-arm64', 'bin', 'pocket-use-mac')
  assert.equal(
    resolveBundledBinary({
      platform: 'win32',
      arch: 'x64',
      startDir: join(root, 'node_modules', 'dsh-pocket-use', 'native'),
      isFile: p => p === winPkgBin,
    }),
    winPkgBin,
  )
  assert.equal(
    resolveBundledBinary({
      platform: 'darwin',
      arch: 'arm64',
      startDir: join(root, 'node_modules', 'dsh-pocket-use', 'native'),
      isFile: p => p === macPkgBin,
    }),
    macPkgBin,
  )
  assert.equal(
    resolveDefaultHelper({
      platform: 'win32',
      arch: 'x64',
      startDir: join(root, 'dsh-pocket-use', 'native'),
      env: { LOCALAPPDATA: 'C:\\Profiles\\sample\\AppData\\Local' },
      isFile: () => false,
    }),
    join('C:\\Profiles\\sample\\AppData\\Local', 'PocketUse', 'bin', 'pocket-use-win.exe'),
  )
  assert.equal(
    resolveDefaultHelper({
      platform: 'darwin',
      arch: 'arm64',
      startDir: join(root, 'dsh-pocket-use', 'native'),
      home: '/fixtures/sample',
      isFile: () => false,
    }),
    join('/fixtures/sample', '.local', 'share', 'pocket-use', 'bin', 'pocket-use-mac'),
  )
})
