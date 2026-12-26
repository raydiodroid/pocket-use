import assert from 'node:assert/strict'
import test from 'node:test'
import { createPocketHost, mockBridge } from '../lib/index.js'
import { createPocketConsole } from '../lib/console.js'
import { consoleSupport, resolveConsoleIO } from '../lib/platform.js'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { privateInterfaces, wifiPassword } from '../native/apple-console.mjs'
import { socketPeer } from './fixtures/sta-peer.mjs'
import { runConsole } from '../bin/pocket-use-console.mjs'

const target = '00000000-0000-4000-8000-000000000012'
const origin = 'http://127.0.0.1:39123'
const device = {id:target, name:'Synthetic Pocket', rssi:-54}
const address = {name:'en0', address:'172.20.10.2'}
const form = {deviceId:target, localAddress:address.address, resolution:'720p', controlRoute:'ble',
  ssid:'synthetic-console-fixture', password:'synthetic-panel-only', requireNewPairing:true}
const later = () => new Promise(resolve => setImmediate(resolve))
async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Timed out waiting for synthetic device transition')
}
function panelClient(panel) {
  function get(path) { return panel.handleLoopback(new Request(origin + '/api/' + path)) }
  function post(path, obj) { return panel.handleLoopback(new Request(origin + '/api/' + path, {
    method:'POST', headers:{Origin:origin, 'Content-Type':'application/json', 'X-Pocket-Use-Action':'1'},
    body:JSON.stringify(obj),
  })) }
  const state = async () => (await get('state')).json()
  return {get, post, state, async action(action) {
    const {epoch} = await state()
    assert.equal((await post('action', {action, epoch})).status, 204)
  }}
}

function syntheticCamera({rejectJoin = false, rejectStop = false} = {}) {
  const mock = mockBridge('mac-console'), {bridge} = mock
  const open = bridge.ble.connect
  let approve, seq = 0, paired = false, disconnected = 0
  const packets = []
  bridge.ble.connect = async (deviceId, signal) => {
    assert.equal(deviceId, target)
    const link = await open('fixture', signal)
    return {...link,
      async disconnect() { disconnected++; await link.disconnect() },
      async writeFFF5(bytes, signal) {
        await link.writeFFF5(bytes, signal)
        const f = decodeDuml(bytes)
        packets.push(f)
        const reply = (value, patch = {}) => mock.notify(encodeDuml({...f, sender:f.receiver, receiver:2,
          flags:0xc0, payload:Uint8Array.from(value), ...patch}))
        if (f.cmdSet === 7 && f.cmdId === 0x45) {
          reply([0, paired ? 1 : 2])
          if (!paired) approve = () => { paired = true; reply([1], {flags:0x40, cmdId:0x46, seq:29}) }
        } else if (f.cmdId === 0x47) reply(rejectJoin ? [1, 0] : [0, 0])
        else if (rejectStop && f.cmdId === 0x8e && f.payload.at(-1) === 0) reply([1])
        else if ([0xe1, 0x78, 0x8e].includes(f.cmdId) || f.cmdSet === 4) reply([0])
      },
    }
  }
  const jpeg = Uint8Array.of(255,216,255,217)
  function video(now = bridge.lifecycle.now()) {
    mock.frame({received:now, captureEarliestMs:now.atMs, ptsMs:now.atMs, jpeg}) }
  function audio() { mock.pcm({received:bridge.lifecycle.now(), source:'camera_mic', channels:1,
    sampleRateHz:48000, pcm:Uint8Array.of(0,64,0,192)}) }
  function pose(yaw, pitch, flags = 0, advance = 0) {
    mock.advance(advance)
    const payload = new Uint8Array(12), view = new DataView(payload.buffer)
    view.setInt16(0, pitch * 10, true); view.setInt16(2, -10, true)
    view.setInt16(4, yaw * 10, true); view.setInt16(8, yaw * 10, true)
    payload[6] = 6; payload[10] = flags
    mock.notify(encodeDuml({sender:4, receiver:2, flags:0, cmdSet:4, cmdId:5, seq:++seq, payload}))
  }
  return {bridge, packets, video, audio, pcm:mock.pcm, pose, jpeg, advance:mock.advance, lifecycle:mock.lifecycle,
    allowJoin:()=>{rejectJoin=false}, approve:() => approve(), disconnected:() => disconnected}
}
function injectedIO(camera, overrides = {}) {
  const count = {scan:0, launch:0, release:0, listen:0, close:0}
  return {count, io:{
    defaultHelper:() => '/synthetic/helper', interfaces:() => [address],
    async discover(path, op) { assert.equal(path, '/synthetic/helper'); op.throwIfAborted(); count.scan++; return [device] },
    async launch(path, choice, op) {
      assert.equal(path, '/synthetic/helper'); assert.equal(choice.enable, true)
      assert.equal(choice.deviceId,target); assert.equal(choice.localAddress,address.address)
      op.throwIfAborted(); count.launch++
      return {bridge:camera.bridge, async close(){count.release++}}
    },
    async listen(panel, {enable}) {
      assert.equal(enable, true); assert.ok(panel.handleLoopback)
      count.listen++; return {url:origin+'/fixture', async close(){count.close++}}
    },
    ...overrides,
  }}
}
async function start(t, camera, overrides = {}, writeDiagnostic, connectForm = form) {
  const {count, io} = injectedIO(camera, overrides)
  let host
  const gui = await runConsole({sessionId:'current'}, (consoleHost, options) => {
    host = consoleHost
    return createPocketConsole(host, options, io)
  }, writeDiagnostic)
  t.after(() => gui.close())
  const client = panelClient(host.panel)
  assert.deepEqual(count, {scan:0, launch:0, release:0, listen:1, close:0})
  assert.deepEqual(await (await client.get('interfaces')).json(), [address])
  assert.equal((await client.post('connect', {...form,generation:0})).status, 400)
  const scanned = await (await client.post('scan', {generation:0})).json()
  assert.deepEqual(scanned.candidates, [device])
  assert.equal(count.launch, 0)
  const pending = client.post('connect', {...connectForm, generation:scanned.generation})
  return {client, pending, host, count}
}

