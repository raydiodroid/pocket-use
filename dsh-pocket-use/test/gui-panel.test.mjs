import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPocketHost } from '../lib/host.js'
import { createPocketConsole } from '../lib/console.js'
import { fakeSavedWifiStore } from './fixtures/saved-wifi.mjs'
import { createPocketPanel } from '../lib/ui-server.js'
import { StartupError } from '../lib/startup-diagnostics.js'
import { loopbackHandler } from '../web/loopback.mjs'

const origin='http://127.0.0.1:31000', prefix='/p/'+'a'.repeat(64)+'/'
const target='00000000-0000-4000-8000-000000000005'
const sec={ssid:'transient-fixture-ssid',password:'假'.repeat(70)}
const headers={Origin:origin,'Content-Type':'application/json','X-Pocket-Use-Action':'1'}
const get=(panel,route)=>panel.handleLoopback(new Request(origin+'/api/'+route))
const post=(panel,route,payload)=>panel.handleLoopback(new Request(origin+'/api/'+route,
  {method:'POST',headers,body:JSON.stringify(payload)}))
const setup=(generation,overrides={})=>({generation,deviceId:target,localAddress:'192.168.2.1',
  ...sec,controlRoute:'ble',resolution:'720p',requireNewPairing:true,...overrides})
const sideEffects=()=>({scan:0,start:0,stop:0})
const basicBridge={bridgeReady:true,cameraAp:false,wifiPicker:false,wifiAutoSwitch:false,
  wifiLookup:false,wifiStore:false,debugAccess:false,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false}
const fullBridge={bridgeReady:true,cameraAp:true,wifiPicker:true,wifiAutoSwitch:true,
  wifiLookup:true,wifiStore:true,debugAccess:true,sdReadOnly:true,usbRndis:true,usbWebcam:true,webcamTelemetry:true}
function controller(count,patch={}) {
  return {capabilities:fullBridge,async interfaces(){return [{name:'en0',address:'172.20.10.2'}]},
    async scan(){count.scan++;return [{id:target,name:'Pocket 3',rssi:-43}]},
    async connect(){count.start++},async stop(){count.stop++},...patch}
}
const readEvent=async reader=>{
  const {value,done}=await reader.read()
  assert.equal(done,false)
  return JSON.parse(new TextDecoder().decode(value).match(/^data: (.*)$/m)[1])
}

test('loading wizard and SSE never scans; only a current click-selected candidate can pair',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  let received
  p.bindConnection(controller(calls,{async connect(input){calls.start++;received={...input}}}))
  t.after(()=>p.close())
  const html=await (await p.handle(new Request(origin+'/'))).text()
  assert.match(html,/<details[^>]+id="wizard"[^>]+open/);assert.match(html,/type="password"/)
  assert.match(html,/type="checkbox" id="require-new-pairing"/)
  assert.match(html,/id="maximum-delay"[^>]*value="600"/)
  const sse=await get(p,'events'),reader=sse.body.getReader()
  const initial=await readEvent(reader)
  assert.deepEqual(initial.connection,{available:true,capabilities:fullBridge,stage:'idle',generation:0,scanGeneration:0})
  assert.deepEqual(await (await get(p,'interfaces')).json(),[{name:'en0',address:'172.20.10.2'}])
  assert.deepEqual(calls,sideEffects())
  assert.equal((await get(p,'scan')).status,405)
  assert.equal((await post(p,'connect',setup(0))).status,400)
  assert.ok(!(await (await post(p,'connect',setup(0))).text()).includes(sec.ssid))
  const scanned=await (await post(p,'scan',{generation:0})).json()
  assert.deepEqual(scanned.candidates,[{id:target,name:'Pocket 3',rssi:-43}])
  assert.equal((await post(p,'connect',setup(scanned.generation,{publisher:'8.8.8.8'}))).status,400)
  assert.equal((await post(p,'connect',setup(scanned.generation,{maximumDelayMs:-1}))).status,400)
  assert.equal((await post(p,'connect',setup(scanned.generation,{maximumDelayMs:370}))).status,204)
  assert.equal(received.maximumDelayMs,370);assert.equal(received.ssid,sec.ssid);assert.equal(received.password,sec.password)
  assert.equal(calls.start,1)
  assert.equal((await post(p,'connect',setup(scanned.generation))).status,409)
  const frames=[]
  do {frames.push(await readEvent(reader))}while(frames.at(-1).connection.stage!=='connected')
  const state=await (await get(p,'state')).text()
  for(const secret of Object.values(sec)){
    for(const text of [JSON.stringify(frames),state,JSON.stringify(p.snapshot())]) assert.ok(!text.includes(secret))
  }
  const pose={yawDeg:4,pitchDeg:-2,rollDeg:1,blocked:false,limit:true}
  p.telemetry({dbfs:-24.5,attitude:{...pose,unused:sec.ssid}})
  assert.deepEqual((await readEvent(reader)).telemetry,{dbfs:-24.5,attitude:pose})
  assert.equal((await post(p,'stop',{})).status,204)
  assert.deepEqual((await (await get(p,'state')).json()).telemetry,{dbfs:null,attitude:null})
  await reader.cancel()
})

test('controller failures cannot reflect SSID/password in state, SSE, response or console',async t=>{
  const p=createPocketPanel(), calls=sideEffects(), logs=[]
  for(const level of ['log','warn','error','debug']) t.mock.method(console,level,(...parts)=>logs.push(...parts))
  p.bindConnection(controller(calls,{async connect(){throw Error(sec.ssid+' / '+sec.password)}}))
  t.after(()=>p.close())
  const reader=(await get(p,'events')).body.getReader()
  await readEvent(reader)
  const scan=await (await post(p,'scan',{generation:0})).json()
  const res=await post(p,'connect',setup(scan.generation))
  assert.equal(res.status,503)
  let snapshot
  do {
    snapshot=await readEvent(reader)
    for(const value of Object.values(sec)) assert.ok(!JSON.stringify(snapshot).includes(value))
  }while(snapshot.connection.stage!=='error')
  const fault=await res.json()
  assert.deepEqual(Object.keys(fault).sort(),['code','message','stage'])
  assert.equal(fault.code,'START_FAILED');assert.equal(fault.stage,'startup')
  assert.deepEqual(fault,snapshot.connection.error)
  for(const value of Object.values(sec)) assert.ok(!JSON.stringify(fault).includes(value))
  assert.deepEqual(logs,[])
  await reader.cancel()
})

test('validated credentials leave the parsed HTTP object before waiting and leave the controller input on completion',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  let parsed, input, resume, started
  const parse=JSON.parse
  t.mock.method(JSON,'parse',function(...args){
    const result=parse(...args)
    if (result?.password===sec.password) parsed=result
    return result
  })
  const ready=new Promise(resolve=>{started=resolve})
  p.bindConnection(controller(calls,{async connect(values){
    input=values;started()
    await new Promise(resolve=>{resume=resolve})
  }}));t.after(()=>p.close())
  const scan=await (await post(p,'scan',{generation:0})).json()
  const pending=post(p,'connect',setup(scan.generation))
  await ready
  assert.equal(parsed.ssid,'');assert.equal(parsed.password,'')
  assert.equal(input.ssid,sec.ssid);assert.equal(input.password,sec.password)
  resume();assert.equal((await pending).status,204)
  assert.equal(input.ssid,'');assert.equal(input.password,'')
})

test('a stage failure reaches the local JSON and SSE, clears on the next operation, and survives stale requests',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  const events=[]
  const off=p.onConnectionEvent((stage,error)=>{
    events.push({stage,error})
    if (error) error.message=sec.password
  })
  p.bindConnection(controller(calls,{async connect(){p.setProgress('error');throw new StartupError('BLE_NOTIFY_FAILED')}}))
  t.after(()=>p.close())
  const first=await (await post(p,'scan',{generation:0})).json()
  const failed=await post(p,'connect',setup(first.generation))
  const fault=await failed.json()
  assert.equal(failed.status,503);assert.equal(fault.code,'BLE_NOTIFY_FAILED')
  assert.equal(fault.stage,'gatt');assert.match(fault.message,/FFF4/)
  assert.deepEqual(events.map(e=>e.stage),['scanning','idle','connecting','error'])
  assert.ok(!fault.message.includes(sec.password));off()
  const reader=(await get(p,'events')).body.getReader()
  const state=await readEvent(reader)
  assert.deepEqual(state.connection.error,fault);await reader.cancel()
  assert.equal((await (await p.handle(new Request(origin+'/api/state'))).json()).connection.error,undefined)
  assert.equal((await post(p,'connect',setup(first.generation))).status,409)
  assert.deepEqual((await (await get(p,'state')).json()).connection.error,fault)
  const next=await (await post(p,'scan',{generation:state.connection.generation})).json()
  assert.equal((await (await get(p,'state')).json()).connection.error,undefined)
  const invalid=await post(p,'connect',setup(next.generation,{localAddress:'invalid'}))
  assert.equal(invalid.status,400);assert.equal((await invalid.json()).code,'FORM_INVALID')
  await post(p,'stop',{})
  assert.equal((await (await get(p,'state')).json()).connection.error,undefined)
})

test('urgent GUI stop invalidates in-flight connect confirmation and stale clicks',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  let release, started
  const ready=new Promise(resolve=>{started=resolve})
  p.bindConnection(controller(calls,{connect(){
    started()
    return new Promise(resolve=>{release=resolve})
  }}))
  t.after(()=>p.close())
  const scan=await (await post(p,'scan',{generation:0})).json()
  const start=post(p,'connect',setup(scan.generation))
  await ready;p.setProgress('pairing')
  assert.equal((await (await get(p,'state')).json()).connection.stage,'pairing')
  assert.equal((await post(p,'action',{action:'emergencyStop',epoch:0})).status,204)
  assert.equal(calls.stop,1)
  release();p.setProgress('connected')
  assert.equal((await start).status,409)
  assert.equal((await (await get(p,'state')).json()).connection.stage,'idle')
  assert.equal((await post(p,'connect',setup(scan.generation))).status,409)
})

test('scan cohort survives form errors, failed attempts and stop, while superseded completions stay inert',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  let rejectFirst,entered
  const firstStarted=new Promise(resolve=>{entered=resolve})
  p.bindConnection(controller(calls,{async connect(){
    calls.start++
    if(calls.start===1) {
      entered()
      await new Promise((_,reject)=>{rejectFirst=reject})
    }
    if(calls.start===2) throw new StartupError('WIFI_JOIN')
  }}));t.after(()=>p.close())
  const state=async()=>(await (await get(p,'state')).json()).connection
  const {scanGeneration}=await (await post(p,'scan',{generation:0})).json()
  const attempt=async(extra={})=>post(p,'connect',setup((await state()).generation,{scanGeneration,...extra}))
  assert.equal((await attempt({localAddress:'0'})).status,400)
  const first=attempt()
  await firstStarted;await post(p,'stop',{})
  assert.equal((await attempt()).status,503)
  rejectFirst(Error('ignored stale fixture error'))
  assert.equal((await first).status,409)
  assert.equal((await state()).error.code,'WIFI_JOIN')
  await post(p,'stop',{})
  assert.equal((await state()).scanGeneration,scanGeneration)
  assert.equal((await attempt({resolution:'480p',localAddress:'192.168.3.4'})).status,204)
  assert.equal(calls.scan,1);assert.equal(calls.start,3)
  await post(p,'stop',{})
  const next=await (await post(p,'scan',{generation:(await state()).generation})).json()
  assert.notEqual(next.scanGeneration,scanGeneration)
  assert.equal((await attempt()).status,409)
})

async function http(handler,route,{originHeader=origin,host=origin.slice(7),method='POST',body='{}'}={}) {
  const req=Readable.from(method==='POST'?[Buffer.from(body)]:[])
  Object.assign(req,{url:route,method,headers:{host,origin:originHeader,'content-type':'application/json','x-pocket-use-action':'1'}})
  const res=Object.assign(new EventEmitter(),{status:0,chunks:[],
    writeHead(status){this.status=status},write(chunk){this.chunks.push(Buffer.from(chunk));return true},end(){}})
  await handler(req,res)
  return {status:res.status,body:Buffer.concat(res.chunks).toString()}
}

test('connection routes require private prefix, matching Host/Origin and a bounded JSON POST',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  p.bindConnection(controller(calls));t.after(()=>p.close())
  const adapter=loopbackHandler(p.handleLoopback,()=>origin,prefix)
  const scan=prefix+'api/scan'
  assert.equal((await http(adapter,'/api/scan')).status,404)
  assert.equal((await http(adapter,scan,{host:'elsewhere.invalid'})).status,404)
  assert.equal((await http(adapter,scan,{originHeader:''})).status,403)
  assert.equal((await http(adapter,scan,{originHeader:'https://unrelated.invalid'})).status,403)
  assert.equal((await http(adapter,scan,{method:'GET'})).status,405)
  assert.equal((await http(adapter,scan,{body:'x'.repeat(257)})).status,413)
  assert.equal((await http(adapter,prefix+'api/connect',{body:'x'.repeat(2049)})).status,413)
  assert.deepEqual(calls,sideEffects())
  const untrusted=await p.handle(new Request(origin+'/api/scan',{method:'POST',headers,body:'{"generation":0}'}))
  assert.equal(untrusted.status,403)
  const picked=await http(adapter,scan,{body:JSON.stringify({generation:0})})
  assert.equal(picked.status,200)
  const large=JSON.stringify(setup(JSON.parse(picked.body).generation))
  assert.ok(Buffer.byteLength(large)>256)
  assert.equal((await http(adapter,prefix+'api/connect',{body:large})).status,204)
  assert.equal(calls.start,1)
})

