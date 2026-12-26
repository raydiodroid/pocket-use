import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough,Writable} from 'node:stream'
import {createPocketHost,mockBridge} from '../lib/index.js'
import {createPocketConsole} from '../lib/console.js'
import {resolveConsoleIO} from '../lib/platform.js'
import {createDesktopBridge,checkSelection} from '../lib/desktop-bridge.js'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {validConnection} from '../lib/panel-validate.js'
import {validateStreamConfig} from '../lib/stream-config.js'
import {usbRndisInterfaces} from '../native/interfaces.mjs'
import {openWindowsPort,windowsConsoleIO} from '../native/windows.mjs'
import {encodeDuml} from '../lib/duml.js'
import {socketPeer} from './fixtures/sta-peer.mjs'

const localAddress='192.168.42.3', peer='192.168.42.2', networkMode='usb_rndis'
const selection={enable:true,deviceId:networkMode,localAddress}
const form={generation:0,localAddress,networkMode}
const signal=()=>new AbortController().signal
const origin='http://127.0.0.1:31530'
const request=(path,body)=>new Request(origin+'/api/'+path,body?{method:'POST',body:JSON.stringify(body),
  headers:{origin,'content-type':'application/json','x-openpocket-action':'1'}}:{})
const turn=()=>new Promise(resolve=>setImmediate(resolve))

test('wired detection accepts only external host addresses on the camera /24 and respects an explicit denial',async()=>{
  const adapter=(address,extra={})=>({family:'IPv4',internal:false,address,netmask:'255.255.255.0',...extra})
  const candidates={wired:[adapter(localAddress)],other:[
    adapter('192.168.42.1',{internal:true}),adapter('192.168.42.4',{netmask:'255.255.0.0'}),
    adapter('192.168.42.5',{cidr:'192.168.42.5/25'}),adapter('192.168.42.0'),adapter('192.168.42.255'),
    adapter('192.168.42.06'),adapter('192.168.43.1'),adapter('192.168.2.1'),adapter('10.1.2.3'),
  ]}
  const rows=usbRndisInterfaces(candidates)
  assert.deepEqual(rows,[{name:'wired',address:localAddress}])
  assert.deepEqual(usbRndisInterfaces({...candidates,loop:[adapter(peer)]}),[])
  const io={defaultHelper:()=>'/fixture',launch(){},discover(){},interfaces:()=>rows}
  const granted=await resolveConsoleIO({},io)
  assert.equal(granted.capabilities.usbRndis,true)
  assert.equal((await resolveConsoleIO({},{...io,capabilities:{...granted.capabilities,usbRndis:false}})).capabilities.usbRndis,false)
  assert.equal((await resolveConsoleIO({},{...io,interfaces:()=>{throw Error()}})).capabilities.usbRndis,false)
})

test('USB form and stream validation never inherit a wireless selection, credentials, copying or pairing',()=>{
  const check=patch=>validConnection({...form,...patch},new Set(['scanned']))
  assert.equal(check({}).controlRoute,'sta')
  assert.equal(check({}).deviceId,networkMode)
  for(const patch of [{localAddress:peer},{localAddress:'192.168.2.4'},{localAddress:'192.168.42.255'},
    {deviceId:'scanned'},{ssid:'unexpected'},{password:'unexpected'},{controlRoute:'ble'},{requireNewPairing:true},
    {useSavedWifi:true},{useKeychainPassword:true},{rememberWifi:true},{restoreSsid:'other'},{autoSwitchWifi:true},
    {copy2Sd:true},{sdReadOnly:true},{usbRndis:true},{maximumDelayMs:400},{publisher:peer},{resolution:['720p']}])
    assert.equal(check(patch),null,Object.keys(patch)[0])
  const cfg={receiver:localAddress,networkMode,ssid:'',password:'',resolution:'480p'}
  validateStreamConfig(cfg)
  for(const patch of [{copy2Sd:true},{bitrateAdaptive:true},{requireNewPair:true},{receiver:peer},{ssid:'stale'}])
    assert.throws(()=>validateStreamConfig({...cfg,...patch}))
})

test('the edge admits only the matching pair of direct addresses and no other destination or port',()=>{
  const ap={enable:true,deviceId:'selected',localAddress:'192.168.2.5'}
  assert.equal(checkEdgeCall('ap.open',{},ap),true)
  assert.equal(checkEdgeCall('ap.open',{peer:'192.168.2.1'},ap),true)
  assert.equal(checkEdgeCall('ap.open',{peer},selection),true)
  for (const args of [{},{peer:'192.168.2.1'},{peer:'10.0.0.2'},{peer:localAddress},{peer:'127.0.0.1'},
    {peer:'192.168.42.02'},{peer:'192.168.42.2\n'},{peer,port:9004},{peer,port:21},{address:peer}])
    assert.equal(checkEdgeCall('ap.open',args,selection),false)
  assert.equal(checkEdgeCall('ap.open',{peer},ap),false)
  assert.equal(checkEdgeCall('ap.open',{peer},{...selection,localAddress:ap.localAddress}),false)
  for(const method of ['ble.scan','ble.connect','ble.arm','sta.open','rtmp.listen','rtmp.stop'])
    assert.equal(checkEdgeCall(method,method==='ble.connect'?{id:networkMode}:{},selection),false)
  assert.throws(()=>checkSelection({...selection,localAddress:peer}))
})