test('L1 revokes the active SD transfer and old IDs, then verifies the same publisher without restarting video',async t=>{
  const camera=syntheticCamera(), host=createPocketHost({}), sockets=[]
  const peer='172.20.10.7', download=Promise.withResolvers()
  let downloading, reads=0
  const {count,io}=injectedIO(camera,{
    createSdMedia(target){
      assert.deepEqual(target,{cameraIp:peer,localAddress:address.address,confirmed:true})
      return {async list(){return [{path:'/DCIM/frame.jpg',extension:'jpg'}]},
        async fetch(_,signal){reads++;downloading=signal;return download.promise}}
    },
  })
  const launch=io.launch, listen=camera.bridge.rtmp.listen
  io.launch=async(path,choice,signal)=>{
    camera.bridge.rtmp.listen=async(...args)=>({...await listen(...args),async openStaControl(s){
      assert.equal(await choice.confirmPublisher(peer,s),true)
      assert.equal(await choice.confirmPublisher('172.20.10.9',s),false)
      const wire=socketPeer()
      sockets.push(wire)
      return wire.socket
    }})
    return launch(path,choice,signal)
  }
  const gui=await createPocketConsole(host,{sessionId:'current',localConsole:true,staRetryDelaysMs:[5,10]},io)
  t.after(async()=>{download.resolve();await gui.close();await host.dispose()})
  const client=panelClient(host.panel)
  const {generation}=await (await client.post('scan',{generation:0})).json()
  const pending=client.post('connect',{...form,controlRoute:'sta',generation})
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.approve()
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.video();camera.audio()
  assert.equal((await pending).status,204)
  const session=host.session('current'), signal=new AbortController().signal
  const list=await session.fetchMedia({action:'list'},signal)
  const request={action:'fetch_file',file_id:list.files[0].file_id}
  const aborted=assert.rejects(session.fetchMedia(request,signal))
  await later()
  camera.lifecycle({type:'link',link:'sta',connected:false})
  assert.equal(downloading.aborted,true)
  assert.equal(session.status().sdReadOnly,false)
  assert.equal(session.status().rtmp,'streaming')
  camera.video()
  await aborted
  await until(()=>sockets.length===2 && session.status().control==='sta')
  assert.equal(sockets[0].closed(),true)
  assert.equal(session.status().sdReadOnly,true)
  await assert.rejects(session.fetchMedia(request,signal),/最新清单/)
  assert.equal(reads,1)
  assert.equal(count.launch,1)
  assert.equal((await client.state()).connection.detectedPublisher,peer)
  assert.equal((await client.post('stop',{})).status,204)
})