test('Wi-Fi picker exposes only names through the exact private GET and never includes them in state or SSE',async t=>{
  const p=createPocketPanel(), calls=sideEffects()
  let reads=0
  p.bindConnection(controller(calls,{async wifiNetworks(){
    reads++
    return {networks:[{ssid:sec.ssid,current:true,saved:true,password:sec.password},{ssid:'<redacted>',current:false,saved:true},
      {ssid:sec.ssid,current:false,saved:true},...Array.from({length:100},(_,i)=>({ssid:'mock-'+i,current:false,saved:true}))],
      security:'wpa3',currentHidden:false,ignored:sec.password}
  }}))
  t.after(()=>p.close())
  const route='api/wifi-networks', path=prefix+route, adapter=loopbackHandler(p.handleLoopback,()=>origin,prefix)
  assert.equal((await http(adapter,'/'+route,{method:'GET'})).status,404)
  assert.equal((await http(adapter,path,{method:'GET',host:'wrong'})).status,404)
  assert.equal((await http(adapter,path,{method:'GET',originHeader:'https://invalid.example'})).status,403)
  assert.equal((await http(adapter,path+'?x',{method:'GET'})).status,403)
  assert.equal((await http(adapter,path)).status,405)
  assert.equal((await p.handle(new Request(origin+'/'+route))).status,403)
  assert.equal(reads,0)
  const res=await get(p,'wifi-networks'),rows=await res.json()
  assert.equal(res.headers.get('X-Pocket-Use-Wifi-Security'),'wpa3')
  assert.equal(res.headers.get('X-Pocket-Use-Wifi-Current-Hidden'),'0')
  assert.ok(!JSON.stringify([...res.headers]).includes(sec.password))
  assert.equal(res.headers.get('cache-control'),'no-store');assert.equal(rows.length,64)
  assert.deepEqual(rows[0],{ssid:sec.ssid,current:true,saved:true})
  assert.ok(!JSON.stringify(rows).includes(sec.password))
  const reader=(await get(p,'events')).body.getReader()
  for(const text of [await (await get(p,'state')).text(),JSON.stringify(await readEvent(reader))]) {
    for(const secret of Object.values(sec)) assert.ok(!text.includes(secret))
  }
  await reader.cancel();assert.equal(reads,1);assert.deepEqual(calls,sideEffects())
})

test('USB wizard selects an attached interface, bypasses discovery and submits no wireless settings', async t=>{
  const panel=createPocketPanel(), count=sideEffects(), localAddress='192.168.42.3'
  t.after(()=>panel.close())
  const usbInterfaces=()=>[{name:'wired',address:localAddress}]
  let received
  panel.bindConnection(controller(count,{
    capabilities:{...basicBridge,usbRndis:true},usbInterfaces,
    async interfaces(){return [{name:'wifi',address:'10.0.0.2'},...usbInterfaces()]},
    async connect(data){received={...data};count.start++},
  }))
  const {byId,requests,html,refresh}=await openWizard(panel)
  assert.match(html,/2ca3:0020/)
  assert.equal(byId('usb-mode-option').hidden,false)
  assert.equal(byId('ap-mode-option').hidden,true)
  byId('ssid').value=sec.ssid
  byId('wifi-password').value=sec.password
  byId('require-new-pairing').checked=true
  byId('stream-copy2sd').checked=true
  byId('publisher').value='10.0.0.3'
  byId('network-mode').value='usb_rndis'
  byId('network-mode').fire('change')
  await new Promise(r=>setImmediate(r))
  assert.equal(byId('ble-selection').hidden,true)
  assert.equal(byId('sta-wifi-fields').hidden,true)
  assert.equal(byId('usb-mode-hint').hidden,false)
  assert.equal(byId('local-address').value,localAddress)
  assert.equal(byId('pair').disabled,false)
  await byId('connection-form').fire('submit')
  await refresh()
  assert.deepEqual(received,{deviceId:'usb_rndis',localAddress,networkMode:'usb_rndis',controlRoute:'sta',
    ssid:'',password:'',resolution:'480p',requireNewPairing:false})
  assert.equal(count.start,1)
  assert.equal(count.scan,0)
  assert.ok(!requests.includes('api/scan') && !requests.includes('api/wifi-networks'))
  assert.equal(byId('stream-stop').textContent,'断开直连')
})

test('Webcam wizard sends only the selected profile, exposes reported controls and never requests BLE',async t=>{
  const panel=createPocketPanel(), count=sideEffects()
  t.after(()=>panel.close())
  let received, command
  const updateControls=controls=>panel.display.update({
    privacyPaused:false,activeInputs:[],networkMode:'usb_webcam',ble:'disconnected',rtmp:'stopped',
    previewId:'one',previewVisible:true,webcam:{width:1920,height:1080,fps:25,audio:true,controls},
  })
  panel.bindConnection(controller(count,{
    capabilities:{...basicBridge,usbWebcam:true},
    async connect(input){
      received={...input}
      panel.display.onAction(()=>{})
      updateControls(['panTilt'])
      panel.bindDeviceControl(async req=>{command=req;return {applied:['webcam=panTilt'],status:{}}})
    },
  }))
  const {byId,requests,html,refresh}=await openWizard(panel)
  assert.match(html,/2ca3:0023/)
  assert.equal(byId('webcam-option').hidden,false)
  byId('network-mode').value='usb_webcam'
  byId('ssid').value=sec.ssid
  byId('wifi-password').value=sec.password
  byId('local-address').value='192.168.42.3'
  byId('network-mode').fire('change')
  for(const id of ['ble-selection','sta-wifi-fields','local-address-field','usb-refresh-row','stream-quality'])
    assert.equal(byId(id).hidden,true,id)
  assert.equal(byId('webcam-fields').hidden,false)
  assert.equal(byId('pair').disabled,false)
  byId('webcam-resolution').value='1080p'
  byId('webcam-fps').value='25'
  byId('webcam-audio').checked=true
  await byId('connection-form').fire('submit')
  await refresh()
  assert.deepEqual(received,{deviceId:'usb_webcam',localAddress:'',networkMode:'usb_webcam',controlRoute:'uvc',
    ssid:'',password:'',resolution:'1080p',fps:25,webcamAudio:true,requireNewPairing:false})
  assert.equal(count.scan,0)
  assert.ok(!requests.includes('api/scan') && !requests.includes('api/wifi-networks'))
  assert.equal(byId('webcam-block').hidden,false)
  assert.equal(byId('uvc-readback').hidden,true)
  assert.equal(byId('uvc-steering').hidden,true)
  assert.equal(byId('webcam-telemetry-row').hidden,true)
  assert.equal(byId('uvc-roll').hidden,true)
  assert.doesNotMatch(byId('webcam-summary').textContent,/横滚/)
  assert.equal(byId('camera-controls').hidden,true)
  assert.equal(byId('track-toggle').disabled,true)
  assert.equal(byId('privacy-toggle').disabled,false)
  assert.equal(byId('set-panTilt').disabled,false)
  byId('uvc-pan').value='10'
  byId('uvc-tilt').value='-3'
  await byId('set-panTilt').fire('click')
  assert.deepEqual(command,{scope:'webcam',input:{axis:'panTilt',pan:10,tilt:-3}})
  updateControls(['panTilt','roll'])
  await refresh()
  assert.equal(byId('uvc-roll').hidden,false)
  assert.match(byId('webcam-summary').textContent,/横滚可能改变俯仰/)
})

test('Webcam telemetry is opt-in, only submits an explicitly selected Pocket 3 and clears after use',async t=>{
  const panel=createPocketPanel(),calls=sideEffects(),submitted=[]
  t.after(()=>panel.close())
  panel.bindConnection(controller(calls,{capabilities:{...basicBridge,usbWebcam:true},
    async scan(){calls.scan++;return [{id:target,name:'Pocket 3',rssi:-43},{id:target.slice(0,-1)+'6',name:'Pocket 4',rssi:-32}]}}))
  const {byId,refresh,requests}=await openWizard({handle:panel.handle,handleLoopback:async req=>{
    const path=new URL(req.url).pathname
    if(path==='/api/connect'){
      submitted.push(await req.json())
      return new Response(null,{status:204})
    }
    const response=await panel.handleLoopback(req)
    if(path!=='/api/state') return response
    const state=await response.json()
    state.connection.capabilities.webcamTelemetry=true
    if(submitted.length) state.connection.stage='connected'
    return Response.json(state)
  }})
  const telemetry=byId('webcam-telemetry')
  const submit=()=>byId('connection-form').fire('submit')
  const mode=value=>{byId('network-mode').value=value;byId('network-mode').fire('change')}
  const toggle=checked=>{telemetry.checked=checked;telemetry.fire('change')}
  mode('usb_webcam')
  byId('webcam-resolution').value='720p'
  byId('webcam-fps').value='30'
  assert.equal(telemetry.checked,false)
  assert.equal(byId('webcam-telemetry-row').hidden,false)
  assert.equal(byId('pair').disabled,false)
  assert.equal(byId('scan').disabled,true)
  toggle(true)
  assert.equal(calls.scan,0)
  assert.equal(byId('ble-selection').hidden,false)
  assert.equal(byId('pair').disabled,true)
  assert.equal(byId('scan').disabled,false)
  const choose=async()=>{
    await byId('scan').fire('click')
    await refresh()
    const candidates=byId('candidates').children
    assert.equal(candidates.length,1)
    const radio=candidates[0].children[0]
    assert.equal(radio.checked,false)
    assert.equal(byId('pair').disabled,true)
    await submit()
    assert.equal(submitted.length,0)
    radio.checked=true
    radio.fire('change')
    assert.equal(byId('pair').disabled,false)
  }
  await choose()
  toggle(false)
  assert.equal(byId('candidates').children.length,0)
  assert.equal(byId('ble-selection').hidden,true)
  toggle(true)
  assert.equal(byId('pair').disabled,true)
  await choose()
  await submit()
  await refresh()
  assert.deepEqual(submitted,[{generation:2,networkMode:'usb_webcam',webcamDeviceId:target,
    resolution:'720p',fps:30,webcamAudio:false}])
  assert.equal(telemetry.checked,false)
  assert.equal(byId('candidates').children.length,0)
  assert.ok(!requests.includes('api/wifi-networks'))
})

async function webcamWizard(t) {
  const panel=createPocketPanel(), sent=[], timers=new Map(), events={}
  t.after(()=>panel.close())
  panel.display.onAction(()=>{})
  panel.bindConnection(controller(sideEffects()))
  const state=await (await get(panel,'state')).json()
  state.connection.stage='connected'
  Object.assign(state.view,{networkMode:'usb_webcam',rtmp:'stopped',previewVisible:true,
    webcam:{width:1280,height:720,fps:30,audio:false,controls:['panTilt','roll','zoom'],readback:true},
    webcamState:{presets:{}}})
  let now=0, id=0
  const result={webcamMatch:true,notes:['读回一致']}
  const ui=await openWizard({handle:panel.handle,handleLoopback:async req=>{
    const path=new URL(req.url).pathname
    if(path==='/api/state') return Response.json(state)
    if(path==='/api/device-control'){
      const command=await req.json()
      assert.equal(command.scope,'webcam')
      assert.equal(command.epoch,state.epoch)
      sent.push(command.input)
      await result.delay
      return Response.json({webcamMatch:result.webcamMatch,notes:result.notes},{status:result.status??200})
    }
    return panel.handleLoopback(req)
  }},{
    performance:{now:()=>now},window:{addEventListener(k,fn){events[k]=fn}},
    setTimeout(fn,ms){timers.set(++id,{fn,at:now+ms});return id},clearTimeout(key){timers.delete(key)},
  })
  const tick=async ms=>{
    now+=ms
    for(const [key,task] of timers)if(task.at<=now){timers.delete(key);task.fn()}
    await new Promise(resolve=>setImmediate(resolve))
  }
  return {...ui,state,sent,result,events,tick,timers,update(){state.revision++;return ui.refresh()}}
}

test('Webcam telemetry hides stale values during loss, mismatch, privacy and remote access',async t=>{
  const {byId,state,update}=await webcamWizard(t)
  state.connection.capabilities.webcamTelemetry=false
  const output=byId('webcam-telemetry-status')
  const data=state.view.webcamTelemetry={state:'live',yawDeg:0,pitchDeg:-8.8,rollDeg:1,batteryPercent:39,charging:true}
  await update()
  assert.equal(output.hidden,true)
  state.connection.capabilities.webcamTelemetry=true
  await update()
  assert.equal(output.hidden,false)
  assert.match(output.textContent,/航向 0\.0°.*俯仰 -8\.8°.*横滚 1\.0°.*39%.*充电中.*不能确认 USB 动作/)
  for(const [status,text] of [['waiting','等待读数'],['lost','连接已中断'],['mismatch','姿态不匹配']]){
    data.state=status
    await update()
    assert.ok(output.textContent.includes(text))
    assert.doesNotMatch(output.textContent,/39%|俯仰|充电中/)
    assert.equal(byId('set-panTilt').disabled,false)
    assert.equal(byId('duml-block').hidden,true)
    assert.equal(byId('camera-controls').hidden,true)
  }
  data.state='live'
  state.view.privacyPaused=true
  await update()
  assert.equal(output.hidden,true)
  assert.equal(output.textContent,'')
  state.view.privacyPaused=false
  state.audience='paired'
  await update()
  assert.equal(output.hidden,true)
  assert.equal(output.textContent,'')
  assert.equal(byId('webcam-telemetry-row').hidden,true)
})

