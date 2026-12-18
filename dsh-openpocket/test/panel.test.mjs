import test from 'node:test'
import assert from 'node:assert/strict'
import { createPocketPanel, listenPocketPanel } from 'dsh-openpocket'
const base='http://panel.invalid'
const get=(p,path,signal)=>p.handle(new Request(base+path,{signal}))
const headers={'Content-Type':'application/json','X-OpenPocket-Action':'1'}
const post=(p,action,epoch)=>p.handle(new Request(base+'/api/action',{method:'POST',headers,body:JSON.stringify({action,epoch})}))
async function next(reader) {
  const line=new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)
  return JSON.parse(line[1])
}
test('select popups use opaque, contrasting normal and selected rows in both themes',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  const css=await (await get(panel,'/panel.css')).text()
  assert.match(css,/select option, select optgroup\s*\{[^}]*color: var\(--label-primary\);[^}]*background-color: var\(--bg-input\)/)
  assert.match(css,/select option:checked:enabled\s*\{[^}]*color: var\(--btn-primary-fg\);[^}]*background-color: var\(--btn-primary-bg\)/)
  assert.match(css,/forced-colors: active/)
  const themes=[...css.matchAll(/:root\s*\{([^}]+)\}/g)]
  assert.equal(themes.length,2)
  for(const [,rules] of themes){
    const luminance=name=>{
      const rgb=rules.split('--'+name+': rgb(')[1].split(')')[0].split(',').map(v=>Number(v)/255)
      return rgb.reduce((sum,c,i)=>sum+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4),0)
    }
    for(const pair of [['label-primary','bg-input'],['label-secondary','bg-input'],['btn-primary-fg','btn-primary-bg']]){
      const levels=pair.map(luminance)
      assert((Math.max(...levels)+.05)/(Math.min(...levels)+.05)>=4.5)
    }
  }
})
test('workbench assets provide a fixed camera meter without microphone selection controls',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  const html=await (await get(panel,'/')).text()
  const script=await (await get(panel,'/panel.mjs')).text()
  assert.match(html,/<label for="camera-level">Mic<\/label>\s*<meter id="camera-level"/)
  assert.doesNotMatch(html,/mic-source|mic-retry|本机\/耳机麦|双路并行/)
  assert.doesNotMatch(script,/mic-source|mic-retry|inputCamera|inputUser|inputBoth/)
})
test('only local and debug diagnostics receive the release identity',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.bindConnection({capabilities:{bridgeReady:true,cameraAp:false,wifiPicker:false,wifiAutoSwitch:false,
    wifiLookup:false,wifiStore:false,debugAccess:true}})
  const state=()=>new Request('http://127.0.0.1/api/state')
  const main=await (await panel.handleLoopback(state())).json()
  assert.match(main.release.version,/^\d+\.\d+\.\d+/)
  assert.match(main.release.buildId,/^[0-9a-f]{20}$/)
  assert.deepEqual((await (await panel.handleLoopback(state(),true)).json()).release,main.release)
  assert.equal((await (await panel.handlePaired(state())).json()).release,undefined)
  assert.equal((await (await panel.handle(state())).json()).release,undefined)
  const html=await (await get(panel,'/')).text()
  assert.match(html,/<div class="diagnostics-body">\s*<span id="release-version"><\/span>/)
  assert.ok(!html.includes(main.release.buildId))
})
test('panel serves packaged assets and only currently displayed image references',async()=>{
  const refs=[]
  const p=createPocketPanel({readImage:async ref=>{refs.push(ref);return {type:'image/jpeg',bytes:Uint8Array.of(1)}}})
  for(const file of ['/','/panel.css','/panel.mjs']) assert.equal((await get(p,file)).status,200)
  for(const file of ['/loopback.mjs','/api/missing','/api/card']) assert.equal((await get(p,file)).status,404)
  assert.equal((await get(p,'/api/action')).status,405)
  assert.equal((await post(p,'rawWrite',0)).status,400)
  assert.equal((await post(p,'A'.repeat(1024),0)).status,413)
  assert.equal((await post(p,'center',0)).status,409)
  p.display.update({...p.snapshot(),cardImage:'only-this-asset'})
  assert.ok(!(await (await get(p,'/api/state')).text()).includes('only-this-asset'))
  assert.equal((await get(p,'/api/card')).status,200)
  assert.deepEqual(refs,['only-this-asset'])
  await assert.rejects(listenPocketPanel(p,{enable:false}))
  p.close()
  assert.equal((await get(p,'/api/state')).status,410)
})
test('SSE layout switch retains media, subtitle and epoch',async()=>{
  const p=createPocketPanel(), ac=new AbortController()
  const result=await get(p,'/api/events',ac.signal), reader=result.body.getReader()
  assert.match(result.headers.get('Content-Type'),/text\/event-stream/)
  assert.equal((await next(reader)).view.layout,'embodied')
  p.display.update({...p.snapshot(),rtmp:'streaming',previewId:'private-surface',subtitle:'现场字幕'})
  await next(reader)
  p.setPreview('private-surface',Uint8Array.of(255,216,255,217))
  const before=await next(reader)
  assert.ok(before.hasPreview)
  assert.ok(!JSON.stringify(before).includes('private-surface'))
  await post(p,'toggleLayout',before.epoch)
  const after=await next(reader)
  assert.equal(after.view.layout,'viewfinder')
  assert.equal(after.epoch,before.epoch)
  assert.equal(after.previewVersion,before.previewVersion)
  assert.equal(after.view.subtitle,'现场字幕')
  assert.deepEqual([...new Uint8Array(await (await get(p,'/api/preview')).arrayBuffer())],[255,216,255,217])
  ac.abort()
  assert.equal((await reader.read()).done,true)
  p.close()
})
test('preview coalesces early frames and discards pending bytes on privacy pause or stream change',async t=>{
  let clock=0
  t.mock.method(performance,'now',()=>clock)
  t.mock.timers.enable({apis:['setTimeout']})
  const p=createPocketPanel()
  t.after(()=>p.close())
  const latest=async()=>[...new Uint8Array(await (await get(p,'/api/preview')).arrayBuffer())]
  p.display.update({...p.snapshot(),rtmp:'streaming',previewId:'a'})
  p.setPreview('a',Uint8Array.of(1))
  p.setPreview('a',Uint8Array.of(2))
  p.setPreview('a',Uint8Array.of(3))
  assert.deepEqual(await latest(),[1])
  clock=100
  t.mock.timers.tick(100)
  assert.deepEqual(await latest(),[3])
  p.setPreview('a',Uint8Array.of(4))
  p.display.update({...p.snapshot(),privacyPaused:true})
  p.display.update({...p.snapshot(),privacyPaused:false})
  t.mock.timers.tick(100)
  assert.equal((await get(p,'/api/preview')).status,404)
  p.setPreview('a',Uint8Array.of(5))
  p.setPreview('a',Uint8Array.of(6))
  p.display.update({...p.snapshot(),previewId:'b'})
  t.mock.timers.tick(100)
  assert.equal((await get(p,'/api/preview')).status,404)
})
test('urgent stop invalidates an ordinary action still in flight',async()=>{
  const p=createPocketPanel(), got=[]
  const off=p.display.onAction(a=>got.push(a))
  const {epoch}=await (await get(p,'/api/state')).json()
  let release
  const body=new ReadableStream({start(c){release=()=>{
    c.enqueue(new TextEncoder().encode(JSON.stringify({action:'nudgeLeft',epoch})));c.close()
  }}})
  const pending=p.handle(new Request(base+'/api/action',{method:'POST',body,duplex:'half',headers}))
  assert.equal((await post(p,'emergencyStop',epoch)).status,204)
  off();p.display.onAction(a=>got.push(a));release()
  assert.equal((await pending).status,409)
  assert.deepEqual(got,['emergencyStop'])
  p.close()
})