test('a real host teardown closes all media sinks without mistaking unexpected loss for an operator pause',async t=>{
  const camera = syntheticCamera(), host = createPocketHost({})
  const listen = camera.bridge.rtmp.listen
  camera.bridge.rtmp.listen = async (...args)=>({...await listen(...args),openStaControl:async()=>socketPeer().socket})
  const meta = {ssid:form.ssid,hasPassword:true,savedAt:'2026-01-01T00:00:00Z'}
  const profile = {deviceKey:target,deviceName:device.name,ssidHash:'fixture',savedAt:meta.savedAt,
    localAddress:address.address,resolution:form.resolution,controlRoute:'sta'}
  const {count,io} = injectedIO(camera,{
    createSavedWifiStore:()=>({loadMeta:async()=>meta,loadReconnectProfile:async()=>profile,readPassword:async()=>form.password}),
    wifiNetworks:async()=>[{ssid:form.ssid,current:true,saved:true}],
  })
  const gui = await createPocketConsole(host,{sessionId:'current',localConsole:true,autoRecover:true,reconnectDelaysMs:[1,1,1]},io)
  t.after(async()=>{await gui.close();await host.dispose()})
  const client = panelClient(host.panel)
  const ready = async()=>until(async()=>(await client.state()).connection.stage==='waiting')
  const {generation} = await (await client.post('scan',{generation:0})).json()
  const pending = client.post('connect',{...form,password:'',useSavedWifi:true,controlRoute:'sta',generation})
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.approve()
  await ready()
  camera.video();camera.audio()
  assert.equal((await pending).status,204)
  camera.lifecycle({type:'link',link:'rtmp',connected:false})
  await ready()
  assert.equal(count.launch,2)
  camera.video();camera.audio()
  await until(async()=>(await client.state()).connection.stage==='connected')
  assert.equal(host.session('current').status().privacyPaused,false)
  assert.equal(host.session('current').status().deviceProfile.id,'unknown')
  assert.equal((await client.state()).recovery,null)
  assert.equal((await client.post('stop',{})).status,204)
  assert.equal(count.release,2)
})

test('stop cancels a connection while its scan is still releasing the adapter', async t => {
  const finish = Promise.withResolvers()
  let scanSignal
  const {io,count} = injectedIO({}, {
    async discover(_path, op, emit) {
      scanSignal = op
      emit(device)
      await finish.promise
      return [device]
    },
  })
  const host = createPocketHost({})
  const gui = await createPocketConsole(host, {sessionId:'fixture'}, io)
  t.after(async () => { finish.resolve(); await gui.close(); await host.dispose() })
  const client = panelClient(host.panel)
  const scan = client.post('scan', {generation:0})
  await later()
  const {generation,scanGeneration} = (await client.state()).connection
  const connect = client.post('connect', {...form,generation,scanGeneration})
  await later()
  assert.equal(scanSignal.aborted,true)
  const stop = client.post('stop', {})
  await later()
  finish.resolve()
  assert.deepEqual((await Promise.all([scan,connect,stop])).map(r=>r.status),[409,409,204])
  assert.equal((await client.state()).connection.stage,'idle')
  assert.equal(count.launch,0)
})

test('only desktop Apple can open an external browser while darwin, ios and win32 are supported', () => {
  for(const name of ['darwin','ios','win32','linux','android']) {
    assert.deepEqual(consoleSupport(name),{
      supported:['darwin','ios','win32'].includes(name),externalBrowser:name==='darwin',
    })
  }
})