test('Webcam readback, center, zoom reset and session slots are scoped to reported controls',async t=>{
  const {byId,state,update,sent}=await webcamWizard(t)
  const click=id=>byId(id).fire('click')
  assert.equal(byId('uvc-steering').hidden,false)
  assert.equal(byId('uvc-preset-goto').disabled,true)
  assert.match(byId('uvc-position').textContent,/尚无读数/)
  await click('uvc-read')
  state.view.webcamState.position={pan:0,tilt:-8.8,roll:1,zoom:104,atMs:10}
  await update()
  assert.equal(byId('webcam-status').textContent,'读回一致')
  assert.match(byId('uvc-position').textContent,/上次读取.*水平 0°.*俯仰 -8\.8°.*横滚 1°.*1\.04×/)
  await click('uvc-center')
  await click('uvc-zoom-reset')
  byId('uvc-preset-slot').value='C'
  byId('uvc-preset-slot').fire('change')
  await click('uvc-preset-save')
  state.view.webcamState.presets.C={pan:0,tilt:-9}
  await update()
  assert.match(byId('uvc-preset-info').textContent,/C.*俯仰 -9°/)
  await click('uvc-preset-goto')
  await click('uvc-preset-clear')
  assert.deepEqual(sent,[{axis:'read'},{axis:'panTilt',pan:0,tilt:0},{axis:'zoom',value:100},
    ...['save','goto','clear'].map(action=>({axis:'preset',action,slot:'C'}))])
  state.view.privacyPaused=true
  await update()
  for(const id of ['uvc-read','uvc-center','uvc-preset-save','uvc-preset-goto','uvc-preset-clear','uvc-zoom-reset']){
    assert.equal(byId(id).disabled,true)
    await click(id)
  }
  assert.match(byId('uvc-position').textContent,/尚无读数/)
  assert.equal(sent.length,6)
  state.view.privacyPaused=false
  state.view.webcam.controls=['zoom']
  state.view.webcamState={presets:{},position:{zoom:200,atMs:20}}
  await update()
  assert.equal(byId('uvc-steering').hidden,true)
  assert.equal(byId('uvc-read').disabled,false)
  assert.doesNotMatch(byId('uvc-position').textContent,/水平|俯仰|横滚/)
})

test('Webcam holds serialize steps and stop on release, blur, mismatch, errors and generation changes',async t=>{
  const {byId,tick,state,update,sent,result,events,timers}=await webcamWizard(t)
  const key=byId('uvc-pan-plus')
  key.setPointerCapture=()=>{}
  const down=()=>key.fire('pointerdown',{pointerId:7,button:0})
  await down()
  await tick(399)
  assert.deepEqual(sent,[{axis:'step',pan:2,tilt:0}])
  key.fire('pointerup',{pointerId:9})
  await tick(1)
  key.fire('pointerup',{pointerId:7})
  key.fire('click',{detail:1})
  await tick(500)
  assert.equal(sent.length,2)
  const delayed=Promise.withResolvers()
  result.delay=delayed.promise
  const pending=down()
  await tick(600)
  assert.equal(sent.length,3)
  key.fire('lostpointercapture',{pointerId:7})
  delayed.resolve()
  await pending
  await tick(500)
  assert.equal(sent.length,3)
  result.webcamMatch=false
  result.notes=['读数有偏差']
  await down()
  assert.equal(byId('webcam-status').textContent,'读数有偏差')
  await tick(500)
  assert.equal(sent.length,4)
  result.webcamMatch=true
  result.status=503
  await down()
  await tick(500)
  assert.equal(sent.length,5)
  result.status=200
  for(const cancel of [
    ()=>events.blur(),
    ()=>key.fire('pointercancel',{pointerId:7}),
    async()=>{state.previewGeneration++;await update()},
    async()=>{state.epoch++;await update()},
    async()=>{state.view.privacyPaused=true;await update()},
  ]){
    const before=sent.length
    await down()
    await cancel()
    await tick(500)
    assert.equal(sent.length,before+1)
    assert.equal(timers.size,0)
  }
})

test('Webcam joystick uses signed bounded steps and enforces both duration and count limits',async t=>{
  const {byId,sent,tick,timers}=await webcamWizard(t)
  const pad=byId('uvc-joystick')
  pad.getBoundingClientRect=()=>({width:140,height:140,left:0,top:0})
  pad.setPointerCapture=()=>{}
  const fire=(ev,x,y)=>pad.fire(ev,{pointerId:9,clientX:x,clientY:y,button:0})
  byId('uvc-step-size').value='5'
  fire('pointerdown',70,70)
  assert.equal(sent.length,0)
  await fire('pointermove',120,20)
  assert.deepEqual(sent,[{axis:'step',pan:4,tilt:4}])
  await fire('pointermove',0,70)
  for(let i=0;i<10;i++)await tick(400)
  assert.equal(sent.length,8)
  assert.deepEqual(sent.at(-1),{axis:'step',pan:-5,tilt:0})
  assert.equal(timers.size,0)
  await fire('pointerdown',70,120)
  await tick(4001)
  assert.equal(sent.length,9)
  assert.equal(timers.size,0)
})

test('Webcam unifies header pills, stage status, attitude strip and cockpit sliders/pills/presets',async t=>{
  const {byId,state,update,sent}=await webcamWizard(t)
  // Header hides irrelevant STA/BLE pills when no BLE telemetry is active
  assert.equal(byId('pill-sta').hidden,true)
  assert.equal(byId('pill-ble').hidden,true)
  assert.equal(byId('device-model').textContent,'USB Webcam')
  assert.equal(byId('track-toggle').hidden,true)
  // Stage meta shows clean USB mode & format, hiding empty battery/temperature chips
  assert.equal(byId('gimbal-mode').textContent,'USB · UVC')
  assert.equal(byId('camera-state').textContent,'720p · 30fps')
  assert.equal(byId('battery-chip').hidden,true)
  assert.equal(byId('temperature-chip').hidden,true)

  // Empty preset slots are hidden until saved; quick-save picks first free slot
  assert.equal(byId('uvc-preset-empty').hidden,false)
  assert.equal(byId('uvc-preset-btn-A').hidden,true)
  assert.equal(byId('uvc-preset-btn-C').hidden,true)

  // UVC readback populates unified attitude strip, sliders and zoom/roll pills
  state.view.webcamState.position={pan:12,tilt:-9,roll:15,zoom:200,atMs:100}
  state.view.webcamState.presets.C={pan:12,tilt:-9}
  await update()
  assert.equal(byId('uvc-preset-empty').hidden,true)
  assert.equal(byId('uvc-preset-btn-A').hidden,true)
  assert.equal(byId('uvc-preset-btn-C').hidden,false)
  assert.equal(byId('yaw').textContent,'12.0°')
  assert.equal(byId('pitch').textContent,'-9.0°')
  assert.equal(byId('roll').textContent,'15.0°')
  assert.equal(byId('uvc-pan-slider').value,'12')
  assert.equal(byId('uvc-tilt-slider').value,'-9')
  assert.equal(byId('uvc-zoom-slider').value,'200')
  assert.equal(byId('uvc-zoom-200').getAttribute('aria-pressed'),'true')
  assert.equal(byId('uvc-roll-p15').getAttribute('aria-pressed'),'true')
  assert.equal(byId('uvc-preset-btn-C').disabled,false)
  assert.equal(byId('uvc-preset-btn-C').textContent,'C · 12°/-9°')

  // Quick-save picks first free slot (A, since only C is occupied)
  await byId('uvc-preset-quick-save').fire('click')
  assert.deepEqual(sent.splice(0),[{axis:'preset',action:'save',slot:'A'}])

  // Live BLE read-only telemetry upgrades BLE pill, battery chip and attitude strip
  state.connection.capabilities.webcamTelemetry=true
  state.view.webcamTelemetry={state:'live',yawDeg:-2.5,pitchDeg:-7.7,rollDeg:0.2,batteryPercent:88,charging:true}
  await update()
  assert.equal(byId('pill-ble').hidden,false)
  assert.equal(byId('ble').textContent,'遥测')
  assert.equal(byId('battery-chip').hidden,false)
  assert.equal(byId('battery').textContent,'⚡ 88%')
  assert.equal(byId('yaw').textContent,'-2.5°')
  assert.equal(byId('pitch').textContent,'-7.7°')

  // Step preset pills, 180 flip, roll zero, zoom pill, sliders, and one-click preset button
  await byId('uvc-step-5').fire('click')
  assert.equal(byId('uvc-step-size').value,'5')
  assert.equal(byId('uvc-step-5').getAttribute('aria-pressed'),'true')
  await byId('uvc-flip').fire('click')
  state.view.webcamState.position={pan:180,tilt:-9,roll:0,zoom:200,atMs:200}
  await update()
  await byId('uvc-flip').fire('click')
  await byId('uvc-roll-zero').fire('click')
  await byId('uvc-zoom-300').fire('click')
  byId('uvc-pan-slider').value='45'
  await byId('uvc-pan-slider').fire('change')
  byId('uvc-roll-slider').value='-10'
  await byId('uvc-roll-slider').fire('change')
  await byId('uvc-preset-btn-C').fire('click')

  assert.deepEqual(sent,[
    {axis:'panTilt',pan:180,tilt:-9},
    {axis:'panTilt',pan:0,tilt:-9},
    {axis:'roll',value:0},
    {axis:'zoom',value:300},
    {axis:'panTilt',pan:45,tilt:-9},
    {axis:'roll',value:-10},
    {axis:'preset',action:'goto',slot:'C'},
  ])
})

async function openWizard(panel, clock={}) {
  const {readFile}=await import('node:fs/promises'),{runInNewContext}=await import('node:vm')
  class Element {
    dataset={};children=[];attrs={};listeners=new Map();value='';hidden=false;checked=false;required=false
    addEventListener(name,fn){this.listeners.set(name,fn)}
    fire(name,properties={}){return this.listeners.get(name)?.({target:this,preventDefault(){},...properties})}
    focus(){this.focused=true}
    setAttribute(k,v){this.attrs[k]=v}
    getAttribute(k){return this.attrs[k]??null}
    removeAttribute(k){delete this.attrs[k]}
    append(...kids){this.children.push(...kids)}
    replaceChildren(){this.children=[]}
    querySelectorAll(){return []}
  }
  const nodes=new Map(),requests=[]
  const byId=id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id)}
  const document={getElementById:byId,querySelectorAll:()=>[],createElement:()=>new Element()}
  let onView,stream,dropNextConnect=false
  class EventSource {constructor(){stream=this} addEventListener(name,fn){if(name==='view')onView=fn}}
  async function fetch(path,init={}) {
    requests.push(path)
    if(path==='api/connect' && dropNextConnect) {
      dropNextConnect=false
      throw Error('simulated lost POST')
    }
    return panel.handleLoopback(new Request(origin+'/'+path,{...init,headers:{...init.headers,Origin:origin}}))
  }
  async function refresh(){onView({data:await (await get(panel,'state')).text()})}
  const html=await (await panel.handle(new Request(origin+'/'))).text()
  const rememberInput = html.match(/<input\b[^>]*\bid="remember-wifi"[^>]*>/)[0]
  byId('remember-wifi').checked = /\schecked(?:\s|=|>)/i.test(rememberInput)
  const action=html.match(/<span id="iphone-hotspot-action">([^<]+)<\/span>/)?.[1]
  byId('iphone-hotspot-action').textContent=action
  byId('wifi-hint').textContent=html.match(/<p id="wifi-hint"[^>]*>([^<]+)<\/p>/)?.[1]
  byId('wizard').querySelectorAll=()=>[byId('use-keychain-password'),byId('wifi-password')]
  const code=await readFile(new URL('../web/panel.mjs',import.meta.url),'utf8')
  // Only this in-memory DOM and HTTP transport are exposed. The page has no storage or console.
  runInNewContext(code,{document,fetch,EventSource,AbortSignal,AbortController,...clock})
  await refresh();await new Promise(r=>setImmediate(r))
  return {byId,html,action,refresh,requests,stream,dropConnect(){dropNextConnect=true}}
}