test('panel preview follows 25 and 30 fps and drops superseded frames when input is faster',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let now=0
  t.mock.method(performance,'now',()=>now)
  for(const fps of [25,30,60,120]){
    const panel=createPocketPanel()
    panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'p'})
    const start=(await (await get(panel,'/api/state')).json()).previewVersion
    const base=now
    for(let i=0;i<fps*2;i++){
      const next=base+Math.round(i*1000/fps)
      const elapsed=next-now
      now=next
      t.mock.timers.tick(elapsed)
      panel.setPreview('p',Uint8Array.of(i))
    }
    const end=(await (await get(panel,'/api/state')).json()).previewVersion
    assert.ok(Math.abs(end-start-2*Math.min(fps,30))<=1,'rate '+fps+', got '+(end-start))
    now+=250
    t.mock.timers.tick(250)
    const image=await get(panel,'/api/preview')
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer())],[fps*2-1])
    panel.close()
  }
})

test('a late frame on a coarse timer does not move the deadline for every later frame',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let now=0
  t.mock.method(performance,'now',()=>now)
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'jitter'})
  const version=async()=>(await (await get(panel,'/api/state')).json()).previewVersion
  const start=await version()
  for(let i=0;i<120;i++){
    // A 30 Hz source arriving on a 15.625 ms scheduler.
    const next=Math.ceil(i*64/30)*1000/64
    const elapsed=next-now
    now=next
    t.mock.timers.tick(elapsed)
    panel.setPreview('jitter',Uint8Array.of(i))
    assert.equal(await version(),start+i+1)
  }
  now+=500
  t.mock.timers.tick(500)
  for(let i=0;i<40;i++)panel.setPreview('jitter',Uint8Array.of(i))
  assert.equal(await version(),start+121)
  panel.clearPreview()
  t.mock.timers.tick(500)
  assert.equal((await get(panel,'/api/preview')).status,404)
})

