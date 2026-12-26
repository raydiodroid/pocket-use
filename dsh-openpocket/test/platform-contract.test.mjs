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

// Exercise the actual native allowlists on synthetic strings. No network calls.
const directVectors = []
for (const usb of [false,true]) {
  const deviceId = usb ? 'usb_rndis' : 'selected'
  const target = usb ? '192.168.42.2' : '192.168.2.1'
  for (const localAddress of ['192.168.2.1','192.168.2.3','192.168.42.1','192.168.42.2','192.168.42.254',
    '192.168.42.0','192.168.42.255','192.168.42.02','192.168.42.+3','192.168.42.281','192.168.42.3x','10.0.0.1']) {
    for (const peer of ['192.168.42.2','192.168.2.1','192.168.42.1','192.168.42.02','127.0.0.1','8.8.8.8']) {
      const allowed = peer === target && (usb ? ['192.168.42.1','192.168.42.254'].includes(localAddress)
        : localAddress === '192.168.2.3')
      assert.equal(checkEdgeCall('ap.open',{peer},{deviceId,localAddress}),allowed)
      directVectors.push({localAddress,peer,usb,allowed})
    }
  }
}

test('C++ and TypeScript direct UDP policies agree across the AP and USB peer matrix',t=>{
  const dir = mkdtempSync(join(tmpdir(),'openpocket-udp-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const includes=fileURLToPath(new URL('../../bridges/windows/native/',import.meta.url))
  const src=join(dir,'main.cpp'),win=process.platform==='win32'
  const verifier=join(dir,win?'check.exe':'check')
  const calls=directVectors.map(v=>'    if (openpocket::allowedDirectPeer("'+v.localAddress+'","'+v.peer+'",'+v.usb+') != '+v.allowed+') return 1;')
  writeFileSync(src,['#include "win_rtmp.hpp"','int main() {',...calls,'    return 0;','}'].join('\n'))
  const args=win?['/nologo','/std:c++17','/EHsc','/O2','/MT','/W4','/WX','/I'+includes,src,'/Fe:'+verifier]
    : ['-std=c++17','-Wall','-Wextra','-Wconversion','-Werror','-I'+includes,src,'-o',verifier]
  const result=spawnSync(win?'cl.exe':'c++',args,{cwd:dir,encoding:'utf8',timeout:30000})
  if(result.error?.code==='ENOENT')return t.skip('C++17 toolchain unavailable')
  assert.equal(result.status,0,result.error?.message ?? result.stdout+result.stderr)
  execFileSync(verifier,[],{timeout:10000})
})

test('the Swift and TypeScript bridges admit the same direct peers, joystick, brake and angle vectors', {
  skip: process.platform !== 'darwin' || spawnSync('xcrun',['--find','swiftc']).status !== 0,
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'openpocket-contract-'))
  t.after(() => rmSync(dir, {recursive:true,force:true}))
  const source = fileURLToPath(new URL('../../bridges/apple/OpenPocketBridgeProtocol.swift',import.meta.url))
  writeFileSync(join(dir,'main.swift'), `
    import Foundation
    while let line = readLine() {
      let parts = line.split(separator:" ")
      if parts.count == 3 {
        print(checkedDirectPeer(["peer":String(parts[1])],local:String(parts[0]),usb:parts[2] == "true") != nil)
      } else {
        print(checkedBLEWrite(line,receiverAddress:"192.168.9.1") != nil)
      }
    }
  `)
  const verifier = join(dir,'verify')
  execFileSync('swiftc',['-swift-version','5','-module-cache-path',join(dir,'cache'),source,join(dir,'main.swift'),'-o',verifier])
  const vectors = directVectors.map(v=>({bytes:[v.localAddress,v.peer,v.usb].join(' '),allowed:v.allowed}))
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