for(const wifiPicker of [false,true]) test(`Wi-Fi storage ${wifiPicker?'with':'without'} a picker requires consent and cannot reuse cleared credentials`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-use-wifi-'))
  const store = fakeSavedWifiStore(dir)
  const host = createPocketHost({})
  const connections = []
  const ssid = 'Fixture Hotspot', password = 'synthetic-only-password'
  host.startOnBridge = async device => { connections.push([device.ssid, device.password]) }
  const consolePanel = await createPocketConsole(host, { sessionId: 'wifi-consent-test', localConsole: true }, {
    capabilities: {...basicBridge, wifiPicker, wifiStore:true},
    defaultHelper: () => '/synthetic/helper',
    interfaces: () => [{ name: 'bridge100', address: '172.20.10.1' }],
    wifiNetworks: async () => ({ networks: [], keychainAvailable: false, autoWifiAvailable: false }),
    discover: async () => [{ id: target, name: 'Pocket 3', rssi: -43 }],
    launch: async () => ({ bridge: {}, async close() {} }),
    listen: async () => ({ url: origin + prefix, async close() {} }),
    createSavedWifiStore: () => store,
  })
  t.after(async () => { await consolePanel.close(); await host.dispose(); await rm(dir, { recursive: true }) })
  const firstPage = await openWizard(host.panel)
  assert.equal(firstPage.requests.includes('api/wifi-networks'),wifiPicker)
  assert.equal(firstPage.byId('wifi-picker-row').hidden,!wifiPicker)
  assert.equal(firstPage.byId('saved-wifi-row').hidden,false)
  assert.equal(firstPage.byId('remember-wifi').disabled,false)
  assert.equal(firstPage.byId('clear-saved-wifi').disabled,true)
  assert.match(firstPage.byId('saved-wifi-status').textContent,/仅保留最近一次.*重新请求密码授权.*始终允许/s)
  assert.equal(firstPage.byId('wifi-lookup-row').hidden,true)
  const remember = firstPage.byId('remember-wifi')
  assert.equal(remember.checked, false)
  async function submit({ byId, refresh }, network, pass) {
    await byId('scan').fire('click')
    await refresh()
    const radio = byId('candidates').children[0].children[0]
    radio.checked = true
    radio.fire('change')
    byId('ssid').value = network
    byId('ssid').fire('input')
    byId('wifi-password').value = pass
    byId('resolution').value = '720p'
    byId('control-route').value = 'sta'
    await byId('connection-form').fire('submit')
    await refresh()
    await byId('stream-stop').fire('click')
    await refresh()
  }
  await submit(firstPage, ssid, password)
  assert.deepEqual(connections, [[ssid, password]])
  assert.deepEqual(await readdir(dir), [])

  remember.checked = true
  remember.fire('change')
  await submit(firstPage, ssid, password)
  assert.deepEqual(connections, [[ssid, password], [ssid, password]])
  assert.equal(await store.readPassword(ssid), password)
  assert.equal(remember.checked, false)
  assert.equal(firstPage.byId('clear-saved-wifi').disabled,false)
  for(const path of ['state','saved-wifi','diagnostics']){
    assert(!(await (await get(host.panel,path)).text()).includes(password))
  }
  const remote=await host.panel.handlePaired(new Request(origin+'/api/state'))
  assert(!(await remote.text()).includes(ssid))
  assert.equal((await host.panel.handlePaired(new Request(origin+'/api/saved-wifi'))).status,403)
  const secondPage = await openWizard(host.panel)
  assert.equal(secondPage.byId('ssid').value, ssid)
  assert.equal(secondPage.byId('remember-wifi').checked, false)
  await submit(secondPage, 'Temporary Hotspot', 'synthetic-one-time-password')
  assert.deepEqual(connections.at(-1), ['Temporary Hotspot', 'synthetic-one-time-password'])
  assert.equal((await store.loadMeta()).ssid, ssid)
  await submit(secondPage, ssid, '')
  assert.deepEqual(connections.at(-1), [ssid, password])
  await secondPage.byId('clear-saved-wifi').fire('click')
  await secondPage.refresh()
  assert.equal(secondPage.byId('remember-wifi').checked, false)
  assert.deepEqual(await readdir(dir), [])

  const current = await (await get(host.panel, 'state')).json()
  const scan = await (await post(host.panel, 'scan', { generation: current.connection.generation })).json()
  const stale = await post(host.panel, 'connect', setup(scan.generation, {
    ssid, password: '', useSavedWifi: true, scanGeneration: scan.scanGeneration, localAddress: '172.20.10.1',
  }))
  assert.equal((await stale.json()).code, 'WIFI_SAVED_UNAVAILABLE')
  assert.equal(connections.length, 4)
})

test('web form loads networks and interfaces without scanning, selects or edits an SSID, and clears credentials on submit',async t=>{
  const panel=createPocketPanel(),count=sideEffects(),inputs=[]
  let failureCode
  panel.bindConnection(controller(count,{async wifiNetworks(){return {networks:[{ssid:'fixture network',current:false,saved:true}],
    security:'wpa3',currentHidden:true}},async connect(input){
    if (failureCode) throw new StartupError(failureCode)
    inputs.push({...input});panel.setProgress('pairing')
  }}));t.after(()=>panel.close())
  const {byId,html,action,refresh,requests,stream,dropConnect}=await openWizard(panel)
  assert.match(html,/id="publisher-status"[^>]*hidden/)
  assert.doesNotMatch(html,/id="confirm-publisher"|id="publisher-check"/)
  assert.match(action,/iPhone.*解锁.*「设置 → 个人热点」.*「配对并起播」/)
  assert.match(html,/<p id="iphone-hotspot-hint"[^>]*>.*最大兼容性.*约 90 秒.*Pocket 3.*无法搜索并加入网络/)
  assert.match(html,/<button[^>]*id="pair"[^>]*aria-describedby="iphone-hotspot-hint"/)
  assert.deepEqual(requests,['api/interfaces','api/wifi-networks']);assert.equal(count.scan,0)
  assert.equal(byId('local-address').value,'172.20.10.2')
  const picker=byId('wifi-select')
  assert.equal(picker.children[0].textContent,'fixture network')
  assert.equal(byId('wifi-security-warning').hidden,false)
  assert.match(byId('wifi-hint').textContent,/未能从系统设置读取.*仅显示已保存/s)
  byId('wifi-password').value='unchanged'
  picker.value=picker.children[0].value;picker.fire('change')
  assert.equal(byId('ssid').value,picker.value);assert.equal(byId('wifi-password').value,'unchanged')
  assert.equal(byId('wifi-password').focused,true)
  byId('ssid').value=sec.ssid;byId('ssid').fire('input')
  assert.equal(picker.value,'');assert.equal(byId('ssid').value,sec.ssid)
  await byId('scan').fire('click');await refresh()
  const row=byId('candidates').children[0], radio=row.children[0]
  assert.ok(row.children[2].textContent.includes('-43 dBm'));assert.ok(row.children[2].textContent.includes(target))
  radio.checked=true;radio.fire('change')
  byId('ssid').value=sec.ssid;byId('wifi-password').value=sec.password
  byId('resolution').value='720p';byId('control-route').value='ble'
  byId('require-new-pairing').checked=true;byId('maximum-delay').value='200'
  const result=byId('connection-form').fire('submit')
  assert.equal(picker.children.length,1)
  await result;await refresh()
  assert.equal(inputs[0].deviceId,target);assert.equal(inputs[0].password,sec.password);assert.equal(inputs[0].maximumDelayMs,200)
  assert.equal(byId('wizard').open,false)
  assert.equal(byId('wifi-password').value,'')
  assert.equal(byId('ssid').value,sec.ssid)
  await byId('stream-stop').fire('click');await refresh()
  assert.equal(byId('pair').disabled,false)
  picker.value=picker.children[0].value;picker.fire('change');byId('wifi-password').value=sec.password
  failureCode='BLE_NOTIFY_FAILED'
  await byId('connection-form').fire('submit')
  // Failed startup preserves entered Wi-Fi fields so the user can retry without re-typing.
  assert.equal(picker.value,picker.children[0].value)
  assert.equal(byId('ssid').value,picker.children[0].value)
  assert.equal(byId('wifi-password').value,sec.password)
  assert.equal(byId('connection-progress').textContent,'蓝牙 GATT失败')
  assert.match(byId('wizard-notice').textContent,/FFF4.*BLE_NOTIFY_FAILED/)
  await refresh()
  assert.match(byId('wizard-notice').textContent,/FFF4.*BLE_NOTIFY_FAILED/)
  assert.ok(!byId('wizard-notice').textContent.includes(action))
  failureCode='WIFI_JOIN'
  await byId('connection-form').fire('submit');await refresh()
  assert.equal(byId('ssid').value,picker.children[0].value)
  assert.equal(byId('wifi-password').value,sec.password)
  assert.match(byId('wizard-notice').textContent,/07\/47.*WIFI_JOIN/)
  assert.ok(byId('wizard-notice').textContent.includes(action))
  assert.equal(byId('pair').disabled,false)
  assert.equal(byId('scan').disabled,false)
  assert.equal(picker.children.length,1)
  assert.equal(count.scan,1)
  stream.onerror()
  assert.equal(byId('pair').disabled,true)
  await refresh()
  assert.equal(byId('pair').disabled,false)
  dropConnect()
  picker.value=picker.children[0].value;picker.fire('change');byId('wifi-password').value='another fixture'
  await byId('connection-form').fire('submit')
  assert.equal(byId('pair').disabled,false)
  assert.equal(byId('wifi-password').value,'another fixture')
  failureCode=undefined
  picker.value=picker.children[0].value;picker.fire('change')
  byId('wifi-password').value='changed fixture'
  byId('resolution').value='480p';byId('control-route').value='sta'
  await byId('connection-form').fire('submit');await refresh()
  assert.equal(inputs[1].password,'changed fixture')
  assert.equal(inputs[1].resolution,'480p');assert.equal(inputs[1].controlRoute,'sta')
  assert.equal(byId('wifi-password').value,'')
  assert.equal(count.scan,1)
  await byId('stream-stop').fire('click');await refresh()
  await byId('scan').fire('click');await refresh()
  assert.equal(byId('wizard-notice').textContent,'')
})

test('password lookup clears manual input, requests access only on pair, and permits manual retry',async t=>{
  const panel=createPocketPanel(),calls=sideEffects(),inputs=[]
  let denyAccess
  panel.bindConnection(controller(calls,{
    async wifiNetworks(){return {networks:[{ssid:sec.ssid,current:false,saved:true}],currentHidden:true}},
    async connect(input){
      inputs.push({...input})
      if(input.useKeychainPassword) {
        panel.setProgress('keychain')
        await new Promise(resolve=>{denyAccess=resolve})
        throw new StartupError('WIFI_KEYCHAIN_UNAVAILABLE')
      }
    }
  }))
  t.after(()=>panel.close())
  const {byId,html,refresh,requests,stream}=await openWizard(panel)
  assert.match(html,/id="use-keychain-password">起播时向系统申请读取 Wi-Fi 密码<\/label>/)
  assert.match(byId('wifi-hint').textContent,/仅显示已保存.*可手动输入.*点击「配对并起播」.*向系统申请/)
  assert.equal(byId('wifi-lookup-row').hidden,false)
  const choice=byId('use-keychain-password'), password=byId('wifi-password'), picker=byId('wifi-select')
  assert.equal(choice.checked,false)
  assert.equal(password.disabled,false)
  password.value='discarded manual input'
  choice.checked=true;choice.fire('change')
  assert.equal(password.value,'');assert.equal(password.disabled,true)
  assert.equal(password.placeholder,'起播时向系统申请读取密码')
  picker.value=sec.ssid;picker.fire('change');await refresh()
  assert.equal(password.disabled,true)
  await byId('scan').fire('click');await refresh()
  const radio=byId('candidates').children[0].children[0]
  radio.checked=true;radio.fire('change')
  assert.deepEqual(inputs,[])
  assert.ok(requests.every(path=>['api/interfaces','api/wifi-networks','api/scan','api/state'].includes(path)))
  byId('control-route').value='ble';byId('resolution').value='480p'
  password.value='unexpected autofill'
  const pending=byId('connection-form').fire('submit')
  await new Promise(r=>setImmediate(r));await refresh()
  assert.equal(inputs.length,1)
  assert.equal(inputs[0].useKeychainPassword,true);assert.equal(inputs[0].password,'')
  assert.equal(password.value,'');assert.equal(choice.disabled,true)
  assert.equal(byId('connection-progress').textContent,'请在系统弹窗中授权读取 Wi-Fi 密码…')
  denyAccess();await pending;await refresh()
  assert.equal(byId('connection-progress').textContent,'系统密码授权失败')
  assert.match(byId('wizard-notice').textContent,/取消勾选.*手动输入密码.*WIFI_KEYCHAIN_UNAVAILABLE/)
  assert.equal(byId('pair').disabled,false);assert.equal(choice.disabled,false)
  assert.equal(password.disabled,true)
  choice.checked=false;choice.fire('change')
  assert.equal(password.placeholder,'');assert.equal(password.disabled,false)
  stream.onerror();assert.equal(password.disabled,true)
  await refresh();assert.equal(password.disabled,false)
  assert.equal(byId('ssid').value,sec.ssid)
  password.value=sec.password
  await byId('connection-form').fire('submit');await refresh()
  assert.equal(inputs.length,2);assert.ok(!inputs[1].useKeychainPassword)
  assert.equal(inputs[1].ssid,sec.ssid);assert.equal(inputs[1].password,sec.password);assert.equal(password.value,'')
  assert.equal(calls.scan,1);assert.equal(byId('wizard').open,false)
})

test('only the live connection can expose one private IPv4 to its main and paired panels',async t=>{
  const panel=createPocketPanel(), calls=sideEffects()
  t.after(()=>panel.close())
  panel.bindConnection(controller(calls))
  const state=async()=> (await (await get(panel,'state')).json()).connection
  const signal=new AbortController().signal
  assert.equal(panel.setDetectedPublisher('192.168.2.156',signal),false)
  const {scanGeneration}=await (await post(panel,'scan',{generation:0})).json()
  for (const subnet of ['10.0.0','172.16.0','172.31.0','192.168.2']) {
    const address=subnet+'.156', abort=new AbortController()
    const input=setup((await state()).generation,{scanGeneration,controlRoute:'sta',localAddress:subnet+'.1'})
    assert.equal((await post(panel,'connect',input)).status,204)
    assert.equal(panel.setDetectedPublisher(address,AbortSignal.abort()),false)
    for(const invalid of ['8.8.8.8','127.0.0.1','169.254.1.2','172.15.1.1','172.32.1.1','192.168.0.256','::1']) {
      assert.equal(panel.setDetectedPublisher(invalid,signal),false)
    }
    assert.equal((await state()).detectedPublisher,undefined)
    assert.equal(panel.setDetectedPublisher(address,abort.signal),true)
    assert.equal(panel.setDetectedPublisher(subnet+'.155',signal),false)
    assert.equal((await state()).detectedPublisher,address)
    const reader=(await get(panel,'events')).body.getReader()
    assert.equal((await readEvent(reader)).connection.detectedPublisher,address)
    await reader.cancel()
    const request=()=>new Request(origin+'/api/state')
    assert.equal((await (await panel.handlePaired(request())).json()).connection.detectedPublisher,address)
    for(const view of [await panel.handle(request()),await panel.handleLoopback(request(),true)]) {
      assert.ok(!(await view.text()).includes(address))
    }
    if (subnet==='10.0.0') {
      abort.abort()
      assert.equal((await state()).detectedPublisher,undefined)
    }
    assert.equal((await post(panel,'stop',{})).status,204)
    assert.equal((await state()).detectedPublisher,undefined)
    assert.equal(panel.setDetectedPublisher(address,signal),false)
  }
})

