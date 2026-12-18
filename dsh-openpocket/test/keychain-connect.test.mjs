import assert from 'node:assert/strict'
import test from 'node:test'
import { runConsole } from '../bin/openpocket-console.mjs'
import { createPocketConsole } from '../lib/console.js'

const origin='http://127.0.0.1:39124'
const deviceId='00000000-0000-4000-8000-000000000031'
const form={deviceId,localAddress:'192.168.1.2',ssid:'synthetic-hotspot',password:'',
  resolution:'480p',controlRoute:'ble',requireNewPairing:false}
const fromKeychain='Keychain synthetic value'
const manual='Manual synthetic value'
function request(path, body) {
  return new Request(origin+'/api/'+path,body===undefined ? {} : {method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json','X-OpenPocket-Action':'1'},body:JSON.stringify(body)})
}

async function fixture(t,{lookup,start=async()=>{},release=async()=>{}}) {
  const lines=[], calls=[]
  let panel
  const consolePanel=await runConsole({},async(host,options)=>{
    panel=host.panel
    host.startOnBridge=(device,platform,hooks)=>{calls.push('start');return start(device,platform,hooks)}
    return createPocketConsole(host,options,{
      defaultHelper:()=>'/synthetic/helper',
      interfaces:()=>[],wifiNetworks:async()=>[],
      discover:async()=>{calls.push('scan');return [{id:deviceId,name:'Synthetic Pocket',rssi:-56}]},
      wifiPassword:(ssid,signal)=>{calls.push('keychain');return lookup(ssid,signal)},
      launch:async(_path,choice)=>{
        calls.push('launch')
        assert.equal(Object.hasOwn(choice,'password'),false)
        return {bridge:{},async close(){calls.push('release');await release()}}
      },
      listen:async()=>({url:origin,close:async()=>{}}),
    })
  },line=>lines.push(line))
  t.after(()=>consolePanel.close())
  const get=path=>panel.handleLoopback(request(path))
  const post=(path,body)=>panel.handleLoopback(request(path,body))
  const state=async()=>(await get('state')).json()
  const scan=async()=>(await post('scan',{generation:(await state()).connection.generation})).json()
  async function connect(extra={}) {
    const {generation,scanGeneration}=(await state()).connection
    return post('connect',{...form,generation,scanGeneration,...extra})
  }
  // Observe the same event stream as a loopback browser across pending, success and failure.
  const ctrl=new AbortController()
  const events=await panel.handleLoopback(new Request(origin+'/api/events',{signal:ctrl.signal}))
  const eventText=events.text()
  t.after(()=>ctrl.abort())
  return {panel,calls,lines,get,post,state,scan,connect,async finishEvents(){ctrl.abort();return eventText}}
}

function assertPrivate(value) {
  for(const text of [fromKeychain,manual,form.ssid,'synthetic stderr','/usr/bin/security','useKeychainPassword']) {
    assert.equal(value.includes(text),false)
  }
}

test('only a valid local opt-in connect prompts before helper launch and clears host credentials on success',async t=>{
  const began=Promise.withResolvers(), approved=Promise.withResolvers()
  let passed
  const f=await fixture(t,{lookup(ssid,signal){
    assert.equal(ssid,form.ssid)
    assert.equal(signal.aborted,false)
    began.resolve()
    return approved.promise
  },async start(input){
    passed=input
    assert.equal(input.password,fromKeychain)
    assert.equal(input.ssid,form.ssid)
  }})
  await f.get('state');await f.get('wifi-networks');await f.get('interfaces')
  assert.equal((await f.connect({useKeychainPassword:true})).status,400)
  const scanned=await f.scan()
  assert.equal((await f.panel.handle(request('connect',{...form,...scanned,useKeychainPassword:true}))).status,403)
  for(const fields of [{useKeychainPassword:1},{useKeychainPassword:'true'},{useKeychainPassword:null},
    {useKeychainPassword:true,password:manual},{useKeychainPassword:true,ssid:'invalid\0ssid'}]) {
    assert.equal((await f.connect(fields)).status,400)
  }
  assert.deepEqual(f.calls,['scan'])
  const pending=f.connect({useKeychainPassword:true})
  await began.promise
  const waiting=await f.state()
  assert.equal(waiting.connection.stage,'keychain')
  assert.ok(f.lines.includes('[OpenPocket] keychain'))
  assert.deepEqual(f.calls,['scan','keychain'])
  assert.equal((await f.connect({useKeychainPassword:true})).status,409)
  approved.resolve(fromKeychain)
  const response=await pending
  assert.equal(response.status,204)
  assert.deepEqual(f.calls,['scan','keychain','launch','start'])
  assert.deepEqual([passed.ssid,passed.password],['',''])
  const ready=await f.state()
  const events=await f.finishEvents()
  assert.ok(events.includes('"stage":"keychain"'))
  assertPrivate(JSON.stringify([waiting,ready,await response.text(),events,f.lines,f.panel.snapshot()]))
})

test('denied authorization stays local and preserves the selected camera for immediate manual retry',async t=>{
  const f=await fixture(t,{async lookup(){throw Error('/usr/bin/security synthetic stderr '+form.ssid+fromKeychain)},
    async start(device){assert.equal(device.password,manual)}})
  const scanned=await f.scan()
  const denied=await f.connect({useKeychainPassword:true})
  assert.equal(denied.status,503)
  const fault=await denied.json(), failed=await f.state()
  assert.equal(fault.code,'WIFI_KEYCHAIN_UNAVAILABLE')
  assert.equal(fault.stage,'wifi-keychain')
  assert.match(fault.message,/取消勾选后手动输入密码/)
  assert.deepEqual(failed.connection.error,fault)
  assert.equal(failed.connection.scanGeneration,scanned.scanGeneration)
  assert.ok(f.lines.includes('[OpenPocket] wifi-keychain WIFI_KEYCHAIN_UNAVAILABLE '+fault.message))
  assert.deepEqual(f.calls,['scan','keychain'])
  const retry=await f.connect({useKeychainPassword:false,password:manual})
  assert.equal(retry.status,204)
  assert.deepEqual(f.calls,['scan','keychain','launch','start'])
  assertPrivate(JSON.stringify([fault,failed,await f.state(),await retry.text(),await f.finishEvents(),f.lines]))
})

test('host startup failure clears the exact credential object before waiting for helper release',async t=>{
  const released=Promise.withResolvers(), closing=Promise.withResolvers()
  let passed
  const f=await fixture(t,{async lookup(){return fromKeychain},
    async start(input){passed=input;throw Error(fromKeychain)},
    async release(){closing.resolve();await released.promise}})
  await f.scan()
  const pending=f.connect({useKeychainPassword:true})
  await closing.promise
  try {assert.deepEqual([passed.ssid,passed.password],['',''])}
  finally {released.resolve()}
  const response=await pending
  assert.equal(response.status,503)
  assertPrivate(JSON.stringify([await response.json(),await f.state(),await f.finishEvents(),f.lines]))
})

test('stopping a pending lookup discards its late answer and permits manual connect on the same scan',async t=>{
  const began=Promise.withResolvers(), late=Promise.withResolvers()
  const f=await fixture(t,{lookup(_ssid,signal){began.resolve(signal);return late.promise},
    async start(device){assert.equal(device.password,manual)}})
  await f.scan()
  const pending=f.connect({useKeychainPassword:true})
  const signal=await began.promise
  const stop=await f.post('stop',{})
  assert.equal(signal.aborted,true)
  assert.equal(stop.status,204)
  assert.equal((await pending).status,409)
  assert.deepEqual(f.calls,['scan','keychain'])
  const retry=f.connect({password:manual})
  late.resolve(fromKeychain)
  assert.equal((await retry).status,204)
  assert.deepEqual(f.calls,['scan','keychain','launch','start'])
  assertPrivate(JSON.stringify([await f.state(),await f.finishEvents(),f.lines]))
})
