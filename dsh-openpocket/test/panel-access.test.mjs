import assert from 'node:assert/strict'
import test from 'node:test'
import {EventEmitter} from 'node:events'
import {createPocketPanel} from '../lib/ui-server.js'
import {bindPocketCommands} from '../lib/pocket-command.js'
import {consoleSupport} from '../lib/platform.js'

const origin='http://127.0.0.1:31120', prefix='/p/'+'a'.repeat(64)+'/'
const target='00000000-0000-4000-8000-000000000001'
const headers={origin,'content-type':'application/json','x-openpocket-action':'1'}
const request=(path,body)=>new Request(origin+'/api/'+path,body?{method:'POST',headers,body:JSON.stringify(body)}:{})
const tick=()=>new Promise(resolve=>setImmediate(resolve))

function fixture(t) {
  const panel=createPocketPanel(),calls=[]
  const saved={ssid:'synthetic-known-network',hasPassword:true,savedAt:'',password:'unlisted-fixture-field'}
  panel.bindConnection({
    async scan(){calls.push('scan');return [{id:target,name:'fixture',rssi:-50}]},
    async interfaces(){return [{name:'private-device',address:'192.168.2.1'}]},
    async connect(){calls.push('connect')}, async stop(){calls.push('stop')},
    getSavedWifi:()=>saved,
    getDebugAccess:()=>({enabled:false,leaseFile:'/fixture/private-folder/debug-session.json',expiresAt:null,ttlMinutes:30}),
    async setDebugAccess(){throw Error('permission denied /fixture/private-folder/debug-session.json')},
    getLocalStream:()=>({enabled:true,mjpegUrl:'synthetic-stream-url'}),
    async setLocalStream(){calls.push('setLocalStream')},
  })
  panel.display.onAction(action=>calls.push(action))
  panel.bindDeviceControl(async req=>{
    calls.push(req)
    return {applied:[],status:{cameraParams:{iso:800,audioParamHex:'fixture-raw',hardwareSyncedKeys:['iso','audioParamHex']}}}
  })
  t.after(()=>panel.close())
  return {panel,calls}
}