test('loopback /api/device-control validates epoch and schema, forwards gimbal/camera commands, and projects device telemetry', async t => {
  const p = createPocketPanel()
  t.after(() => p.close())
  const calls = sideEffects()
  p.bindConnection(controller(calls))
  const seen = []
  p.bindDeviceControl(async req => {
    seen.push(req)
    return { applied: [req.scope === 'gimbal' ? 'mode=fpv' : 'zoom=2.0x'], status: {} }
  })
  const st = await (await get(p, 'state')).json()
  assert.equal((await post(p, 'device-control', { epoch: st.epoch + 1, scope: 'gimbal', mode: 'fpv' })).status, 409)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'camera', zoom: 9 })).status, 400)
  const g = await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', mode: 'fpv', speed: 'fast', rotationSpeedDegPerSec: 60 })
  assert.equal(g.status, 200)
  assert.deepEqual((await g.json()).applied, ['mode=fpv'])
  // Strict bounds protection on /api/device-control rotationSpeedDegPerSec (5..120 deg/s).
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', rotationSpeedDegPerSec: 4.9 })).status, 400)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', rotationSpeedDegPerSec: 121 })).status, 400)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', rotationSpeedDegPerSec: 'fast' })).status, 400)
  const c = await post(p, 'device-control', { epoch: st.epoch, scope: 'camera', zoom: 2, ev: -0.7, color: 'dlog_m' })
  assert.equal(c.status, 200)
  const trkStart = await post(p, 'device-control', { epoch: st.epoch, scope: 'tracking', action: 'start', centerX: 0.5, centerY: 0.4, width: 0.2, height: 0.3 })
  assert.equal(trkStart.status, 200)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'tracking', action: 'start', centerX: 1.5, centerY: 0.4, width: 0.2, height: 0.3 })).status, 400)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'tracking', action: 'stop' })).status, 200)
  assert.deepEqual(seen, [
    { scope: 'gimbal', input: { mode: 'fpv', speed: 'fast', rotationSpeedDegPerSec: 60 } },
    { scope: 'camera', input: { zoom: 2, ev: -0.7, color: 'dlog_m' } },
    { scope: 'tracking', input: { action: 'start', centerX: 0.5, centerY: 0.4, width: 0.2, height: 0.3 } },
    { scope: 'tracking', input: { action: 'stop' } },
  ])
  p.telemetry({
    device: {
      batteryPercent: 88, temperatureC: 37.5, overheat: false, voltageMv: 7800, currentMa: -400,
      gimbalMode: 'follow', yawRelativeDeg: 1.5, recording: false, playback: false,
      captureMode: 'video', sdPresent: true, presets: ['A'], rotationSpeedDegPerSec: 75,
      tracking: { active: true, centerX: 0.5, centerY: 0.4, width: 0.2, height: 0.3 },
    },
  })
  const after = await (await get(p, 'state')).json()
  assert.equal(after.telemetry.device.batteryPercent, 88)
  assert.deepEqual(after.telemetry.device.presets, ['A'])
  assert.equal(after.telemetry.device.rotationSpeedDegPerSec, 75)
  assert.deepEqual(after.telemetry.device.tracking, { active: true, centerX: 0.5, centerY: 0.4, width: 0.2, height: 0.3 })
  // Loopback '/' pre-reveals local controls immediately (zero initial flash); non-local '/' keeps hidden.
  const html = await (await p.handle(new Request(origin + '/'))).text()
  const loopbackHtml = await (await p.handleLoopback(new Request(origin + '/'))).text()
  assert.match(html, /<details id="wizard" class="wizard" open hidden>/)
  assert.match(loopbackHtml, /<details id="wizard" class="wizard" open>/)
  assert.match(loopbackHtml, /<details id="diagnostics" class="diagnostics">/)
  assert.match(loopbackHtml, /id="track-toggle"/)
  assert.match(loopbackHtml, /id="track-overlay"/)
  assert.match(html, /id="gimbal-rate-slider"[^>]*min="5"[^>]*max="120"/)
  for (const preset of ['30', '60', '90', '120']) {
    assert.ok(html.includes(`data-rate-preset="${preset}"`), `missing preset ${preset}`)
  }
})

test('panel shows host privacy pause independently of camera SD recording', async t => {
  const panel = createPocketPanel()
  t.after(() => panel.close())
  const {byId, refresh} = await openWizard(panel)
  const {view} = await (await get(panel,'state')).json()
  panel.display.update({...view, rtmp:'streaming', privacyPaused:true, previewVisible:true})
  panel.telemetry({device:{recording:true, captureMode:'video'}})
  await refresh()
  assert.equal(byId('privacy-toggle').textContent, '恢复音视频')
  assert.equal(byId('privacy-veil').hidden, false)
  assert.equal(byId('camera-state').textContent, '视频 · SD 卡录制中')
  panel.telemetry({device:{recording:false, captureMode:'video'}})
  await refresh()
  assert.equal(byId('camera-state').textContent, '视频 · SD 卡未录制')
  assert.equal(byId('privacy-veil').hidden, false)
})

for (const outcome of ['stopped','unconfirmed','interrupted','direct']) test('stop does not become a privacy pause: '+outcome, async t => {
  const panel=createPocketPanel(), finish=Promise.withResolvers(), closing=Promise.withResolvers()
  t.after(()=>{ finish.resolve(); panel.close() })
  const {byId,refresh,html}=await openWizard(panel)
  assert.equal(byId('preview-message').textContent,'等待取景')
  assert.doesNotMatch(html,/宿主隐私暂停|断开停播|> 急停/)
  const revoke=()=>panel.display.update({...panel.snapshot(),rtmp:'stopped',previewId:null,privacyPaused:true})
  panel.bindConnection(controller(sideEffects(),{
    async connect(){panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'sim',privacyPaused:true})},
    async stop(){
      revoke()
      closing.resolve()
      await finish.promise
      if(outcome==='unconfirmed')throw Error('stop failed')
    },
  }))
  const scan=await (await post(panel,'scan',{generation:0})).json()
  const config=setup(scan.generation,outcome==='direct'?{networkMode:'ap',ssid:'',password:'',controlRoute:'sta',localAddress:'192.168.2.2'}:{})
  assert.equal((await post(panel,'connect',config)).status,204)
  await refresh()
  assert.equal(byId('privacy-veil').hidden,false)
  assert.equal(byId('stream-stop').textContent,outcome==='direct'?'断开直连':'停止直播')
  if(outcome==='interrupted') {
    revoke()
    panel.setProgress('error')
  } else {
    const stopping=post(panel,'stop',{})
    await closing.promise
    await refresh()
    assert.equal(byId('preview-message').textContent,outcome==='direct'?'正在断开直连…':'正在停播…')
    assert.equal(byId('privacy-veil').hidden,true)
    finish.resolve()
    assert.equal((await stopping).status,outcome==='unconfirmed'?503:204)
  }
  const expected={stopped:'已停播',unconfirmed:'停播未确认',interrupted:'连接中断',direct:'已断开直连'}[outcome]
  assert.equal(panel.snapshot().privacyPaused,true)
  assert.equal((await get(panel,'preview')).status,404)
  await refresh()
  for(const el of [byId,(await openWizard(panel)).byId]) {
    assert.equal(el('preview-message').textContent,expected)
    assert.equal(el('rtmp').textContent,expected)
    assert.equal(el('preview-message').hidden,false)
    assert.equal(el('privacy-veil').hidden,true)
    assert.equal(el('privacy-toggle').disabled,true)
    assert.equal(el('privacy-toggle').textContent,'隐私暂停')
  }
})

test('streaming BLE scan publishes discovered candidates live over SSE and permits connect without waiting for scan to finish', async t => {
  const p = createPocketPanel(), calls = sideEffects()
  let finishScan
  p.bindConnection(controller(calls, {
    scan() {
      calls.scan++
      return new Promise(resolve => { finishScan = resolve })
    },
  }))
  t.after(() => p.close())
  const reader = (await get(p, 'events')).body.getReader()
  await readEvent(reader)
  const pendingScan = post(p, 'scan', { generation: 0 })
  let snap
  do { snap = await readEvent(reader) } while (snap.connection.stage !== 'scanning')
  // Mid-scan candidate arrives immediately via BLE discovery stream
  p.reportScanCandidate({ id: target, name: 'OsmoPocket3-LIVE', rssi: -48 })
  snap = await readEvent(reader)
  assert.equal(snap.connection.stage, 'scanning')
  assert.deepEqual(snap.connection.candidates, [{ id: target, name: 'OsmoPocket3-LIVE', rssi: -48 }])
  // User immediately clicks Connect while scan is still running in the background!
  const conn = await post(p, 'connect', setup(snap.connection.generation, { scanGeneration: snap.connection.scanGeneration }))
  assert.equal(conn.status, 204)
  assert.equal(calls.start, 1)
  // Late scan completion is ignored cleanly (409) without disturbing the active connection
  finishScan([{ id: target, name: 'OsmoPocket3-LIVE', rssi: -48 }])
  assert.equal((await pendingScan).status, 409)
  assert.equal((await (await get(p, 'state')).json()).connection.stage, 'connected')
  await reader.cancel()
})

test('live frames, meter and pose update without rewriting the wizard or controls',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.display.onAction(()=>{})
  panel.bindConnection(controller(sideEffects(),{capabilities:basicBridge}))
  const state=await (await get(panel,'state')).json()
  state.connection.stage='connected'
  state.hasPreview=true
  state.view.rtmp='streaming'
  state.telemetry={dbfs:-35,attitude:{yawDeg:2,pitchDeg:4,rollDeg:0,blocked:false,limit:false},
    device:{cameraParams:{iso:400},presets:[]}}
  const {byId,refresh,stream}=await openWizard({handle:panel.handle,handleLoopback:req=>
    new URL(req.url).pathname==='/api/state' ? Response.json(state) : panel.handleLoopback(req)})
  const preview=byId('preview'),iso=byId('ctrl-iso'),sync=byId('camera-sync-params')
  assert.equal(iso.value,'400')
  assert.equal(sync.disabled,false)
  preview.onload()
  const writes=[]
  function countWrites(id,property) {
    const field=byId(id)
    let value=field[property]
    Object.defineProperty(field,property,{get(){return value},set(next){writes.push(id);value=next}})
  }
  for (const id of ['scan','camera-sync-params','wifi-password']) countWrites(id,'disabled')
  for (const id of ['ctrl-iso','camera-level']) countWrites(id,'value')
  for (const id of ['session-scope','camera-sync-state','level-value','yaw','pitch','roll']) countWrites(id,'textContent')
  countWrites('preview','src')
  const push=async()=>{state.revision++;await refresh()}
  state.previewVersion++
  await push()
  assert.deepEqual(writes.splice(0),['preview'])
  preview.onload()
  state.telemetry.dbfs=-32
  await push()
  assert.deepEqual(writes.splice(0),['camera-level','level-value'])
  state.telemetry.attitude.yawDeg=3.2
  state.telemetry.attitude.limit=true
  await push()
  assert.deepEqual(writes.splice(0),['yaw'])
  assert.equal(byId('yaw').textContent,'3.2°')
  assert.equal(byId('alarm-limit').hidden,false)
  state.telemetry.attitude=null
  state.telemetry.dbfs=null
  await push()
  assert.equal(byId('alarm-limit').hidden,true)
  assert.equal(byId('yaw').textContent,'—')
  assert.equal(byId('level-value').textContent,'— dBFS')
  byId('preview-frame').getBoundingClientRect=()=>({width:100,height:100})
  const live=byId('track-box-live')
  live.style={}
  state.telemetry.device.tracking={active:true,centerX:.4,centerY:.4,width:.2,height:.2}
  await push()
  assert.equal(live.style.left,'30.0px')
  assert.equal(byId('track-stop').hidden,false)
  writes.length=0
  state.telemetry.device.tracking.centerX=.6
  state.diagnostics.revision++
  state.diagnostics.count=2
  await push()
  assert.equal(live.style.left,'50.0px')
  assert.equal(byId('diagnostics-count').textContent,'2 条')
  assert.deepEqual(writes,[])
  stream.onerror()
  assert.equal(sync.disabled,true)
  await refresh()
  assert.equal(sync.disabled,false)
  state.interactive=false
  await push()
  assert.equal(sync.disabled,true)
  state.interactive=true
  state.view.privacyPaused=true
  await push()
  assert.equal(preview.hidden,true)
  assert.equal(byId('track-toggle').disabled,true)
  assert.equal(byId('privacy-veil').hidden,false)
  assert.equal(sync.disabled,false)
  assert.ok(!writes.includes('ctrl-iso'))
})

