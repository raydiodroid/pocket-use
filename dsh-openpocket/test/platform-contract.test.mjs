// Feed identical in-memory frames through both admission checks. Never launch a device helper.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {buildCommand, motionLimits, steerVelocityPlan} from '../lib/commands.js'
import {decodeDuml, encodeDuml} from '../lib/duml.js'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {createDesktopBridge, packBytes} from '../lib/desktop-bridge.js'
import {connectAppleBridgeWire} from '../lib/remote-bridge.js'
import {windowsCropImage} from '../native/windows.mjs'

test('Apple control refuses an old or mismatched policy before any device calls', async () => {
  for (const motionPolicy of [undefined,1,'2',2]) {
    let receive, closed=false
    const sent=[]
    const wire={
      receive(fn){receive=fn;return ()=>{}},
      send(raw){
        sent.push(JSON.parse(raw).kind)
        receive(JSON.stringify({v:1,kind:'ready',epoch:'apple-fixture',motionPolicy,atMs:1,expires:Date.now()+2000}))
      },
      close(){closed=true},
    }
    const opened=connectAppleBridgeWire(wire,'x'.repeat(32),new AbortController().signal)
    if (motionPolicy===2) (await opened).close()
    else await assert.rejects(opened,{code:'APPLE_BRIDGE_VERSION'})
    assert.equal(closed,true)
    assert.deepEqual(sent,['auth'])
  }
})

test('the Swift and TypeScript bridges admit the same joystick, brake and angle vectors', {
  skip: process.platform !== 'darwin' || spawnSync('xcrun',['--find','swiftc']).status !== 0,
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'openpocket-contract-'))
  t.after(() => rmSync(dir, {recursive:true,force:true}))
  const source = fileURLToPath(new URL('../../ios/FishPocketOpenPocketBridge/OpenPocketBridgeProtocol.swift',import.meta.url))
  writeFileSync(join(dir,'main.swift'), `
    import Foundation
    while let line = readLine() {
      print(checkedBLEWrite(line,receiverAddress:"192.168.9.1") != nil)
    }
  `)
  const verifier = join(dir,'verify')
  execFileSync('swiftc',['-swift-version','5','-module-cache-path',join(dir,'cache'),source,join(dir,'main.swift'),'-o',verifier])
  const vectors = []
  function add(frame, allowed=true) {
    const bytes=packBytes(frame)
    assert.equal(checkEdgeCall('ble.write',{bytes},{localAddress:'192.168.9.1'}),allowed)
    vectors.push({bytes,allowed})
  }
  const velocity = (yawDps,pitchDps=0) => buildCommand({kind:'gimbalVelocity',yawDps,pitchDps,enable:!!(yawDps || pitchDps)},1)
  for (const speed of [0,30,41.7,41.8,-60,90,120]) add(velocity(speed))
  for (const holdMs of [0,75,150,300]) {
    const plan=steerVelocityPlan(1,0,motionLimits.defaultRotationSpeedDegPerSec,{curve:'progressive',holdMs})
    add(velocity(plan.yawDps,plan.pitchDps))
  }
  for (const maxRateDps of [60,90,120]) add(buildCommand({kind:'angle',yawDeg:45,pitchDeg:0,maxRateDps},1))
  add(velocity(72,96))
  const above=decodeDuml(velocity(120))
  above.payload[4]=1
  add(encodeDuml(above),false)
  const tooFast=decodeDuml(buildCommand({kind:'angle',yawDeg:45,pitchDeg:0,maxRateDps:120},1))
  tooFast.payload[7]=3
  add(encodeDuml(tooFast),false)
  const verdicts=execFileSync(verifier,[],{input:vectors.map(v=>v.bytes).join('\n')+'\n',encoding:'utf8'})
  assert.deepEqual(verdicts.trim().split('\n'),vectors.map(v=>String(v.allowed)))
})

test('Windows ROI crop needs no montage capability and keeps image bytes in memory', {
  skip: spawnSync('ffmpeg',['-version']).status !== 0,
}, async t => {
  const selection={enable:true,deviceId:'aabbccddeeff',localAddress:'192.168.9.1'}
  const signal=new AbortController().signal
  const jpeg=execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=red:size=64x48',
    '-frames:v','1','-f','mjpeg','pipe:1'])
  const lease=createDesktopBridge({
    epoch:'test',supportsCrop:true,now:()=>1,onEvent:()=>()=>{},onClose:()=>()=>{},close(){},
    async request(method,args,s){
      if(method==='stop')return true
      assert.equal(method,'display.crop')
      return windowsCropImage('ffmpeg',args,s)
    },
  },selection)
  t.after(()=>lease.close())
  const display=lease.bridge.display
  assert.equal(display.composeMontage,undefined)
  const roi={x:.25,y:.25,width:.5,height:.5}
  const cropped=await display.cropImage(jpeg,roi,signal)
  const raw=execFileSync('ffmpeg',['-loglevel','error','-f','mjpeg','-i','pipe:0','-pix_fmt','rgb24',
    '-frames:v','1','-f','rawvideo','pipe:1'],{input:cropped})
  assert.equal(raw.length,32*24*3)
  await assert.rejects(display.cropImage(jpeg,{...roi,x:1},signal))
  await assert.rejects(display.cropImage(jpeg,roi,AbortSignal.abort()))
})