test('preview-stream delivers multipart JPEGs immediately, suppresses redundant SSE, and closes on privacy or stop',async t=>{
  const panel=createPocketPanel()
  t.after(()=>panel.close())
  assert.equal((await get(panel,'/api/preview-stream')).status,404)
  panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'live'})
  const st=await (await get(panel,'/api/state')).json()
  assert.equal((await get(panel,`/api/preview-stream?e=${st.epoch+1}&g=${st.previewGeneration}`)).status,409)

  const sseRes=await get(panel,'/api/events')
  const sseReader=sseRes.body.getReader()
  await sseReader.read() // initial state snapshot

  const streamRes=await get(panel,`/api/preview-stream?e=${st.epoch}&g=${st.previewGeneration}`)
  assert.equal(streamRes.status,200)
  assert.match(streamRes.headers.get('content-type')||'',/^multipart\/x-mixed-replace; boundary=openpocket-preview/)
  assert.equal(streamRes.headers.get('x-openpocket-preview-epoch'),String(st.epoch))
  const reader=streamRes.body.getReader()
  const dec=new TextDecoder()

  panel.setPreview('live',Uint8Array.of(0xff,0xd8,1,0xff,0xd9))
  const first=await reader.read()
  assert.equal(first.done,false)
  assert.match(dec.decode(first.value),/--openpocket-preview\r\nContent-Type: image\/jpeg\r\nContent-Length: 5\r\n\r\n/)
  // First frame wakes SSE once so hasPreview transitions false->true.
  const wake=await sseReader.read()
  assert.equal(JSON.parse(dec.decode(wake.value).match(/^data: (.*)$/m)[1]).hasPreview,true)

  const beforeRev=(await (await get(panel,'/api/state')).json()).revision
  panel.setPreview('live',Uint8Array.of(0xff,0xd8,2,3,0xff,0xd9))
  const second=await reader.read()
  assert.equal(second.done,false)
  assert.match(dec.decode(second.value),/Content-Length: 6\r\n\r\n/)
  // Steady streaming frames must not spam full-state SSE broadcasts.
  assert.equal((await (await get(panel,'/api/state')).json()).revision,beforeRev)

  // A slow reader has not asked for the last frame. Pause must discard it.
  const slowReader=(await get(panel,'/api/preview-stream')).body.getReader()
  panel.display.update({...panel.snapshot(),privacyPaused:true})
  assert.equal((await slowReader.read()).done,true)
  const closed=await reader.read()
  assert.equal(closed.done,true)
  assert.equal((await get(panel,'/api/preview-stream')).status,404)
  await sseReader.cancel()
})

test('cancelled SSE and preview-stream viewers never disrupt remaining viewers or panel.close()', async () => {
  const panel = createPocketPanel()
  panel.display.update({ ...panel.snapshot(), rtmp: 'streaming', previewId: 'live' })
  const st = await (await get(panel, '/api/state')).json()

  const sse1 = await get(panel, '/api/events')
  const sse2 = await get(panel, '/api/events')
  const r1 = sse1.body.getReader(), r2 = sse2.body.getReader()
  await r1.read(); await r2.read()

  const p1 = await get(panel, `/api/preview-stream?e=${st.epoch}&g=${st.previewGeneration}`)
  const p2 = await get(panel, `/api/preview-stream?e=${st.epoch}&g=${st.previewGeneration}`)
  const pr1 = p1.body.getReader(), pr2 = p2.body.getReader()

  // Cancel the first viewer of each kind; broadcasts must still succeed for the surviving viewers.
  await r1.cancel()
  await pr1.cancel()

  panel.telemetry({ device: { batteryPercent: 80, temperatureC: 35, overheat: false, voltageMv: 3900, currentMa: -400, gimbalMode: 'follow', yawRelativeDeg: 57, softLimitAxes: ['yaw'], recording: false, playback: false, captureMode: 'livestream', sdPresent: true, presets: [] } })
  panel.setPreview('live', Uint8Array.of(0xff, 0xd8, 9, 0xff, 0xd9))

  const frame = await pr2.read()
  assert.equal(frame.done, false)
  const snap = await (await get(panel, '/api/state')).json()
  assert.deepEqual(snap.telemetry.device.softLimitAxes, ['yaw'])

  panel.close()
  let sseDone = false
  for (let i = 0; i < 4 && !sseDone; i++) sseDone = (await r2.read()).done
  assert.equal(sseDone, true)
  assert.equal((await pr2.read()).done, true)
})