test('console infers features for injected adapters, forwards helperPath, and limits explicit claims', async () => {
  const {io}=injectedIO({},{
    async wifiNetworks(){return []},
    async wifiPassword(){assert.fail('must not look up a password')},
    createDebugLeaseStore(){assert.fail('must not issue a lease')},
  })
  const {path,capabilities}=await resolveConsoleIO({helperPath:'/custom/helper'},io)
  assert.equal(path,'/custom/helper')
  assert.deepEqual(capabilities,{bridgeReady:true,cameraAp:true,wifiPicker:true,wifiAutoSwitch:false,
    wifiLookup:true,wifiStore:false,debugAccess:true,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
  const features={...capabilities,wifiAutoSwitch:true,wifiStore:true,wifiPicker:false,wifiLookup:false,debugAccess:false}
  const limited=await resolveConsoleIO({},{...io,capabilities:features})
  assert.deepEqual(limited.capabilities,{...features,wifiAutoSwitch:false,wifiStore:false})
  await assert.rejects(resolveConsoleIO({helperPath:'relative'},io))
})

test('the adapter maps legacy Wi-Fi rollback and translates native failures for the console and diagnostics',async()=>{
  for(const [nativeCode,expected] of [['MAC_WIFI_DHCP_TIMEOUT','WIFI_DHCP_TIMEOUT'],
    ['MAC_WIFI_SWITCH_FAILED','WIFI_SWITCH_FAILED'],['MAC_COREWLAN_UNAVAILABLE','WIFI_SWITCH_FAILED']]) {
    const calls=[]
    const {io}=injectedIO({},{
      async joinCameraWifi(_path,_ssid,_password,_signal,{onOutcome}) {
        onOutcome({ok:false,code:nativeCode})
        throw Object.assign(Error('helper rejected'),{code:nativeCode})
      },
      async restoreMacWifi(){calls.push('restore');return {ok:true,method:'fixture',ms:1}},
    })
    const adapter=await resolveConsoleIO({},io)
    assert.equal(adapter.capabilities.cameraAp,true)
    assert.equal(adapter.capabilities.wifiAutoSwitch,true)
    const signal=new AbortController().signal
    await assert.rejects(adapter.io.joinCameraWifi(adapter.path,'','',signal,{
      onPrepared(){},onOutcome({code}){calls.push(code)},
    }),{code:expected})
    await adapter.io.restoreWifi(adapter.path,{},signal)
    assert.deepEqual(calls,[expected,'restore'])
  }
})

test('scan, screen approval, both RTMP tracks, JPEG, PCM meter and 04/05 drive real local panel', async t => {
  const camera = syntheticCamera()
  const {client, pending, host, count} = await start(t, camera)
  await until(async () => (await client.state()).connection.stage === 'pairing')
  assert.equal(camera.packets.some(f => f.cmdId === 0x47), false)
  assert.equal(host.session('current'), undefined)
  camera.approve()
  await until(async () => (await client.state()).connection.stage === 'waiting')
  camera.video(); await later()
  assert.equal(host.session('current'), undefined)
  camera.audio()
  assert.equal((await pending).status, 204)
  assert.equal(host.session('current').status().rtmp, 'streaming')
  const session=host.session('current')
  assert.equal(session.status().canConfirmPostMotionFrame,false)
  const beforeMove=camera.packets.length
  const s=new AbortController().signal
  for (const call of [()=>session.move(5,0,s),()=>session.moveAbsolute({pitchDeg:5},s),
    ()=>session.moveVelocity({yawDps:5,durationMs:200},s)]) {
    await assert.rejects(async()=>call(),/未标定.*未移动/)
  }
  assert.equal(camera.packets.length,beforeMove)
  assert.equal(host.session('other'), undefined)
  assert.equal((await client.state()).view.profile,'720p')
  camera.video(); camera.audio(); camera.pose(12, -3, 0x41)
  assert.equal(session.status().canConfirmPostMotionFrame,true)
  const live = await client.state()
  assert.deepEqual(live.telemetry.attitude,{yawDeg:12,pitchDeg:-3,rollDeg:-1,blocked:true,limit:true})
  assert.ok(Math.abs(live.telemetry.dbfs - 20*Math.log10(0.5)) < 0.001)
  assert.equal(live.hasPreview, true)
  assert.deepEqual(new Uint8Array(await (await client.get('preview')).arrayBuffer()), camera.jpeg)
  await client.action('toggleLayout')
  for(const action of ['inputBoth','inputCamera','inputUser'])
    assert.equal((await client.post('action',{action,epoch:live.epoch})).status,400)
  assert.equal((await client.state()).view.layout, 'viewfinder')
  assert.deepEqual((await client.state()).view.activeInputs, ['camera_mic'])

  let yaw = 12, pitch = -3
  for (const [button, targetYaw, targetPitch, id] of [
    ['nudgeRight',7,-3,0x14],['nudgeLeft',12,-3,0x14],['nudgeUp',12,2,0x14],['nudgeDown',12,-3,0x14],
    ['center',0,0,0x4c],['selfie',180,0,0x4c],['selfie',0,0,0x4c],
  ]) {
    camera.pose(yaw,pitch,0,1001)
    const before = camera.packets.length
    await client.action(button)
    await later()
    assert.equal(camera.packets.length, before+1, button)
    assert.equal(camera.packets.at(-1).cmdId, id)
    for (const ms of [250,250,120,120]) camera.pose(targetYaw,targetPitch,0,ms)
    await later()
    assert.match((await client.state()).view.subtitle, /确认动作完成/, button)
    yaw = targetYaw; pitch = targetPitch
  }
  assert.equal((await client.post('stop', {})).status, 204)
  assert.equal(camera.packets.at(-2).cmdId, 0x8e)
  assert.equal(camera.packets.at(-2).payload.at(-1), 0)
  assert.equal(camera.packets.at(-1).cmdId, 0xe1)
  assert.equal(camera.disconnected(), 1); assert.equal(count.release, 1)
  assert.equal(host.session('current'), undefined)
  const stopped = await client.state()
  assert.equal(stopped.connection.stage,'idle')
  assert.deepEqual(stopped.telemetry, {attitude:null, dbfs:null})
  assert.equal((await client.get('preview')).status, 404)
})

test('host input choices cannot replace the camera meter or feed local mic audio to the workbench',async t=>{
  const camera=syntheticCamera(), chunks=[]
  const {client,pending,host}=await start(t,camera,{
    createLocalAvBridge:()=>({status:()=>({enabled:false,port:14444}),pushFrame(){},pushAudio(c){chunks.push(c.source)},async stopStream(){}})
  })
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.approve()
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.video();camera.audio()
  assert.equal((await pending).status,204)
  await host.setInputMode('user_mic')
  camera.advance(110)
  camera.pcm({received:camera.bridge.lifecycle.now(),source:'user_mic',channels:1,sampleRateHz:16000,pcm:new Uint8Array(640)})
  assert.equal((await client.state()).telemetry.dbfs,null)
  camera.audio()
  assert.deepEqual(chunks,['camera_mic'])
  assert.ok(Math.abs((await client.state()).telemetry.dbfs-20*Math.log10(0.5))<0.001)
  await client.action('togglePrivacy')
  camera.advance(110);camera.audio()
  assert.deepEqual(chunks,['camera_mic'])
  await client.post('stop',{})
})

test('failed hotspot join rolls back and permits a fresh Apple lease with the same scanned camera', async t => {
  const camera = syntheticCamera({rejectJoin:true})
  const lines = []
  const savedPassword = ' synthetic hotspot pass '
  let reads = 0
  const io = {wifiPassword:(ssid,signal)=>wifiPassword(ssid,signal,{platform:'darwin',async run(){
    reads++
    return {stdout:Buffer.from(savedPassword+'\n')}
  }})}
  const {client, pending, count} = await start(t, camera, io, line=>lines.push(line),
    {...form,password:'',useKeychainPassword:true})
  await until(async () => (await client.state()).connection.stage === 'pairing')
  camera.approve()
  const failure = await pending
  assert.equal(failure.status, 503)
  const fault=await failure.json()
  assert.equal(fault.code,'WIFI_JOIN');assert.equal(fault.stage,'joining')
  assert.match(fault.message,/状态字节 0x01 0x00/)
  assert.ok(lines.includes('[PocketUse] joining WIFI_JOIN '+fault.message))
  for(const value of [form.ssid,form.password,savedPassword])assert.ok(!JSON.stringify([fault,lines]).includes(value))
  assert.deepEqual(fault,(await client.state()).connection.error)
  const joins=camera.packets.filter(f=>f.cmdId===0x47)
  assert.deepEqual(joins.map(f=>f.seq),[0x8c01,0x8c04])
  const ssidField=Buffer.from(form.ssid)
  const passwordField=Buffer.from(savedPassword)
  const expected=Buffer.concat([Buffer.of(ssidField.length),ssidField,Buffer.of(passwordField.length),passwordField])
  for(const join of joins) assert.ok(Buffer.from(join.payload).equals(expected))
  assert.equal(reads,1)
  assert.equal(camera.packets.some(f=>f.cmdId===0x8e),false)
  assert.equal(camera.packets.at(-1).cmdId, 0xe1)
  assert.deepEqual([...camera.packets.at(-1).payload],[1])
  assert.equal(camera.disconnected(), 1); assert.equal(count.release, 1)
  const before=(await client.state()).connection
  assert.equal(before.stage, 'error')
  camera.allowJoin()
  const retry=client.post('connect',{...form,generation:before.generation,scanGeneration:before.scanGeneration,
    password:'replacement-fixture',resolution:'480p',requireNewPairing:false})
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.video();camera.audio()
  assert.equal((await retry).status,204)
  assert.equal(count.scan,1);assert.equal(count.launch,2)
  assert.equal(reads,1)
  assert.equal((await client.post('stop',{})).status,204)
  assert.equal(count.release,2)
})

test('emergency stop during late helper startup disposes the lease without touching BLE', async t => {
  let grant, launchSignal, releases = 0
  const camera = syntheticCamera()
  const {client, pending, host} = await start(t, camera, {launch(_path, _choice, op) {
    launchSignal = op
    return new Promise(ok => { grant = () => ok({bridge:camera.bridge, async close(){releases++}}) })
  }})
  await until(() => !!grant)
  const stop = client.action('emergencyStop')
  await until(() => launchSignal.aborted)
  grant()
  await stop
  assert.notEqual((await pending).status, 204)
  assert.equal(host.session('current'), undefined)
  assert.deepEqual(camera.packets, []); assert.equal(releases, 1)
  assert.equal((await client.state()).connection.stage, 'idle')
})

test('standalone entry supplies the identical panel and closes it; interface ranking uses only injected IPv4 rows', async () => {
  const camera = syntheticCamera(), {count, io} = injectedIO(camera)
  const gui = await runConsole({}, (host, options) => {
    assert.equal(options.sessionId,'local-console')
    assert.equal(options.localConsole,true)
    return createPocketConsole(host,options,io)
  })
  assert.equal(gui.url, origin+'/fixture')
  await gui.close()
  assert.deepEqual(count, {scan:0, launch:0, release:0, listen:1, close:1})
  const row = (address, family = 'IPv4', internal = false) => ({address, family, internal})
  assert.deepEqual(privateInterfaces({
    utun1:[row('10.8.0.1')], other:[row('10.10.0.2')], en3:[row('192.168.1.20',4)],
    lo:[row('10.0.0.3', 'IPv4', true)], en0:[row('172.20.10.2'), row('fe80::1','IPv6'),row('203.0.113.6')],
  }), [address, {name:'en3',address:'192.168.1.20'}, {name:'other',address:'10.10.0.2'}, {name:'utun1',address:'10.8.0.1'}])
})

test('a rejected camera stop receipt releases the helper and leaves a visible unconfirmed state', async t => {
  const camera = syntheticCamera({rejectStop:true})
  const {client, pending, count} = await start(t, camera)
  await until(async () => (await client.state()).connection.stage === 'pairing')
  camera.approve()
  await until(async () => (await client.state()).connection.stage === 'waiting')
  camera.video(); camera.audio()
  assert.equal((await pending).status, 204)
  assert.equal((await client.post('stop', {})).status, 503)
  assert.equal((await client.state()).connection.stage, 'error')
  assert.equal(camera.packets.at(-2).cmdId, 0x8e)
  assert.equal(camera.packets.at(-2).payload.at(-1), 0)
  assert.equal(camera.packets.at(-1).cmdId, 0xe1)
  assert.deepEqual([...camera.packets.at(-1).payload],[1])
  assert.equal(count.release, 1)
})

test('stopping discovery waits for its private helper to close before permitting a new scan', async t => {
  const host=createPocketHost({})
  let finish, op
  const {io}=injectedIO(syntheticCamera(),{discover(_path, signal) {
    op=signal
    return new Promise(resolve=>{finish=()=>resolve([device])})
  }})
  const gui=await createPocketConsole(host,{sessionId:'discovery',localConsole:true},io)
  t.after(async()=>{await gui.close();await host.dispose()})
  const client=panelClient(host.panel)
  const pending=client.post('scan',{generation:0})
  await until(()=>!!finish)
  const stopping=client.post('stop',{})
  await until(()=>op.aborted)
  assert.equal((await client.state()).connection.stage,'stopping')
  finish()
  assert.equal((await stopping).status,204)
  assert.notEqual((await pending).status,200)
  assert.equal((await client.state()).connection.stage,'idle')
})

test('an existing publisher cannot claim an automatic connection during BLE setup',async t=>{
  const camera=syntheticCamera(), {client,pending,host}=await start(t,camera)
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.lifecycle({type:'rtmpPhase',phase:'tcp'})
  assert.equal((await (await pending).json()).code,'RTMP_EARLY')
  assert.equal((await client.state()).connection.detectedPublisher,undefined)
  assert.equal(host.session('current'),undefined)
})

test('media timeout reports admitted TCP, publish, early video and post-ACK audio separately', async t=>{
  const original=AbortSignal.timeout.bind(AbortSignal), periods=[]
  t.mock.method(AbortSignal,'timeout',ms=>{
    if(ms!==30000)return original(ms)
    const timer=new AbortController();periods.push(timer);return timer.signal
  })
  const camera=syntheticCamera(), {client,pending}=await start(t,camera)
  await until(async()=>(await client.state()).connection.stage==='pairing')
  const preStart=camera.bridge.lifecycle.now()
  camera.advance(50)
  camera.approve()
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.lifecycle({type:'rtmpPhase',phase:'tcp'})
  camera.lifecycle({type:'rtmpPhase',phase:'published'})
  camera.video(preStart) // queued early at the receiver, delivered after the start ACK
  camera.audio()
  assert.equal(periods.length,1) // Only post-ACK dual-track readiness uses a 30 s deadline.
  periods[0].abort()
  const out=await (await pending).json()
  assert.equal(out.code,'MEDIA_WAIT')
  for(const text of ['TCP 已收到','publish 已收到','JPEG 未收到','PCM 已收到','回执前收到 JPEG'])assert.ok(out.message.includes(text))
})

test('a parser error survives a same-tick runtime disconnect and stop/exit rollback', async t=>{
  const camera=syntheticCamera(), {client,pending}=await start(t,camera)
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.approve()
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.lifecycle({type:'rtmpPhase',phase:'tcp'})
  camera.lifecycle({type:'rtmpPhase',phase:'failed',code:'RTMP_HANDSHAKE'})
  camera.lifecycle({type:'link',link:'rtmp',connected:false})
  const fault=await (await pending).json()
  assert.equal(fault.code,'RTMP_HANDSHAKE')
  assert.match(fault.message,/TCP 已收到/)
  assert.equal(camera.packets.at(-2).cmdId,0x8e)
})

test('the standalone stderr sink logs only bounded stages and whitelisted diagnostics', async()=>{
  const lines=[]
  let client
  const gui=await runConsole({},async host=>{
    host.panel.bindConnection({interfaces:async()=>[],scan:async()=>[device],
      connect:async()=>{throw Object.assign(Error(form.ssid+form.password),{code:'forged'})},stop:async()=>{}})
    client=panelClient(host.panel)
    return {url:origin,close:async()=>{}}
  },line=>lines.push(line))
  try {
    const scan=await (await client.post('scan',{generation:0})).json()
    const response=await client.post('connect',{...form,generation:scan.generation})
    const fault=await response.json()
    assert.equal(fault.code,'START_FAILED')
    assert.equal(lines.filter(s=>s.includes('START_FAILED')).length,1)
    assert.ok(lines.some(s=>s.includes('scanning')))
    for(const value of [form.ssid,form.password,'forged',origin])assert.ok(!lines.join('').includes(value))
  } finally { await gui.close() }
})

test('wizard automatically checks the active STA RTMP publisher before PP-101 and 04/14 and 04/4C',async t=>{
  const {socketPeer}=await import('./fixtures/sta-peer.mjs')
  const camera=syntheticCamera(), sta=socketPeer(), peer='172.20.10.7', lines=[]
  const {io}=injectedIO(camera)
  const launch=io.launch, listen=camera.bridge.rtmp.listen
  let verify
  io.interfaces=()=>[address,{name:'en1',address:'172.20.10.8'}]
  io.launch=async(path,choice,signal)=>{
    assert.equal(typeof choice.confirmPublisher,'function')
    camera.bridge.rtmp.listen=async(...args)=>{
      const media=await listen(...args)
      return {...media,async openStaControl(signal){
        verify=choice.confirmPublisher
        for(const other of [address.address,'172.20.10.8','203.0.113.42']) assert.equal(await verify(other,signal),false)
        assert.equal(await verify(peer,AbortSignal.abort()),false)
        assert.equal(await verify(peer,signal),true)
        assert.equal(await verify('172.20.10.9',signal),false)
        return sta.socket
      }}
    }
    return launch(path,choice,signal)
  }
  let client
  const consolePanel=await runConsole({},(host,opts)=>{
    client=panelClient(host.panel)
    return createPocketConsole(host,opts,io)
  },line=>lines.push(line))
  t.after(()=>consolePanel.close())
  const scanned=await (await client.post('scan',{generation:0})).json()
  const pending=client.post('connect',{...form,controlRoute:'sta',generation:scanned.generation,scanGeneration:scanned.scanGeneration})
  await until(async()=>(await client.state()).connection.stage==='pairing')
  camera.approve()
  await until(async()=>(await client.state()).connection.stage==='waiting')
  camera.video();camera.audio()
  assert.equal((await pending).status,204)
  assert.equal((await client.state()).connection.detectedPublisher,peer)
  assert.deepEqual(sta.sent.map(f=>[f.cmdSet,f.cmdId]),[[0,1]])
  await client.action('center');await later()
  assert.match((await client.state()).view.gimbalNotice,/未收到 04\/05.*STA UDP:9004/)
  assert.ok(lines.some(line=>line.includes('gimbal') && line.includes('未收到 04/05')))
  let seq=0
  function pose(yaw,delta){
    camera.advance(delta)
    const payload=new Uint8Array(12);payload[6]=2
    new DataView(payload.buffer).setInt16(8,Math.round(yaw*10),true)
    sta.sendFrame(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq:++seq,flags:0,payload}),1)
  }
  for(const [button,from,to] of [['nudgeRight',0,-5],['center',-5,0],['center',0,0]]){
    pose(from,1001)
    await client.action(button)
    for(const dt of [250,250,100,100])pose(to,dt)
    await later()
    assert.match((await client.state()).view.gimbalNotice,/确认动作完成/)
  }
  assert.deepEqual(sta.sent.filter(f=>f.cmdSet===4).map(f=>f.cmdId),[0x14,0x4c,0x4c])
  assert.equal(camera.packets.some(f=>f.cmdSet===4),false)
  assert.equal((await client.post('stop',{})).status,204)
  assert.equal(sta.closed(),true)
  assert.equal(await verify(peer,new AbortController().signal),false)
  assert.equal((await client.state()).connection.detectedPublisher,undefined)
  for(const value of [form.ssid,form.password])assert.equal(lines.some(line=>line.includes(value)),false)
})