test('a device update deferred by a busy control renders on the next matching snapshot',async t=>{
  const panel=createPocketPanel(),release=Promise.withResolvers()
  t.after(()=>{release.resolve();panel.close()})
  panel.display.onAction(()=>{})
  panel.bindConnection(controller(sideEffects()))
  panel.bindDeviceControl(async()=>{await release.promise;return {applied:[],status:{}}})
  panel.telemetry({device:{cameraParams:{iso:800}}})
  const {byId,refresh}=await openWizard(panel)
  const sync=byId('camera-sync-params'),iso=byId('ctrl-iso')
  sync.fire('click')
  assert.equal(sync.disabled,true)
  panel.telemetry({device:{cameraParams:{iso:400}}})
  await refresh()
  assert.equal(iso.value,'800')
  release.resolve()
  await new Promise(r=>setImmediate(r))
  assert.equal(sync.disabled,false)
  await refresh()
  assert.equal(iso.value,'400')
})

test('panel rolls back rejected controls, renders returned camera parameters and distinguishes read failures',async t=>{
  const panel=createPocketPanel(),calls=[]
  t.after(()=>panel.close())
  panel.display.onAction(()=>{})
  panel.bindConnection(controller(sideEffects()))
  panel.telemetry({device:{presets:[],cameraParams:{iso:800,aeLock:true,productShowcase:false,hardwareSyncedKeys:['iso']}}})
  let reject=true
  panel.bindDeviceControl(async req=>{
    calls.push(req)
    if(reject)throw Error('synthetic device failure')
    return {applied:['sync(iso=400)','sync_failed=isoMax'],status:{
      cameraParams:{iso:400,aeLock:false,hardwareSyncedKeys:['iso']},
    }}
  })
  const {byId}=await openWizard(panel)
  const ae=byId('btn-ae-lock'),iso=byId('ctrl-iso'),status=byId('device-ctrl-status')
  assert.equal(iso.value,'800')
  assert.equal(ae.getAttribute('aria-pressed'),'true')
  assert.match(byId('camera-sync-state').textContent,/机身已读 ISO.*写入确认.*AE 锁/)
  ae.fire('click')
  await new Promise(r=>setImmediate(r))
  assert.equal(calls[0].input.aeLock,false)
  assert.equal(ae.getAttribute('aria-pressed'),'true')
  assert.equal(status.textContent,'未确认')
  iso.value='100'
  iso.listeners.get('change')({target:iso})
  await new Promise(r=>setImmediate(r))
  assert.equal(iso.value,'800')
  byId('camera-sync-params').fire('click')
  await new Promise(r=>setImmediate(r))
  assert.equal(status.textContent,'读取失败')
  assert.doesNotMatch(byId('camera-sync-state').textContent,/机身已读 ISO/)
  reject=false
  byId('camera-sync-params').fire('click')
  await new Promise(r=>setImmediate(r))
  assert.equal(ae.getAttribute('aria-pressed'),'false')
  assert.equal(iso.value,'400')
  assert.match(status.textContent,/部分读取失败 ISO 上限/)
})

test('legacy Wi-Fi is neither selected nor reused after a panel handoff',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.bindConnection(controller(sideEffects(),{async clearSavedWifi(){}}))
  panel.setSavedWifi({ssid:'unused-fixture',legacy:true,hasPassword:false,savedAt:''})
  panel.setSessionScope('shared')
  panel.setHandedOff(true)
  const {byId,html,refresh}=await openWizard(panel)
  assert.match(byId('session-scope').textContent,/各会话.*模型、对话.*原会话/)
  assert.doesNotMatch(html,/默认勾选|默认保存/)
  assert.equal(byId('legacy-wifi-note').hidden,false)
  assert.equal(byId('ssid').value,'')
  assert.equal(byId('remember-wifi').checked,false)
  assert.equal(byId('remember-wifi').disabled,true)
  await byId('clear-saved-wifi').fire('click')
  await refresh()
  assert.equal(byId('legacy-wifi-note').hidden,true)
})

test('the workbench shows only the Pocket 3 meter regardless of the host audio selection',async t=>{
  const panel=createPocketPanel(),actions=[]
  t.after(()=>panel.close())
  panel.bindConnection(controller(sideEffects()))
  panel.display.onAction(action=>actions.push(action))
  const {byId,refresh,requests}=await openWizard(panel)
  for (const inputMode of ['camera_mic','user_mic','both']) {
    const activeInputs=inputMode==='both' ? ['camera_mic','user_mic'] : [inputMode]
    panel.display.update({...panel.snapshot(),activeInputs,inputMode})
    panel.telemetry({dbfs:-23.5})
    await refresh()
    assert.equal(byId('camera-level').value,-23.5)
    assert.equal(byId('level-value').textContent,'-23.5 dBFS')
    assert.equal(panel.snapshot().inputMode,inputMode)
  }
  panel.telemetry({dbfs:null})
  await refresh()
  assert.equal(byId('camera-level').value,-96)
  assert.equal(byId('level-value').textContent,'— dBFS')
  assert.deepEqual(actions,[])
  assert.equal(requests.includes('api/action'),false)
})

test('a detected publisher fills only empty inputs and clears on disconnect or failed startup',async t=>{
  const panel=createPocketPanel(),address='192.168.2.156',fixed='192.168.2.180'
  const finish=Promise.withResolvers()
  t.after(()=>{finish.resolve();panel.close()})
  panel.bindConnection(controller(sideEffects(),{async connect(){
    panel.setDetectedPublisher(address,new AbortController().signal)
    await finish.promise
    throw new StartupError('START_FAILED')
  }}))
  const main=await openWizard(panel)
  const other=await openWizard({handle:panel.handle,handleLoopback:panel.handlePaired})
  const manual=other.byId('publisher')
  manual.value=fixed
  manual.fire('input')
  const scan=await (await post(panel,'scan',{generation:0})).json()
  const attempt=post(panel,'connect',setup(scan.generation,{controlRoute:'sta'}))
  await new Promise(r=>setImmediate(r))
  await main.refresh();await other.refresh()
  const field=main.byId('publisher'), status=main.byId('publisher-status')
  assert.equal(field.value,address)
  assert.equal(manual.value,fixed)
  assert.equal(status.hidden,false)
  assert.match(status.textContent,/本次自动识别/)
  assert.ok(status.textContent.includes(address))
  main.stream.onerror()
  assert.equal(field.value,'')
  assert.equal(status.hidden,true)
  await main.refresh()
  assert.equal(field.value,address)
  finish.resolve()
  assert.equal((await attempt).status,503)
  await main.refresh();await other.refresh()
  assert.equal(field.value,'')
  assert.equal(manual.value,fixed)
  assert.equal(status.hidden,true)
  assert.equal(status.textContent,'')
  assert.equal((await (await get(panel,'state')).json()).connection.detectedPublisher,undefined)
})

test('Wi-Fi failures remain visible when the wizard is collapsed and stay on the main panel',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.bindConnection(controller(sideEffects()))
  panel.setWifiSaveWarning(true)
  panel.setWifiRestoreWarning(true)
  const {byId,refresh}=await openWizard(panel)
  byId('wizard').open=false
  assert.equal(byId('wifi-save-warning').hidden,false)
  assert.equal(byId('wifi-restore-warning').hidden,false)
  const paired=await panel.handlePaired(new Request(origin+'/api/state'))
  assert.doesNotMatch(await paired.text(),/wifiSaveWarning|wifiRestoreWarning/)
  panel.setWifiSaveWarning(false)
  panel.setWifiRestoreWarning(false)
  await refresh()
  assert.equal(byId('wifi-save-warning').hidden,true)
  assert.equal(byId('wifi-restore-warning').hidden,true)
})

test('release label retains build identity, patches and prerelease details only for authorized diagnostics',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  const state=await (await get(panel,'state')).json(),buildId='0123456789abcdef0123'
  state.release={version:'1.0.0',buildId}
  const {byId,refresh}=await openWizard({handle:panel.handle,handleLoopback:()=>Response.json(state)})
  const label=byId('release-version')
  assert.equal(label.hidden,false)
  assert.equal(label.textContent,'PocketUse 1.0 · 构建 '+buildId)
  state.audience='debug'
  for(const version of ['1.0.1','1.0.0-rc.2']){
    state.release.version=version
    await refresh()
    assert.equal(label.textContent,'PocketUse '+version+' · 构建 '+buildId)
  }
  state.audience='paired'
  await refresh()
  assert.equal(label.hidden,true)
  assert.equal(label.textContent,'')
  state.audience='main'
  delete state.release
  await refresh()
  assert.equal(label.hidden,true)
})

test('picker headers may narrow lookup and automatic switching, but cannot grant either permission',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.bindConnection(controller(sideEffects()))
  const state=await (await get(panel,'state')).json()
  let flag='0'
  const {byId,refresh}=await openWizard({handle:panel.handle,handleLoopback:req=>{
    const path=new URL(req.url).pathname
    if (path==='/api/state') return Response.json(state)
    if (path==='/api/wifi-networks') return Response.json([],{headers:{
      'X-Pocket-Use-Keychain-Available':flag,'X-Pocket-Use-Auto-Wifi-Available':flag,
    }})
    return panel.handleLoopback(req)
  }})
  const lookup=byId('use-keychain-password'),auto=byId('auto-switch-wifi')
  assert.equal(lookup.disabled,true)
  assert.equal(auto.disabled,true)
  assert.equal(byId('remember-wifi').disabled,false)
  assert.equal(byId('network-mode').disabled,false)
  assert.match(byId('ap-mode-hint').textContent,/手动连接/)
  flag='1'
  state.connection.capabilities={...fullBridge,wifiLookup:false,wifiAutoSwitch:false}
  await refresh()
  await new Promise(r=>setImmediate(r))
  assert.equal(lookup.disabled,true)
  assert.equal(auto.disabled,true)
  assert.equal(byId('wifi-lookup-row').hidden,true)
  assert.equal(byId('auto-switch-row').hidden,true)
  state.connection.capabilities={...fullBridge,wifiPicker:false}
  await refresh()
  assert.equal(lookup.disabled,false)
  assert.equal(auto.disabled,false)
  assert.equal(byId('wifi-picker-row').hidden,true)
})

test('a paired wizard can use manual camera AP but cannot inherit local account privileges',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.bindConnection(controller(sideEffects()))
  // Simulate a stale main snapshot projected into a paired page.
  const state=await (await get(panel,'state')).json()
  state.audience='paired'
  state.savedWifi={ssid:sec.ssid,hasPassword:true}
  state.debugAccess={enabled:true}
  const {byId,requests}=await openWizard({handle:panel.handle,handleLoopback:req=>
    new URL(req.url).pathname==='/api/state' ? Response.json(state) : panel.handlePaired(req)})
  assert.equal(byId('ssid').value,'')
  assert.equal(byId('network-mode').disabled,false)
  byId('network-mode').value='ap'
  byId('network-mode').fire('change')
  assert.equal(byId('ap-mode-fields').hidden,false)
  assert.match(byId('ap-mode-hint').textContent,/手动连接/)
  for (const id of ['auto-switch-row','wifi-picker-row','wifi-lookup-row','saved-wifi-row','debug-access-row','diagnostics']) {
    assert.equal(byId(id).hidden,true,id)
  }
  await byId('wifi-select').fire('focus')
  await byId('clear-saved-wifi').fire('click')
  await byId('debug-access-toggle').fire('change')
  assert.ok(requests.every(path=>path==='api/interfaces'))
})

test('loss of capabilities removes saved metadata and discards stale network responses',async t=>{
  const panel=createPocketPanel(),late=Promise.withResolvers()
  t.after(()=>{late.resolve();panel.close()})
  panel.bindConnection(controller(sideEffects()))
  const state=await (await get(panel,'state')).json()
  state.savedWifi={ssid:sec.ssid,hasPassword:true}
  state.debugAccess={enabled:true}
  const {byId,refresh,requests}=await openWizard({handle:panel.handle,handleLoopback:req=>{
    const path=new URL(req.url).pathname
    if (path==='/api/state') return Response.json(state)
    if (path==='/api/wifi-networks') return late.promise
    return panel.handleLoopback(req)
  }})
  assert.equal(byId('ssid').value,sec.ssid)
  assert.equal(byId('debug-access-toggle').disabled,false)
  byId('remember-wifi').checked=true
  byId('network-mode').value='ap'
  byId('auto-switch-wifi').checked=true
  state.connection.capabilities={bridgeReady:true}
  await refresh()
  late.resolve(Response.json([{ssid:'late-fixture'}]))
  await new Promise(r=>setImmediate(r))
  assert.equal(byId('scan').disabled,false)
  assert.equal(byId('ssid').value,'')
  assert.equal(byId('wifi-select').children.length,0)
  assert.equal(byId('saved-wifi-status').textContent,'')
  assert.equal(byId('saved-wifi-row').hidden,true)
  assert.equal(byId('debug-access-row').hidden,true)
  assert.equal(byId('network-mode').value,'sta')
  for (const id of ['remember-wifi','auto-switch-wifi','use-keychain-password','debug-access-toggle']) {
    assert.equal(byId(id).checked,false)
    assert.equal(byId(id).disabled,true)
  }
  const count=requests.length
  await byId('clear-saved-wifi').fire('click')
  await byId('debug-access-toggle').fire('change')
  await byId('wifi-select').fire('focus')
  delete state.connection.capabilities
  await refresh()
  assert.equal(byId('scan').disabled,true)
  assert.equal(byId('connection-form').hidden,true)
  await byId('scan').fire('click')
  assert.equal(requests.length,count)
})

