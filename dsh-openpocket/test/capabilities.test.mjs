// Runs against an unpacked release with just this file in package/test/.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {allowsConnection, controllerCapabilities, panelCapabilities} from '../lib/capabilities.js'
import {createPocketPanel} from '../lib/ui-server.js'

const disabled = {
  bridgeReady:false, cameraAp:false, wifiPicker:false, wifiAutoSwitch:false,
  wifiLookup:false, wifiStore:false, debugAccess:false, sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false,
}
const manual = {...disabled, bridgeReady:true}
const flags = Object.keys(disabled)
const full = Object.fromEntries(flags.map(key=>[key,true]))

test('every capability combination restricts paired users to manual connections',()=>{
  for (let mask=0;mask<2**flags.length;mask++) {
    const input=Object.fromEntries(flags.map((key,index)=>[key,Boolean(mask & (1<<index))]))
    const projected=panelCapabilities({...input,privateMetadata:'fixture'},true)
    const expected=input.bridgeReady
      ? {...input,wifiAutoSwitch:input.cameraAp && input.wifiAutoSwitch,
        webcamTelemetry:input.usbWebcam && input.webcamTelemetry}
      : {...disabled,debugAccess:input.debugAccess}
    assert.deepEqual(projected,expected)
    assert.deepEqual(panelCapabilities(projected,false),{
      ...disabled,bridgeReady:expected.bridgeReady,cameraAp:expected.cameraAp,
    })
  }
})

test('missing bridge and non-boolean grants fail closed, with bounded local setup hints',()=>{
  const hint='x'.repeat(400)
  const missing={...full,bridgeReady:undefined,debugAccess:false,setupHint:hint}
  assert.deepEqual(panelCapabilities(missing,true),{...disabled,setupHint:hint.slice(0,320)})
  assert.deepEqual(panelCapabilities(missing,false),disabled)
  assert.deepEqual(panelCapabilities({...full,setupHint:hint},true),full)
  assert.deepEqual(panelCapabilities({...missing,setupHint:{message:hint}},true),disabled)
  for (const fake of [1,'true',{},null]) {
    const forged=Object.fromEntries(flags.map(key=>[key,fake]))
    assert.deepEqual(panelCapabilities(forged,true),disabled)
    assert.deepEqual(panelCapabilities({...forged,bridgeReady:true},true),manual)
  }
})