test('console.close keeps diagnosticSink attached throughout active stop teardown before flushing', async t => {
  const camera = syntheticCamera()
  const events = []
  let flushed = false
  const { io } = injectedIO(camera, {
    diagnosticSink() {
      const fn = entry => { events.push(entry.event) }
      fn.flush = async () => { flushed = true }
      return fn
    },
  })
  const host = createPocketHost({})
  t.after(() => host.dispose())
  const gui = await createPocketConsole(host, { sessionId: 'sink-order', localConsole: true }, io)
  const client = panelClient(host.panel)
  const scanned = await (await client.post('scan', { generation: 0 })).json()
  const pending = client.post('connect', { ...form, generation: scanned.generation })
  await until(async () => (await client.state()).connection.stage === 'pairing')
  camera.approve()
  await until(async () => (await client.state()).connection.stage === 'waiting')
  camera.video(); camera.audio()
  assert.equal((await pending).status, 204)
  events.length = 0
  await gui.close()
  assert.equal(flushed, true)
  assert.ok(events.includes('stop.start'), 'stop.start must reach diagnosticSink during close()')
  assert.ok(events.includes('stream.stop'), 'BLE stream.stop must reach diagnosticSink during close()')
  assert.ok(events.includes('stop.done'), 'stop.done must reach diagnosticSink before offSink/flush')
})