test('an unready bridge blocks scans and connections and exposes its setup hint only to the local operator',async t=>{
  const panel=createPocketPanel(),calls=sideEffects()
  t.after(()=>panel.close())
  const capabilities={...basicBridge,bridgeReady:false,setupHint:'请检查 <helper> 的配置。'}
  const unbind=panel.bindConnection(controller(calls,{capabilities}))
  const reader=(await get(panel,'events')).body.getReader()
  const initial=await readEvent(reader)
  assert.deepEqual(initial.connection,{capabilities,available:false,
    stage:'idle',generation:0,scanGeneration:0})
  const {byId,requests,refresh}=await openWizard(panel)
  assert.equal(byId('wizard').hidden,false)
  assert.equal(byId('bridge-setup').hidden,false)
  assert.equal(byId('bridge-setup').textContent,capabilities.setupHint)
  assert.equal(byId('connection-form').hidden,true)
  const paired=await openWizard({handle:panel.handle,handleLoopback:panel.handlePaired})
  assert.match(paired.byId('bridge-setup').textContent,/硬件桥尚未就绪/)
  assert.doesNotMatch(paired.byId('bridge-setup').textContent,/helper/)
  assert.deepEqual(paired.requests,[])
  assert.equal(byId('scan').disabled,true)
  assert.equal(byId('pair').disabled,true)
  await byId('wifi-select').fire('focus')
  await byId('scan').fire('click')
  await byId('connection-form').fire('submit')
  assert.deepEqual(requests,[])
  assert.equal((await get(panel,'wifi-networks')).status,404)
  for (const [route,input] of [['scan',{generation:0}],['connect',setup(0)]]){
    const res=await post(panel,route,input)
    assert.equal(res.status,503)
    assert.equal((await res.json()).code,'HELPER_START')
  }
  assert.deepEqual(calls,sideEffects())
  unbind()
  const unbound=await readEvent(reader)
  assert.equal(unbound.connection.capabilities,undefined)
  panel.bindConnection(controller(calls))
  assert.deepEqual((await readEvent(reader)).connection.capabilities,fullBridge)
  await reader.cancel()
  await refresh()
  assert.equal(byId('bridge-setup').hidden,true)
  assert.equal(byId('bridge-setup').textContent,'')
  assert.equal(byId('connection-form').hidden,false)
  assert.equal(byId('scan').disabled,false)
  assert.equal(byId('publisher').required,false)
  assert.equal(byId('ap-mode-option').disabled,false)
  assert.equal(byId('network-mode').disabled,false)
  assert.equal(byId('wifi-select').disabled,false)
  assert.equal(byId('saved-wifi-row').hidden,false)
  assert.ok(requests.includes('api/wifi-networks'))
})

test('a picker-only bridge offers saved names but no lookup, persistence, AP or debug access',async t=>{
  const panel=createPocketPanel(),calls=sideEffects(),inputs=[]
  const network={ssid:'Fixture WLAN',current:false,saved:true}
  t.after(()=>panel.close())
  const capabilities={...basicBridge,wifiPicker:true}
  panel.bindConnection(controller(calls,{
    capabilities,
    async wifiNetworks(){return [{...network,password:sec.password}]},
    async scan(){calls.scan++;return [{id:'aabbccddeeff',name:'Excluded'},{id:target,name:'Camera'}]},
    async connect(input){inputs.push({...input})},
    getDebugAccess(){throw Error('Disabled debug access must not be queried')},
    getSavedWifi(){throw Error('Disabled Wi-Fi storage must not be queried')},
  }))
  const state=await (await get(panel,'state')).json()
  assert.deepEqual(state.connection.capabilities,capabilities)
  assert.equal(state.connection.available,true)
  assert.equal(state.savedWifi,undefined)
  assert.equal(state.debugAccess,undefined)
  const paired=await (await panel.handlePaired(new Request(origin+'/api/state'))).json()
  assert.deepEqual(paired.connection.capabilities,basicBridge)
  assert.equal((await panel.handleLoopback(new Request(origin+'/api/state'),true)).status,403)
  for(const path of ['debug-access','saved-wifi']){
    assert.equal((await get(panel,path)).status,404)
    assert.equal((await post(panel,path,{})).status,404)
  }
  const list=await get(panel,'wifi-networks')
  assert.equal(list.headers.get('X-Pocket-Use-Keychain-Available'),'0')
  assert.equal(list.headers.get('X-Pocket-Use-Auto-Wifi-Available'),'0')
  assert.deepEqual(await list.json(),[network])
  const {byId,requests,refresh,html}=await openWizard(panel)
  assert.deepEqual(requests,['api/interfaces','api/wifi-networks'])
  const picker=byId('wifi-select')
  assert.equal(picker.disabled,false)
  assert.equal(picker.children[0].textContent,network.ssid)
  picker.value=picker.children[0].value
  picker.fire('change')
  assert.equal(byId('ssid').value,network.ssid)
  assert.equal(byId('wifi-password').value,'')
  assert.equal(byId('wifi-password').focused,true)
  assert.match(byId('wifi-hint').textContent,/已知 Wi-Fi.*手动输入/s)
  assert.equal(byId('network-mode').value,'sta')
  assert.equal(byId('network-mode').disabled,true)
  assert.equal(byId('ap-mode-option').hidden,true)
  assert.equal(byId('auto-switch-wifi').disabled,true)
  assert.equal(byId('use-keychain-password').disabled,true)
  assert.equal(byId('remember-wifi').disabled,true)
  assert.equal(byId('saved-wifi-row').hidden,true)
  assert.equal(byId('debug-access-row').hidden,true)
  assert.equal(byId('debug-access-toggle').disabled,true)
  assert.equal(byId('iphone-hotspot-hint').hidden,false)
  assert.equal(byId('publisher').required,false)
  assert.match(html,/id="publisher-title">相机推流 IPv4（可选）.*留空自动识别/)
  assert.doesNotMatch(html.match(/<input id="publisher"[^>]*>/)[0],/required/)
  await byId('scan').fire('click')
  await refresh()
  assert.equal(byId('candidates').children.length,1)
  assert.ok(byId('candidates').children[0].children[2].textContent.includes(target))
  byId('wifi-password').value=sec.password
  byId('resolution').value='720p'
  byId('control-route').value='sta'
  const {generation}=(await (await get(panel,'state')).json()).connection
  const publisher='172.20.10.4'
  for(const bad of [{publisher:'8.8.8.8'},{publisher:'192.168.2.1'},
      {networkMode:'ap',ssid:'',password:''},{rememberWifi:true},{autoSwitchWifi:true},
      {useKeychainPassword:true,password:''},{useSavedWifi:true,password:''},{restoreSsid:sec.ssid}]){
    const result=await post(panel,'connect',setup(generation,{publisher,...bad}))
    assert.equal(result.status,400)
    assert.equal((await result.json()).code,'FORM_INVALID')
  }
  assert.equal(inputs.length,0)
  byId('publisher').value=publisher
  await byId('connection-form').fire('submit')
  assert.equal(inputs.length,1)
  assert.equal(inputs[0].publisher,publisher)
  assert.equal(inputs[0].localAddress,'172.20.10.2')
  assert.equal(inputs[0].ssid,network.ssid)
  assert.equal(inputs[0].password,sec.password)
  assert.equal(inputs[0].rememberWifi,undefined)
  assert.equal(inputs[0].useKeychainPassword,undefined)
  assert.equal(inputs[0].useSavedWifi,undefined)
  assert.equal(byId('wifi-password').value,'')
  assert.equal(requests.filter(path=>path==='api/wifi-networks').length,1)
  await refresh()
  await byId('stream-stop').fire('click')
  await refresh()
  assert.equal(byId('publisher').value,publisher)
})

for (const paired of [false,true]) test(`${paired?'paired':'main'} wizard accepts manual Wi-Fi and never resubmits an inferred publisher`,async t=>{
  const panel=createPocketPanel(),calls=sideEffects(),addresses=['172.20.10.4','172.20.10.5']
  let reads=0,received,abort
  t.after(()=>panel.close())
  panel.bindConnection(controller(calls,{
    capabilities:{...basicBridge,wifiPicker:true},
    async wifiNetworks(){reads++;throw Error('fixture list unavailable')},
    async connect(input){
      received={...input}
      abort=new AbortController()
      panel.setDetectedPublisher(addresses[calls.start],abort.signal)
      calls.start++
    },
  }))
  const client=paired ? {handle:panel.handle,handleLoopback:panel.handlePaired} : panel
  const {byId,requests,refresh}=await openWizard(client)
  assert.equal(byId('wifi-select').disabled,paired)
  if (paired) {
    assert.match(byId('wifi-hint').textContent,/配对面板.*手动输入/)
    assert.equal((await get(client,'wifi-networks')).status,403)
  }
  await byId('wifi-select').fire('focus')
  await byId('scan').fire('click')
  await refresh()
  assert.equal(requests.includes('api/wifi-networks'),!paired)
  assert.equal(reads>0,!paired)
  byId('ssid').value=sec.ssid
  byId('ssid').fire('input')
  byId('resolution').value='720p'
  byId('control-route').value='sta'
  for (const address of addresses) {
    byId('wifi-password').value=sec.password
    await byId('connection-form').fire('submit')
    await refresh()
    assert.equal(received.ssid,sec.ssid)
    assert.equal(received.password,sec.password)
    assert.equal(received.publisher,undefined)
    assert.equal(byId('wizard').open,false)
    assert.equal(byId('publisher').value,address)
    assert.equal(byId('publisher-status').hidden,false)
    assert.ok(byId('publisher-status').textContent.includes(address))
    assert.equal(byId('wifi-password').value,'')
    if (calls.start===2) {
      abort.abort()
      await refresh()
      assert.equal(byId('publisher').value,'')
      assert.equal(byId('publisher-status').hidden,true)
    }
    await byId('stream-stop').fire('click')
    await refresh()
    assert.equal(byId('publisher').value,'')
    assert.equal(byId('publisher-status').hidden,true)
  }
  assert.equal(calls.start,2)
  assert.equal(requests.includes('api/confirm-publisher'),false)
})

test('bitrate slider exposes 1-20 Mbps range, adaptive mode switch, resolution suggestions and never posts RTMP settings for AP', async t=>{
  const p=createPocketPanel(),inputs=[]
  t.after(()=>p.close())
  p.bindConnection(controller(sideEffects(),{async connect(input){inputs.push({...input})}}))
  const {byId,refresh,html}=await openWizard(p)
  assert.match(html,/<input id="stream-bitrate" type="range" min="1000" max="20000" step="500" value="4000"/)
  assert.match(html,/<option value="1080p" selected>/)
  assert.match(html,/<option value="4k">4K \(2160p\)<\/option>/)
  assert.doesNotMatch(html,/Mimo 上限|超频/)
  const rate=byId('stream-bitrate'),profile=byId('resolution')
  const mode=byId('network-mode'),fixedBtn=byId('bitrate-mode-fixed'),adaptiveBtn=byId('bitrate-mode-adaptive')
  const change=(field,value)=>{field.value=value;field.fire('change')}
  async function submit(){
    await byId('scan').fire('click')
    await refresh()
    const pick=byId('candidates').children[0].children[0]
    pick.checked=true;pick.fire('change')
    byId('local-address').value='172.20.10.2'
    byId('control-route').value='sta'
    byId('ssid').value='mock'
    byId('stream-fps').value='30'
    await byId('connection-form').fire('submit')
    await refresh()
    await byId('stream-stop').fire('click')
    await refresh()
  }
  change(profile,'720p')
  assert.equal(rate.value,'3000')
  assert.equal(byId('stream-bitrate-value').textContent,'3 Mbps')
  await byId('bitrate-tick-10000').fire('click')
  assert.equal(rate.value,'10000')
  assert.equal(byId('bitrate-hint').dataset.warning,'true')
  await adaptiveBtn.fire('click')
  assert.equal(adaptiveBtn.getAttribute('aria-pressed'),'true')
  assert.equal(byId('stream-bitrate-value').textContent,'自适应 10 Mbps')
  change(profile,'480p')
  assert.equal(rate.value,'1500')
  assert.equal(adaptiveBtn.getAttribute('aria-pressed'),'true')
  change(profile,'1080p')
  assert.equal(rate.value,'4000')
  change(rate,'6000')
  await submit()
  assert.equal(inputs[0].bitrateKbps,6000)
  assert.equal(inputs[0].bitrateAdaptive,true)
  await fixedBtn.fire('click')
  change(rate,'1000')
  await submit()
  assert.equal(inputs[1].bitrateKbps,1000)
  assert.notEqual(inputs[1].bitrateAdaptive,true)
  await adaptiveBtn.fire('click')
  change(mode,'ap')
  assert.equal(rate.disabled,true)
  assert.equal(adaptiveBtn.disabled,true)
  assert.equal(byId('stream-fps').disabled,true)
  await submit()
  assert.equal(inputs[2].networkMode,'ap')
  for(const k of ['bitrateAdaptive','bitrateKbps','fps'])assert.equal(inputs[2][k],undefined)
})