for (const platform of ['darwin','win32']) test(`paired sidebar verifies pairing and external Origin before serving the private prefix (${platform})`,async t=>{
  const {panel,calls}=fixture(t)
  let paired=false,handler,command,active='session-fixture-a'
  const services={
    webServer:{register(route){handler=route.handler;return ()=>{}}},
    remoteWebUiPairing:{isPairedDevice:()=>paired},
  }
  const owners=[]
  const connection=platform==='win32'?{fetch:{register(){return async()=>{}}}}:undefined
  const mac=bindPocketCommands({commands:{register(c){command=c}},connection,get:key=>services[key]},
    {panel,getSessionScope:()=> 'shared',activeSessionId:()=>active},{helperPath:'/synthetic/helper'},{
      support:consoleSupport(platform),async listen(_,options){owners.push(options.sessionId);return {url:origin+prefix,async close(){}}},async open(){assert.equal(platform,'darwin')},
    })
  t.after(()=>mac.dispose())
  panel.setSessionScope('shared')
  async function open(id){
    const result=await command.handler({agent:{id},rawInput:'',signal:AbortSignal.timeout(5000)})
    assert.equal(result.kind,'success')
  }
  await open(active)
  function route(part,body,patch={}){
    const req={method:body?'POST':'GET',headers:{...headers,host:'panel.example.invalid',
      'sec-fetch-site':'same-origin',origin:'https://panel.example.invalid',...patch},
      url:'/sidebar/openpocket'+prefix+'api/'+part,socket:{remoteAddress:'127.0.0.1'},
      async *[Symbol.asyncIterator](){yield new TextEncoder().encode(JSON.stringify(body))}}
    return new Promise((resolve,reject)=>{
      let status,text=''
      const res=Object.assign(new EventEmitter(),{
        writeHead(s){status=s},write(v){text+=new TextDecoder().decode(v);return true},
        end(){resolve({status,text})},destroy(){reject(Error('Unexpected proxy failure'))},
      })
      handler(req,res)
    })
  }
  assert.equal((await route('state')).status,403)
  paired=true
  for(const part of ['state?v=1','preview?v=2&extra=1','preview?v=NaN','preview?v=-1','preview?token=1']){
    assert.equal((await route(part)).status,404,part)
  }
  for(const patch of [{origin:'https://other.invalid'},{origin:'null'},{origin:['https://panel.example.invalid','null']},{'sec-fetch-site':'cross-site'},
    {'sec-fetch-site':'same-site'},{origin:undefined,'sec-fetch-site':undefined}]){
    assert.equal((await route('scan',{generation:0},patch)).status,403)
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(JSON.parse((await route('interfaces')).text),[{name:'本机',address:'192.168.2.1'}])
  const scan=await route('scan',{generation:0})
  assert.equal(scan.status,200)
  const generation=JSON.parse(scan.text).generation
  const input={generation,deviceId:target,localAddress:'192.168.2.1',controlRoute:'ble',
    resolution:'720p',requireNewPairing:true,ssid:'synthetic-hotspot',password:''}
  for(const flag of ['autoSwitchWifi','useKeychainPassword','useSavedWifi','rememberWifi','restoreSsid']){
    assert.equal((await route('connect',{...input,[flag]:flag==='restoreSsid'?'fixture':true})).status,403,flag)
  }
  assert.equal((await route('connect',input)).status,204)
  assert.deepEqual(calls,['scan','connect'])
  await open('session-fixture-b')
  active=undefined
  await open('session-fixture-b')
  assert.deepEqual(owners,['session-fixture-a'])
  const state=JSON.parse((await route('state')).text)
  assert.equal(state.sessionScope,'shared')
  assert.equal(state.handedOff,true)
  assert.doesNotMatch(JSON.stringify(state),/session-fixture/)
})

test('state, events and privileged operations use distinct main, paired and debug permissions',async t=>{
  const {panel,calls}=fixture(t)
  panel.display.update({...panel.snapshot(),subtitle:'private-caption',cardImage:'private-card'})
  const main=await (await panel.handleLoopback(request('state'))).json()
  assert.equal(main.savedWifi.ssid,'synthetic-known-network')
  assert.doesNotMatch(JSON.stringify(main),/private-folder|unlisted-fixture-field/)
  const accessError=await panel.handleLoopback(request('debug-access',{enabled:true}))
  assert.equal(accessError.status,400)
  assert.doesNotMatch(await accessError.text(),/private-folder|debug-session/)
  assert.doesNotMatch(await (await panel.handleLoopback(request('saved-wifi'))).text(),/unlisted-fixture-field/)
  for(const audience of ['paired','debug']){
    const handle=req=>audience==='paired'?panel.handlePaired(req):panel.handleLoopback(req,true)
    const state=await (await handle(request('state'))).json()
    const events=(await handle(request('events'))).body.getReader()
    const text=new TextDecoder().decode((await events.read()).value)
    await events.cancel()
    assert.equal(state.audience,audience)
    assert.deepEqual(JSON.parse(text.match(/^data: (.*)$/m)[1]),state)
    if(audience==='paired'){
      // Only this boolean capability is public to the paired operator, never the lease.
      assert.equal(state.connection.capabilities.debugAccess,false)
      delete state.connection.capabilities.debugAccess
    }
    assert.doesNotMatch(JSON.stringify(state),/synthetic-known-network|private-folder|unlisted-fixture-field|synthetic-stream-url|leaseFile|expiresAt|ttlMinutes|savedWifi|reconnectProfile|reconnectNotice|debugAccess|localStream|private-caption|hasCard/)
    assert.equal((await handle(request('card'))).status,403)
    const denied=['wifi-networks','saved-wifi','reconnect','debug-access','local-stream','diagnostics/clear']
    if(audience==='paired')denied.push('diagnostics')
    else denied.push('connect','interfaces','scan')
    for(const route of denied){
      assert.equal((await handle(request(route))).status,403,route)
      assert.equal((await handle(request(route,{enabled:true}))).status,403,route)
    }
  }
  const debug=(path,data)=>panel.handleLoopback(request(path,{epoch:main.epoch,...data}),true)
  for (const action of ['togglePrivacy','startWatch','inputCamera','inputUser','inputBoth','mute']){
    assert.equal((await debug('action',{action})).status,403)
  }
  assert.equal((await debug('device-control',{scope:'privacy',paused:false})).status,403)
  assert.equal((await debug('device-control',{scope:'camera',action:'record_start'})).status,403)
  assert.deepEqual(calls,[])
  const reply=await debug('device-control',{scope:'privacy',paused:true})
  assert.equal(reply.status,200)
  assert.deepEqual((await reply.json()).status.cameraParams,{iso:800,hardwareSyncedKeys:['iso']})
  assert.deepEqual(calls,[{scope:'privacy',paused:true}])
  const restore=await panel.handlePaired(request('device-control',{epoch:main.epoch,scope:'privacy',paused:false}))
  assert.equal(restore.status,200)
})

test('diagnostic clear waits for the sink and reports failures without returning raw errors',async t=>{
  const {panel}=fixture(t), gate=Promise.withResolvers()
  const sink=Object.assign(()=>{}, {clear:()=>gate.promise})
  panel.diagnostics.onRecord(sink)
  panel.diagnostics.record('info','session','session.test',{
    model:'fixture-model',provider:'fixture-provider',deviceId:'fixture-id',localAddress:'192.168.1.2',
    ssidBytes:7,pwdBytes:8,other:'192.168.10.3',safe:true,
  })
  assert.deepEqual(panel.diagnostics.snapshot().entries[0].fields,{safe:true})
  let done=false
  const pending=panel.handleLoopback(request('diagnostics/clear',{})).then(r=>{done=true;return r})
  await tick()
  assert.equal(panel.diagnostics.meta().count,0)
  assert.equal(done,false)
  gate.reject(Error('fixture-sensitive-failure'))
  const response=await pending
  assert.equal(response.status,500)
  assert.equal(await response.text(),'')
})