test('the adapter snapshot is immutable and explicit denials override legacy methods',()=>{
  const capabilities={...manual}
  const adapter={capabilities,getSavedWifi(){},getDebugAccess(){}}
  const bound=controllerCapabilities(adapter)
  assert.equal(Object.isFrozen(bound),true)
  assert.throws(()=>{bound.wifiStore=true},TypeError)
  Object.assign(capabilities,full)
  assert.deepEqual(bound,manual)
  assert.deepEqual(controllerCapabilities({capabilities:{}}),disabled)
  assert.deepEqual(controllerCapabilities({}),{...full,wifiStore:false,debugAccess:false,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
  assert.deepEqual(controllerCapabilities({clearSavedWifi(){},setDebugAccess(){}}),{...full,sdReadOnly:false,usbRndis:false,usbWebcam:false,webcamTelemetry:false})
})

test('each privileged connection option requires its own grant, including restoration',()=>{
  assert.equal(allowsConnection(disabled,{}),false)
  assert.equal(allowsConnection(manual,{}),true)
  const paired=panelCapabilities(full,false)
  assert.equal(allowsConnection(paired,{networkMode:'ap'}),true)
  for(const [grant,request] of [
    ['cameraAp',{networkMode:'ap'}],
    ['wifiAutoSwitch',{networkMode:'ap',autoSwitchWifi:true}],
    ['wifiAutoSwitch',{restoreSsid:'fixture'}],
    ['wifiLookup',{useKeychainPassword:true}],
    ['wifiStore',{useSavedWifi:true}],
    ['wifiStore',{rememberWifi:true}],
    ['sdReadOnly',{sdReadOnly:true}],
    ['usbRndis',{networkMode:'usb_rndis'}],
    ['webcamTelemetry',{networkMode:'usb_webcam',deviceId:'usb_webcam',controlRoute:'uvc',localAddress:'',
      ssid:'',password:'',webcamDeviceId:'00000000-0000-4000-8000-000000000003'}],
  ]){
    assert.equal(allowsConnection(full,request),true,grant)
    assert.equal(allowsConnection({...full,[grant]:false},{...request,capabilities:full}),false,grant)
    assert.equal(allowsConnection(paired,request),grant==='cameraAp',grant)
  }
})

test('the in-memory panel rejects forged grants even if the original adapter changes',async t=>{
  const panel=createPocketPanel(),capabilities={...manual}
  const deviceId='00000000-0000-4000-8000-000000000001'
  let connections=0
  t.after(()=>panel.close())
  panel.bindConnection({capabilities,
    async scan(){return [{id:deviceId,name:'fixture',rssi:null}]},
    async interfaces(){return []}, async connect(){connections++}, async stop(){},
  })
  Object.assign(capabilities,full)
  const origin='http://127.0.0.1:31312'
  const request=(path,body)=>panel.handleLoopback(new Request(origin+'/api/'+path,body && {
    method:'POST',headers:{origin,'content-type':'application/json','x-openpocket-action':'1'},
    body:JSON.stringify(body),
  }))
  assert.deepEqual((await (await request('state')).json()).connection.capabilities,manual)
  for(const route of ['wifi-networks','saved-wifi','debug-access']){
    assert.equal((await request(route)).status,404)
  }
  const {generation,scanGeneration}=await (await request('scan',{generation:0})).json()
  const form={generation,scanGeneration,deviceId,localAddress:'192.168.2.12',ssid:'fixture',
    password:'',resolution:'720p',controlRoute:'sta',requireNewPairing:false}
  for(const patch of [{capabilities:full},{bridgeReady:true},{sdReadOnly:true},{wifiStore:true},{rememberWifi:true},
    {useKeychainPassword:true},{useSavedWifi:true},{networkMode:'ap',ssid:''},{restoreSsid:'fixture'}]){
    const denied=await request('connect',{...form,...patch})
    assert.equal(denied.status,400)
    assert.equal((await denied.json()).code,'FORM_INVALID')
  }
  assert.equal(connections,0)
  assert.equal((await request('connect',form)).status,204)
  assert.equal(connections,1)
})

test('the packaged workbench and shared logic use capabilities instead of OS detection or OS-specific imports',async()=>{
  const read=path=>readFile(new URL('../'+path,import.meta.url),'utf8')
  const {files}=JSON.parse(await read('package.json'))
  // OS selection and path validation live at the boundary.
  const adapters=new Set(['lib/platform.js','lib/platform-config.js','lib/desktop-bridge.js'])
  const common=files.filter(path=>/^(?:web|lib)\//.test(path) && !adapters.has(path))
  for(const file of ['web/index.html','web/panel.mjs','lib/console.js','lib/pocket-command.js','lib/ui-server.js','lib/host.js']){
    assert.ok(common.includes(file),file)
  }
  const osProbe=/\b(?:process|navigator|os)\s*(?:\??\.\s*|\[\s*['"])(?:platform|userAgent|userAgentData)\b|X-OpenPocket-Platform|['"`](?:darwin|win32|ios|macos|android|windows|linux)['"`]/i
  const specificModule=/['"`](?:[^'"`\r\n]*\/)?(?:mac|macos|apple|darwin|win32|windows|android|ios|linux)(?:[-/][\w./-]+)?\.[cm]?[jt]s['"`]/i
  for(const file of common){
    const body=await read(file)
    assert.equal(osProbe.test(body),false,file+' contains OS detection')
    assert.doesNotMatch(body,/\b(?:darwin|win32|ios|macos|android|windows|linux)\b/i,file+' names an OS in shared code')
    assert.doesNotMatch(body,/\bnode:(?:fs|os)\b/,file+' reads system resources outside the native adapter')
    assert.equal(specificModule.test(body),false,file+' depends on an OS-specific module')
  }
})