test('joystick reversals, trailing input, returning to center and release never wait on an old vector',async t=>{
  const panel=createPocketPanel(),sent=[],waiting=[],stops=[]
  t.after(()=>panel.close())
  panel.display.onAction(a=>stops.push(a))
  panel.bindConnection(controller(sideEffects(),{capabilities:basicBridge}))
  const state=await (await get(panel,'state')).json()
  state.connection.stage='connected'
  const timers=new Map()
  let now=0,id=0,hold=false
  const tick=ms=>{
    now+=ms
    for(const [key,task] of timers)if(task.at<=now){timers.delete(key);task.fn()}
  }
  const {byId,refresh}=await openWizard({handle:panel.handle,handleLoopback:async req=>{
    const path=new URL(req.url).pathname
    if(path==='/api/state') return Response.json(state)
    if(path==='/api/device-control'){
      const {epoch,joystick:{x,y}}=await req.json()
      sent.push([epoch,x,y])
      if(hold && x)await new Promise(resolve=>waiting.push(resolve))
      return Response.json({})
    }
    return panel.handleLoopback(req)
  }},{performance:{now:()=>now},setTimeout(fn,ms){timers.set(++id,{fn,at:now+ms});return id},clearTimeout(key){timers.delete(key)}})
  const pad=byId('gimbal-joystick')
  pad.getBoundingClientRect=()=>({width:140,height:140,left:0,top:0})
  const fire=(ev,x)=>pad.fire(ev,{pointerId:9,clientX:70+x*50,clientY:70,button:0,pointerType:'mouse'})
  const flush=()=>new Promise(resolve=>setImmediate(resolve))
  const values=()=>sent.map(row=>row[1])
  fire('pointerdown',0)
  fire('pointermove',.5)
  await flush()
  assert.deepEqual(values(),[.5])
  tick(12);fire('pointermove',-.6)
  await flush()
  assert.deepEqual(values(),[.5,-.6])
  tick(2);fire('pointermove',-.8);fire('pointermove',-.9)
  tick(30);await flush()
  assert.deepEqual(values(),[.5,-.6,-.9])
  tick(200);await flush()
  assert.deepEqual(values(),[.5,-.6,-.9,-.9])
  fire('pointermove',-.6);fire('pointermove',0)
  tick(240);await flush()
  assert.deepEqual(values().slice(4),[0])
  hold=true
  fire('pointermove',.8);await flush()
  tick(40);fire('pointermove',-.7);await flush()
  assert.equal(values().at(-1),.8)
  fire('pointerup',-.7);await flush()
  assert.deepEqual(stops,['steerStop'])
  waiting.shift()();await flush();tick(500);await flush()
  assert.deepEqual(values().slice(4),[0,.8])
  hold=false
  fire('pointerdown',.6);await flush();fire('pointermove',0)
  fire('pointerup',0);await flush()
  assert.deepEqual(stops,['steerStop','steerStop'])
  fire('pointerdown',.6);await flush();fire('pointermove',.9)
  state.epoch++;state.revision++;await refresh()
  tick(300);await flush()
  assert.deepEqual(values().slice(6),[.6,0,.6])
  assert.equal(timers.size,0)
})

test('late motion cannot overtake a release, center vector or manual brake on another request', async t=>{
  const panel=createPocketPanel(), actions=[], calls=[]
  t.after(()=>panel.close())
  panel.display.onAction(action=>actions.push(action))
  panel.bindDeviceControl(async req=>{ calls.push(req); return {applied:[],status:{}} })
  const {epoch}=await (await get(panel,'state')).json()
  const vector=(x,i,tab='abc')=>post(panel,'device-control',{scope:'gimbal',epoch,joystick:{x,y:0},steerOrder:[tab,i]})
  const button=(action,i)=>post(panel,'action',{action,epoch,steerOrder:['abc',i]})
  assert.equal((await vector(1,1)).status,200)
  assert.equal((await button('steerStop',3)).status,204)
  assert.equal((await vector(1,2)).status,409)
  assert.equal((await button('steerRight',2)).status,409)
  assert.equal((await vector(0,5)).status,200)
  assert.equal((await vector(-1,4)).status,409)
  assert.equal((await vector(-1,1,'def')).status,200)
  assert.equal((await post(panel,'device-control',{epoch,scope:'gimbal',action:'stop_gimbal',steerOrder:['abc',7]})).status,200)
  assert.equal((await vector(-1,6)).status,409)
  assert.equal((await button('steerStop',3)).status,204)
  assert.equal((await vector(1,8)).status,200)
  assert.deepEqual(actions,['steerStop','steerStop'])
  assert.deepEqual(calls.map(r=>r.joystick?.x??r.action),[1,0,-1,'stop_gimbal',1])
  assert(calls.every(c=>!('steerOrder' in c)))
})

test('panel displays battery charging indicator and supports dragging the floating preview window', async t => {
  const panel = createPocketPanel()
  t.after(() => panel.close())
  panel.display.update({
    muted: false, watching: false, layout: 'viewfinder', previewVisible: true, subtitle: '',
    expressionImage: null, cardImage: null, previewId: 'live',
    ble: 'connected', rtmp: 'streaming', dsh: 'connected', model: 'unknown', activeInputs: ['camera_mic'],
    sta: 'connected', privacyPaused: false,
  })
  panel.setPreview('live', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9))
  panel.telemetry({
    device: {
      batteryPercent: 12, batteryCharging: true, temperatureC: 48.5, overheat: false,
      voltageMv: 4057, currentMa: 2252, gimbalMode: 'follow', yawRelativeDeg: 0,
      recording: false, playback: false, captureMode: 'livestream', sdPresent: true, presets: [],
    },
  })
  const { byId, refresh } = await openWizard(panel, { innerWidth: 500, innerHeight: 800 })
  const bat = byId('battery')
  assert.equal(bat.textContent, '⚡ 12%')
  assert.equal(bat.dataset.charging, 'true')
  assert.equal(bat.dataset.alarm, 'false')
  assert.match(byId('battery-chip').title, /充电中.*4\.06 V.*\+2252 mA/)

  // Unplugging USB power turns off charging and raises low-battery alarm at 12%.
  panel.telemetry({
    device: {
      batteryPercent: 12, batteryCharging: false, temperatureC: 48.0, overheat: false,
      voltageMv: 3650, currentMa: -800, gimbalMode: 'follow', yawRelativeDeg: 0,
      recording: false, playback: false, captureMode: 'livestream', sdPresent: true, presets: [],
    },
  })
  await refresh()
  assert.equal(bat.textContent, '12%')
  assert.equal(bat.dataset.charging, 'false')
  assert.equal(bat.dataset.alarm, 'true')

  // Pin floating preview and verify drag + clamping + trailing click suppression.
  const img = byId('preview')
  img.hidden = false
  const surface = byId('preview-surface')
  surface.style = {}
  surface.getBoundingClientRect = () => ({ left: 260, top: 10, width: 220, height: 124 })
  byId('preview-pin').fire('click')
  assert.equal(surface.dataset.floating, 'true')

  surface.fire('pointerdown', { pointerId: 3, button: 0, pointerType: 'mouse', clientX: 300, clientY: 50 })
  surface.fire('pointermove', { pointerId: 3, clientX: 120, clientY: 250 })
  assert.equal(surface.dataset.dragging, 'true')
  assert.equal(surface.style.left, '80px')
  assert.equal(surface.style.top, '210px')
  assert.equal(surface.style.right, 'auto')
  // Clamp to viewport bounds when dragged far past bottom-right.
  surface.fire('pointermove', { pointerId: 3, clientX: 900, clientY: 1200 })
  assert.equal(surface.style.left, '272px')
  assert.equal(surface.style.top, '668px')
  surface.fire('pointerup', { pointerId: 3 })
  assert.equal(surface.dataset.dragging, 'false')

  // Trailing click right after drag must NOT close the floating window.
  byId('preview-return').fire('click')
  assert.equal(surface.dataset.floating, 'true')

  // Clicking 框选跟随 while PiP is pinned unpins the floating preview immediately.
  panel.display.onAction(() => {})
  await refresh()
  byId('track-toggle').fire('click')
  assert.equal(surface.dataset.floating, 'false')
})

test('soft-boundary amber pill, joystick JSON fault preservation, merged rate+curve sync, and pointerId isolation', async t => {
  const panel = createPocketPanel()
  t.after(() => panel.close())
  const actions = [], controlReqs = []
  panel.bindDeviceControl(async req => {
    controlReqs.push(req)
    if (req.scope === 'gimbal' && 'joystick' in req) {
      throw new Error('云台已到达右限位，请向反方向移动或点击回中。')
    }
    return { applied: ['ok'], status: { ble: 'connected', rtmp: 'streaming', control: 'sta', activeInputs: ['camera_mic'], dsh: 'registered', modelLink: 'online', model: 'image', attitude: null, batteryPercent: 80, temperatureC: 35, overheat: false, rotationSpeedDegPerSec: req.input?.rotationSpeedDegPerSec ?? 60, steerCurve: req.input?.steerCurve ?? 'progressive' } }
  })
  // Open panel while disconnected (interactive=false) so pre-connect rate & curve are buffered locally.
  const { byId, refresh } = await openWizard(panel, { performance, setTimeout, clearTimeout })

  // Pre-connect: change BOTH speed (90°/s) and curve (linear) before connecting.
  const rateSlider = byId('gimbal-rate-slider')
  rateSlider.value = '90'
  rateSlider.fire('change', { target: rateSlider })
  byId('panel').fire('click', {
    target: { closest: sel => sel === 'button[data-steer-curve]' ? { disabled: false, dataset: { steerCurve: 'linear' } } : null },
  })
  assert.equal(controlReqs.length, 0)

  // Now connect (interactive becomes true) and push softLimitAxes without hardware limit bit.
  panel.display.onAction(a => actions.push(a))
  panel.display.update({
    ...panel.snapshot(), ble: 'connected', sta: 'connected', rtmp: 'streaming', previewId: 'live',
  })
  panel.telemetry({
    attitude: { yawDeg: 57, pitchDeg: 0, rollDeg: 0, blocked: false, limit: false },
    device: {
      batteryPercent: 80, temperatureC: 36, overheat: false, voltageMv: 3900, currentMa: -400,
      gimbalMode: 'follow', yawRelativeDeg: 57, limitAxes: [], softLimitAxes: ['yaw'],
      recording: false, playback: false, captureMode: 'livestream', sdPresent: true, presets: [],
      rotationSpeedDegPerSec: 60, steerCurve: 'progressive',
    },
  })
  await refresh()
  await new Promise(r => setImmediate(r))

  // Merged speed + curve sync must send BOTH fields in one single POST.
  assert.equal(controlReqs.length, 1)
  assert.deepEqual(controlReqs[0], { scope: 'gimbal', input: { rotationSpeedDegPerSec: 90, steerCurve: 'linear' } })

  // Soft-boundary shows amber pill on #alarm-limit without hardware alarm.
  assert.equal(byId('alarm-limit').hidden, false)
  assert.equal(byId('alarm-limit').dataset.soft, 'true')
  assert.equal(byId('limit').textContent, '软边界')

  // Hardware limit overrides soft-boundary with red 触发.
  panel.telemetry({ attitude: { yawDeg: 58, pitchDeg: 0, rollDeg: 0, blocked: false, limit: true } })
  await refresh()
  assert.equal(byId('alarm-limit').dataset.soft, 'false')
  assert.equal(byId('limit').textContent, '触发')

  // Joystick rejection preserves server JSON message and does NOT emit clobbering steerStop.
  const pad = byId('gimbal-joystick')
  pad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 120 })
  actions.length = 0
  pad.fire('pointerdown', { pointerId: 7, button: 0, pointerType: 'mouse', clientX: 110, clientY: 60 })
  await new Promise(r => setTimeout(r, 30))
  assert.match(byId('device-ctrl-status').textContent, /云台已到达右限位/)
  assert.equal(actions.includes('steerStop'), false)

  // Unrelated second-finger pointerup on main must not terminate an active joystick pointer.
  pad.fire('pointerdown', { pointerId: 11, button: 0, pointerType: 'touch', clientX: 60, clientY: 60 })
  assert.equal(pad.dataset.dragging, 'true')
  byId('panel').fire('pointerup', { pointerId: 99 })
  assert.equal(pad.dataset.dragging, 'true')
  pad.fire('pointerup', { pointerId: 11 })
  assert.equal(pad.dataset.dragging, 'false')
})

test('workbench renders one-click reconnect button and AI reconnect visibility banner only on local main panel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-use-gui-reconnect-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = fakeSavedWifiStore(dir)
  await store.save('Home-5G', 'secret-pass')
  await store.saveReconnectProfile('Home-5G', {
    deviceKey: target, deviceName: 'OsmoPocket3', localAddress: '172.20.10.2',
    resolution: '720p', controlRoute: 'sta', savedAt: new Date().toISOString(),
  })

  const calls = sideEffects()
  const hold = Promise.withResolvers()
  const panel = createPocketPanel()
  t.after(() => panel.close())
  panel.bindConnection(controller(calls, {
    capabilities: { ...basicBridge, wifiStore: true },
    getSavedWifi: () => ({ ssid: 'Home-5G', hasPassword: true, savedAt: new Date().toISOString() }),
    getReconnectProfile: () => ({ deviceName: 'OsmoPocket3', resolution: '720p', controlRoute: 'sta', savedAt: new Date().toISOString() }),
    async reconnect() { await hold.promise },
  }))

  const { byId, refresh } = await openWizard(panel)
  const quick = byId('quick-reconnect')
  const banner = byId('reconnect-banner')
  assert.equal(quick.hidden, false)
  assert.equal(quick.disabled, false)
  assert.match(quick.textContent, /OsmoPocket3.*720p/)
  assert.equal(banner.hidden, true)

  const pending = quick.fire('click')
  await new Promise(r => setImmediate(r))
  await refresh()
  assert.equal(banner.hidden, false)
  assert.match(banner.textContent, /一键重连/)
  assert.equal(quick.disabled, true)
  hold.resolve()
  await pending
  await refresh()
  assert.equal(banner.hidden, true)

  // Paired audience never sees quick-reconnect or reconnect-banner.
  const pairedPage = await openWizard({ handleLoopback: req => panel.handlePaired(req), handle: req => panel.handle(req) })
  assert.equal(pairedPage.byId('quick-reconnect').hidden, true)
  assert.equal(pairedPage.byId('reconnect-banner').hidden, true)
})