async function setup(t,{model,unplugged=false,missing=false}={}) {
  const host=createPocketHost({}),camera=mockBridge(),wire=socketPeer(model)
  const log={launch:0,closed:0,mediaStops:0,targets:[],forbidden:[],attached:!unplugged}
  const prohibit=label=>()=>{log.forbidden.push(label);throw Error('unwanted '+label)}
  camera.bridge.ble={scan:prohibit('BLE'),connect:prohibit('BLE')}
  camera.bridge.rtmp.listen=prohibit('RTMP')
  if(!missing) camera.bridge.ap={async open(s,ip){
    s.throwIfAborted()
    assert.equal(ip,peer)
    return {previewId:'unused',openStaControl:async()=>wire.socket,
      onFrame:prohibit('preview'),onCameraPcm:prohibit('audio'),async stop(){log.mediaStops++}}
  }}
  const meta={ssid:'unrelated',savedAt:'2026-01-01T00:00:00Z',hasPassword:true}
  const store={loadMeta:async()=>meta,loadReconnectProfile:async()=>({deviceKey:'saved',ssidHash:'fixture',
    controlRoute:'sta',localAddress:'192.168.3.3',deviceName:'Pocket3',resolution:'720p',savedAt:meta.savedAt}),
    readPassword:prohibit('readPassword'),save:prohibit('save'),saveReconnectProfile:prohibit('saveReconnectProfile')}
  const gui=await createPocketConsole(host,{sessionId:'wired',localConsole:true,autoRecover:true,
    staRetryDelaysMs:[1,1],reconnectDelaysMs:[1,1,1]},{
    defaultHelper:()=>'/fixture/bridge',interfaces:()=>log.attached ? [{name:'wired',address:localAddress}]:[],
    discover:prohibit('scan'),deviceKey:prohibit('deviceKey'),createSavedWifiStore:()=>store,
    wifiNetworks:prohibit('networks'),wifiPassword:prohibit('lookup'),joinCameraWifi:prohibit('joinCameraWifi'),
    restoreWifi:prohibit('restoreWifi'),createSdMedia(target){
      log.targets.push(target)
      return {async list(){return [{path:'/DCIM/100MEDIA/TEST.JPG',extension:'jpg',bytes:1024}]}}
    },
    async launch(_,choice){
      log.launch++
      assert.equal(choice.deviceId,networkMode)
      assert.equal(choice.localAddress,localAddress)
      assert.equal(choice.publisher,undefined)
      assert.equal(choice.confirmPublisher,undefined)
      return {bridge:camera.bridge,async close(){log.closed++}}
    },
    listen:async()=>({url:origin,async close(){}}),
  })
  t.after(async()=>{
    await gui.close();await host.dispose()
    assert.deepEqual(log.forbidden,[])
    assert.equal(log.launch,log.closed)
    assert.ok(!host.diagnostics.snapshot().entries.some(entry=>entry.event.startsWith('recovery.')))
  })
  const api=(path,body)=>host.panel.handleLoopback(request(path,body))
  const state=async()=> (await api('state')).json()
  return {host,camera,wire,log,api,state}
}

