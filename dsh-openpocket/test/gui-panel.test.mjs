import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { createPocketPanel } from '../lib/ui-server.js'
import { StartupError } from '../lib/startup-diagnostics.js'
import { loopbackHandler } from '../web/loopback.mjs'

const origin='http://127.0.0.1:31000', prefix='/p/'+'a'.repeat(64)+'/'
const target='00000000-0000-4000-8000-000000000005'
const sec={ssid:'transient-fixture-ssid',password:'假'.repeat(70)}
const headers={Origin:origin,'Content-Type':'application/json','X-OpenPocket-Action':'1'}
const get=(panel,route)=>panel.handleLoopback(new Request(origin+'/api/'+route))
const post=(panel,route,payload)=>panel.handleLoopback(new Request(origin+'/api/'+route,
  {method:'POST',headers,body:JSON.stringify(payload)}))
const setup=(generation,overrides={})=>({generation,deviceId:target,localAddress:'192.168.2.1',
  ...sec,controlRoute:'ble',resolution:'720p',requireNewPairing:true,...overrides})
const sideEffects=()=>({scan:0,start:0,stop:0})
function controller(count,patch={}) {
  return {async interfaces(){return [{name:'en0',address:'172.20.10.2'}]},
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
  const sse=await get(p,'events'),reader=sse.body.getReader()
  const initial=await readEvent(reader)
  assert.deepEqual(initial.connection,{available:true,stage:'idle',generation:0,scanGeneration:0})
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
  Object.assign(req,{url:route,method,headers:{host,origin:originHeader,'content-type':'application/json','x-openpocket-action':'1'}})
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
  assert.equal(res.headers.get('X-OpenPocket-Wifi-Security'),'wpa3')
  assert.equal(res.headers.get('X-OpenPocket-Wifi-Current-Hidden'),'0')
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

async function openWizard(panel) {
  const {readFile}=await import('node:fs/promises'),{runInNewContext}=await import('node:vm')
  class Element {
    dataset={};children=[];attrs={};listeners=new Map();value='';hidden=false;checked=false
    addEventListener(name,fn){this.listeners.set(name,fn)}
    fire(name){return this.listeners.get(name)?.({preventDefault(){}})}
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
  const action=html.match(/<span id="iphone-hotspot-action">([^<]+)<\/span>/)?.[1]
  byId('iphone-hotspot-action').textContent=action
  byId('wifi-hint').textContent=html.match(/<p id="wifi-hint"[^>]*>([^<]+)<\/p>/)?.[1]
  byId('wizard').querySelectorAll=()=>[byId('use-keychain-password'),byId('wifi-password')]
  const code=await readFile(new URL('../web/panel.mjs',import.meta.url),'utf8')
  // Only this in-memory DOM and HTTP transport are exposed. The page has no storage or console.
  runInNewContext(code,{document,fetch,EventSource,AbortSignal})
  await refresh();await new Promise(r=>setImmediate(r))
  return {byId,html,action,refresh,requests,stream,dropConnect(){dropNextConnect=true}}
}

test('web form loads networks and interfaces without scanning, selects or edits an SSID, and clears credentials on submit',async t=>{
  const panel=createPocketPanel(),count=sideEffects(),inputs=[]
  let failureCode
  panel.bindConnection(controller(count,{async wifiNetworks(){return {networks:[{ssid:'fixture network',current:false,saved:true}],
    security:'wpa3',currentHidden:true}},async connect(input){
    if (failureCode) throw new StartupError(failureCode)
    inputs.push({...input});panel.setProgress('pairing')
  }}));t.after(()=>panel.close())
  const {byId,html,action,refresh,requests,stream,dropConnect}=await openWizard(panel)
  assert.ok(!html.includes('id="publisher-check"'))
  assert.ok(!html.includes('id="confirm-publisher"'))
  assert.match(action,/iPhone.*解锁.*「设置 → 个人热点」.*「配对并起播」/)
  assert.match(html,/<p id="iphone-hotspot-hint"[^>]*>.*约 90 秒.*Mac.*Pocket 3.*搜不到/)
  assert.match(html,/<button[^>]*id="pair"[^>]*aria-describedby="iphone-hotspot-hint"/)
  assert.deepEqual(requests,['api/interfaces','api/wifi-networks']);assert.equal(count.scan,0)
  assert.equal(byId('local-address').value,'172.20.10.2')
  const picker=byId('wifi-select')
  assert.equal(picker.children[0].textContent,'fixture network')
  assert.equal(byId('wifi-security-warning').hidden,false)
  assert.match(byId('wifi-hint').textContent,/仅显示已保存.*空格/)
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

test('Keychain checkbox clears manual input, requests access only on pair, and permits manual retry',async t=>{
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
  assert.match(html,/<label>Wi-Fi 密码<input[^>]*><\/label>\s*<label class="toggle"><input type="checkbox" id="use-keychain-password">起播时从 macOS 钥匙串申请密码<\/label>/)
  assert.match(byId('wifi-hint').textContent,/仅显示已保存.*可手动输入.*点击「配对并起播」.*不会写入磁盘或传回网页/)
  const choice=byId('use-keychain-password'), password=byId('wifi-password'), picker=byId('wifi-select')
  assert.equal(choice.checked,false)
  assert.equal(password.disabled,false)
  password.value='discarded manual input'
  choice.checked=true;choice.fire('change')
  assert.equal(password.value,'');assert.equal(password.disabled,true)
  assert.equal(password.placeholder,'将在起播时弹出 macOS 钥匙串授权')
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
  assert.equal(byId('connection-progress').textContent,'钥匙串授权失败')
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

test('inferred STA publisher requires the exact local click and stop, abort or close cancel pending confirmation',async()=>{
  for (const ending of ['confirm','stop','abort','close']) {
    const p=createPocketPanel(), calls=sideEffects(), abort=new AbortController()
    const address='192.168.2.156'
    let waiting
    const ready=new Promise(resolve=>{waiting=resolve})
    p.bindConnection(controller(calls,{async connect(){
      const permission=p.confirmPublisher(address,abort.signal)
      waiting()
      await permission;calls.start++
    }}))
    const scan=await (await post(p,'scan',{generation:0})).json()
    const attempt=post(p,'connect',setup(scan.generation,{controlRoute:'sta'}))
    await ready
    const {generation,pendingPublisher}=((await (await get(p,'state')).json()).connection)
    assert.equal(pendingPublisher,address);assert.equal(calls.start,0)
    const publicState=await (await p.handle(new Request(origin+'/api/state'))).text()
    assert.ok(!publicState.includes(address))
    const privateReader=(await get(p,'events')).body.getReader()
    assert.equal((await readEvent(privateReader)).connection.pendingPublisher,address)
    await privateReader.cancel()
    assert.equal((await post(p,'confirm-publisher',{address,generation:generation-1})).status,409)
    assert.equal((await post(p,'confirm-publisher',{generation,address:'192.168.2.155'})).status,409)
    assert.equal((await post(p,'confirm-publisher',{generation,address,extra:true})).status,409)
    if (ending==='confirm') {
      assert.equal((await post(p,'confirm-publisher',{generation,address})).status,204)
      assert.equal((await attempt).status,204);assert.equal(calls.start,1)
      assert.equal((await post(p,'confirm-publisher',{generation,address})).status,409)
    } else {
      if(ending==='stop') await post(p,'stop',{})
      if(ending==='abort') abort.abort()
      if(ending==='close') p.close()
      assert.ok((await attempt).status>=400);assert.equal(calls.start,0)
      assert.ok((await post(p,'confirm-publisher',{generation,address})).status>=400)
    }
    p.close()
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
  // Strict bounds protection on /api/device-control rotationSpeedDegPerSec (5..90 deg/s).
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', rotationSpeedDegPerSec: 4.9 })).status, 400)
  assert.equal((await post(p, 'device-control', { epoch: st.epoch, scope: 'gimbal', rotationSpeedDegPerSec: 91 })).status, 400)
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
  assert.match(html, /id="gimbal-rate-slider"[^>]*min="5"[^>]*max="90"/)
  for (const preset of ['10', '30', '60', '90']) {
    assert.ok(html.includes(`data-rate-preset="${preset}"`), `missing preset ${preset}`)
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