test('USB session confirms DUML without BLE or RTMP, lists privately, pauses, steers and brakes before closing', async t=>{
  const {host,wire,camera,log,api,state}=await setup(t)
  assert.equal((await state()).connection.capabilities.usbRndis,true)
  const paired=await (await host.panel.handlePaired(request('state'))).json()
  assert.equal(paired.connection.capabilities.usbRndis,false)
  assert.equal(paired.connection.capabilities.sdReadOnly,false)
  assert.equal((await host.panel.handlePaired(request('connect',form))).status,403)
  const reply=await api('connect',form)
  assert.equal(reply.status,204,await reply.text())
  const session=host.session('wired')
  assert.equal(session.status().networkMode,networkMode)
  assert.equal(session.status().rtmp,'stopped')
  assert.equal(session.status().control,'sta')
  assert.equal(session.status().ble,'disconnected')
  assert.equal(session.status().canConfirmPostMotionFrame,false)
  assert.deepEqual(session.status().activeInputs,[])
  assert.equal(camera.view.previewId,null)
  assert.equal(camera.view.sta,'connected')
  assert.equal((await state()).view.networkMode,networkMode)
  assert.equal((await state()).connection.stage,'connected')
  assert.equal(log.targets.length,0)
  const listing=await session.fetchMedia({action:'list'},signal())
  assert.equal(listing.files[0].bytes,1024)
  assert.ok(!JSON.stringify(listing).includes('TEST.JPG'))
  assert.deepEqual(log.targets,[{cameraIp:peer,localAddress,confirmed:true}])
  await session.setPrivacyPause(true,signal())
  await assert.rejects(session.fetchMedia({action:'list'},signal()),/隐私/)
  assert.equal(log.targets.length,1)
  await session.setPrivacyPause(false,signal())
  assert.throws(()=>session.move(5,0,signal()),/USB/)
  camera.advance(1)
  const payload=new Uint8Array(12)
  payload[6]=6
  wire.sendFrame(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq:1,flags:0,payload}),1)
  const control=await api('device-control',{scope:'gimbal',epoch:(await state()).epoch,joystick:{x:1,y:0}})
  assert.equal(control.status,200,await control.text())
  await turn()
  assert.equal((await api('stop',{})).status,204)
  const commands=wire.sent.filter(p=>p.cmdSet===4 && p.cmdId===12)
  assert.ok(commands.length>=2)
  assert.notDeepEqual(commands[0].payload,new Uint8Array(8))
  assert.deepEqual(commands.at(-1).payload,new Uint8Array(8))
  assert.ok(!wire.sent.some(p=>p.cmdSet===0 && p.cmdId===0x88))
  assert.ok(host.diagnostics.snapshot().entries.some(e=>e.event==='gimbal.shutdown_brake' && e.fields.result==='acked'))
  assert.equal(wire.closed(),true)
  assert.equal(log.mediaStops,1)
  assert.equal(host.session('wired'),undefined)
  assert.equal((await state()).connection.stage,'idle')
  assert.equal(log.launch,1)
})

test('the local operator can refresh after plugging in and cannot reuse a detached interface',async t=>{
  const {api,state,log}=await setup(t,{unplugged:true})
  assert.equal((await state()).connection.capabilities.usbRndis,false)
  assert.equal((await api('connect',form)).status,400)
  log.attached=true
  assert.equal((await (await api('interfaces')).json())[0].usbRndis,true)
  assert.equal((await state()).connection.capabilities.usbRndis,true)
  log.attached=false
  assert.equal((await api('connect',form)).status,400)
  await api('interfaces')
  assert.equal((await state()).connection.capabilities.usbRndis,false)
  assert.equal(log.launch,0)
})

for (const options of [{missing:true},{model:'OTHER'}]) test('USB fails closed without a verified direct peer '+JSON.stringify(options),async t=>{
  const {api,host,log}=await setup(t,options)
  assert.equal((await api('connect',form)).status,503)
  assert.equal(host.session('wired'),undefined)
  assert.equal(log.targets.length,0)
  assert.equal(log.launch,1)
})

test('physical disconnect terminates USB without control retries or an automatic saved STA session',async t=>{
  const {api,state,camera,host,log}=await setup(t)
  assert.equal((await api('connect',form)).status,204)
  log.attached=false
  await assert.rejects(host.session('wired').fetchMedia({action:'list'},signal()),/验证/)
  camera.lifecycle({type:'link',link:'sta',connected:false})
  await new Promise(r=>setTimeout(r,30))
  assert.equal(host.session('wired'),undefined)
  assert.equal((await state()).recovery,null)
  assert.equal(log.launch,1)
  assert.equal(log.closed,1)
})

test('unified native worker takes the wired path without a BLE process or publisher',async t=>{
  const worker=new EventEmitter(),calls=[]
  worker.stdout=new PassThrough()
  worker.stdin=new Writable({write(chunk,_,done){
    const {id,op,args}=JSON.parse(chunk)
    calls.push({op,args})
    worker.stdout.write(JSON.stringify({id,ok:true,value:op==='clock'?performance.now():true})+'\n')
    done()
  }})
  worker.kill=()=>{}
  const io=windowsConsoleIO('C:\\Tools\\openpocket-win.exe',{async launch(chosen){
    assert.deepEqual(chosen,selection)
    const port=await openWindowsPort(chosen,{media:()=>worker,ble:()=>assert.fail('BLE')},signal())
    return createDesktopBridge(port,chosen)
  }})
  assert.equal(io.capabilities.usbRndis,true)
  await assert.rejects(io.launch('',{...selection,publisher:peer},signal()))
  const lease=await io.launch('',selection,signal())
  t.after(()=>lease.close())
  await assert.rejects(lease.bridge.ap.open(signal(),'192.168.2.1'))
  const direct=await lease.bridge.ap.open(signal(),peer)
  const link=await direct.openStaControl(signal())
  await link.close()
  await direct.stop()
  assert.deepEqual(calls.map(c=>c.op),['clock','clock','ap.open','ap.close'])
  assert.deepEqual(calls[2].args,{peer})
})
