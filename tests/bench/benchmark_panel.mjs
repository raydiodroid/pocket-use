// Offline browser benchmark: loopback, a new temporary browser profile, a synthetic
// 640x360 JPEG sequence and an in-memory controller. No device or DSH profile.
// node tests/bench/benchmark_panel.mjs <unpacked-package> <chromium-executable> [ffmpeg]
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'

const [pkg,chromium,ffmpeg='ffmpeg',size='500,1150']=process.argv.slice(2)
if (!pkg || !chromium) throw Error('Specify a package directory and Chromium executable.')
if (!/^\d{3,4},\d{3,4}$/.test(size)) throw Error('Expected width,height')
const modulePath=name=>pathToFileURL(resolve(pkg,name)).href
const {createPocketPanel}=await import(modulePath('lib/ui-server.js'))
const {buildId}=await import(modulePath('lib/release.js')).catch(error=>{
  if (error.code==='ERR_MODULE_NOT_FOUND' && error.url===modulePath('lib/release.js')) return {buildId:'legacy'}
  throw error
})
const {listen}=await import(modulePath('web/loopback.mjs'))
const data=execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:rate=30',
  '-frames:v','12','-q:v','3','-threads','1','-f','mjpeg','pipe:1'],{timeout:10000,maxBuffer:4096*1024,windowsHide:true})
const pictures=[]
for(let i=0;i<data.length;) {
  const j=data.indexOf(Buffer.of(255,217),i)
  assert(j>i && data[i]===255 && data[i+1]===216)
  pictures.push(data.subarray(i,j+2));i=j+2
}
assert.equal(pictures.length,12)
const panel=createPocketPanel()
let releaseActions=0
panel.display.onAction(action=>{if(action==='steerStop')releaseActions++})
let sent=0,timer,start,streamStops=0
const privacyChanges=[]
const deviceId='00000000-0000-4000-8000-000000000010'
panel.bindConnection({capabilities:{bridgeReady:true},async interfaces(){return []},
  async scan(){return [{id:deviceId,name:'fixture',rssi:-40}]},async connect(){},
  async stop(){
    streamStops++
    clearTimeout(timer)
    panel.display.update({...panel.snapshot(),rtmp:'stopped',previewId:null,privacyPaused:true})
  }})
function post(route,body){
  const origin='http://127.0.0.1:31000'
  return panel.handleLoopback(new Request(origin+'/api/'+route,{method:'POST',
    headers:{origin,'content-type':'application/json','x-pocket-use-action':'1'},body:JSON.stringify(body)}))
}
const {generation,scanGeneration}=await (await post('scan',{generation:0})).json()
assert.equal((await post('connect',{generation,scanGeneration,deviceId,localAddress:'192.168.2.1',
  ssid:'fixture',password:'',resolution:'720p',controlRoute:'sta',requireNewPairing:false})).status,204)
let applied=0, stops=0
panel.bindDeviceControl(async input=>{
  if(input.scope==='privacy'){
    privacyChanges.push(input.paused)
    // Keep producing synthetic frames during the pause to exercise the privacy barrier.
    panel.display.update({...panel.snapshot(),privacyPaused:input.paused})
    return {applied:['privacy'],status:{privacyPaused:input.paused}}
  }
  assert(input.scope==='gimbal' && input.joystick)
  if (!input.joystick.x && !input.joystick.y) stops++
  else applied++
  return {applied:[],status:{}}
})
panel.display.update({...panel.snapshot(),rtmp:'streaming',previewId:'synthetic',profile:'720p'})
function frame(){
  const i=sent++
  panel.telemetry({attitude:{yawDeg:i/10,pitchDeg:0,rollDeg:0,blocked:false,limit:false},
    device:{yawRelativeDeg:i/10,voltageMv:3800+i%3,batteryPercent:90,presets:[]}})
  panel.setPreview('synthetic',pictures[i%pictures.length])
  timer=setTimeout(frame,Math.max(1,start+sent*1000/30-performance.now()))
}

// This runs after sampling so extra DOM reads, scrolling and clicks cannot skew the benchmark.
async function checkPreview(preview,frames){
  const byId=id=>document.getElementById(id)
  const frame=byId('preview-frame'),surface=byId('preview-surface')
  if(!surface && !byId('preview-return') && !byId('preview-dismiss'))return 'skipped-legacy'
  const fail=reason=>{throw Object.assign(new Error(reason),{check:reason})}
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  async function until(reason,ready){
    const deadline=performance.now()+2500
    while(!ready()){
      if(performance.now()>=deadline)fail(reason)
      await sleep(25)
    }
  }
  const shown=node=>!!node && !node.hidden && node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) &&
    node.getBoundingClientRect().width>0 && node.getBoundingClientRect().height>0
  const unique=()=>document.querySelectorAll('#preview').length===1 && surface.contains(preview) &&
    document.querySelectorAll('#preview-surface img').length===1
  const floating=()=>surface.dataset.floating==='true'
  const docked=()=>!floating() && getComputedStyle(surface).position!=='fixed' &&
    !shown(byId('preview-return')) && !shown(byId('preview-dismiss'))
  const inFrame=()=>frame.getBoundingClientRect().top>=-1 && frame.getBoundingClientRect().bottom<=innerHeight+1
  const live=()=>unique() && shown(preview) && preview.hasAttribute('src') && preview.naturalWidth===640
  const cleared=()=>docked() && unique() && !preview.hasAttribute('src') && !shown(preview)
  async function center(){
    frame.scrollIntoView({block:'center',behavior:'instant'})
    // Let IntersectionObserver see re-entry before the next scroll, including after dismiss.
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
  }
  const click=async id=>{
    const button=byId(id)
    await until('Button is missing, disabled or obscured: #'+id,()=>{
      if(!shown(button) || button.disabled)return false
      const r=button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
    })
    button.click()
  }
  if(!frame || !surface || !byId('preview-message') || !byId('privacy-veil'))fail('Missing preview markup')
  await center()
  await until('Main preview did not show the synthetic image',()=>inFrame() && docked() && live())
  const root=document.scrollingElement
  // Some tall headless viewports fit the entire panel. Only this test page needs extra space.
  if(root.scrollHeight-innerHeight < scrollY+frame.getBoundingClientRect().bottom+200){
    const spacer=document.createElement('div')
    spacer.style.height='150vh'
    document.body.append(spacer)
    // A non-overlay scrollbar can now consume part of the window width.
    await center()
  }
  async function scrollAway(){
    const anchor=frame.getBoundingClientRect()
    window.scrollBy({top:anchor.bottom+50,behavior:'instant'})
    await until('Scrolling did not move the main frame above the viewport',()=>frame.getBoundingClientRect().bottom<=0)
    await until('Floating preview did not appear',()=>floating() && live())
    const r=surface.getBoundingClientRect(), image=preview.getBoundingClientRect()
    const rightGap=root.clientWidth-r.right
    if(getComputedStyle(surface).position!=='fixed' || r.top < -1 || r.top>80 || rightGap < -1 || rightGap>80 ||
       r.width<100 || r.width>=anchor.width || r.height<48 || r.bottom>innerHeight || r.left<0 ||
       image.width<r.width-6 || image.height<r.height-6 || Math.abs(image.left-r.left)>3 || Math.abs(image.top-r.top)>3)
      fail('Floating preview is not a visible compact image at top right')
    const after=frame.getBoundingClientRect()
    if(Math.abs(after.height-anchor.height)>2 || Math.abs(after.width-anchor.width)>2)
      fail('Floating changed frame dimensions '+[anchor.width,anchor.height,after.width,after.height].join(','))
    const before=frames.length
    await until('Floating preview stopped receiving images',()=>frames.length>=before+2 && live() && floating())
  }
  await scrollAway()
  await click('preview-return')
  await until('Return did not restore the main preview',()=>inFrame() && docked() && live())
  await scrollAway()
  await click('preview-dismiss')
  await until('Dismiss did not close the floating preview',docked)
  window.scrollBy({top:50,behavior:'instant'})
  await sleep(180)
  if(floating() || frame.getBoundingClientRect().bottom>0)fail('Dismiss did not last for the current scroll')
  await center()
  await until('Main preview did not recover after dismiss',()=>inFrame() && docked() && live())
  await scrollAway()
  await click('privacy-toggle')
  const paused=()=>cleared() && shown(byId('privacy-veil'))
  await until('Pause did not clear the image, hide the float and show the veil',paused)
  await center()
  await sleep(180)
  if(!paused() || (await fetch('api/preview')).status!==404)fail('A frame was available during privacy pause')
  await click('privacy-resume-btn')
  await until('Resume did not restore live preview',()=>live() && !shown(byId('privacy-veil')))
  await scrollAway()
  await click('stream-stop')
  const message=byId('preview-message')
  const stopped=()=>cleared() && !shown(byId('privacy-veil')) && shown(message) &&
    message.textContent.includes('已停播') && byId('stream-stop').disabled
  await until('Normal stop did not show 已停播 with no image, float or privacy veil',stopped)
  await center()
  await sleep(180)
  if(!stopped() || !inFrame() || (await fetch('api/preview')).status!==404)fail('Stopped view did not stay clear')
  return 'passed'
}

// Runs in the fixture tab only, with the actual packaged HTML, CSS, module and event stream.
async function measure(checkPreview){
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  const pad=document.getElementById('gimbal-joystick'),preview=document.getElementById('preview')
  const frames=[],turns=[],releases=[]
  let turnAt=0,stopAt=0,errors=0,edits=0
  const fetchReal=window.fetch.bind(window)
  window.fetch=async function(path,opts){
    const vector=path==='api/device-control' && JSON.parse(opts.body).joystick
    const turn=vector && vector.x<0 && turnAt
    const release=path==='api/action' && JSON.parse(opts.body).action==='steerStop'
    const stop=(release || vector && !vector.x && !vector.y) && stopAt
    if(turn)turnAt=0
    if(stop)stopAt=0
    const r=await fetchReal(path,opts)
    if(!r.ok && (release || vector)) errors++
    if(turn) turns.push(performance.now()-turn)
    if(stop) releases.push(performance.now()-stop)
    return r
  }
  preview.addEventListener('load',()=>frames.push(performance.now()))
  const observer=new MutationObserver(records=>{edits+=records.length})
  observer.observe(document.getElementById('connection-form'),{attributes:true,subtree:true,childList:true})
  await fetchReal('fixture-start')
  await sleep(500)
  frames.length=0; edits=0
  const begin=performance.now()
  const rect=pad.getBoundingClientRect()
  if(!rect.width || !rect.height)throw Error('Missing joystick')
  function move(type,x) {
    pad.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:1,pointerType:'mouse',button:0,
      clientX:rect.left+rect.width*x,clientY:rect.top+rect.height/2}))
  }
  for(let i=0;i<12;i++){
    move('pointerdown',.85)
    await sleep(18)
    turnAt=performance.now()
    move('pointermove',.15)
    await sleep(235)
    stopAt=performance.now()
    move('pointerup',.15)
    await sleep(70)
  }
  const elapsed=performance.now()-begin
  const gaps=frames.slice(1).map((v,i)=>v-frames[i])
  const percentile=(a,n)=>Math.round(a.toSorted((a,b)=>a-b)[Math.ceil(a.length*n)-1]*10)/10
  const result=[Math.round(frames.length*10000/elapsed)/10,percentile(gaps,.95),turns.length,
    percentile(turns,.5),percentile(turns,.95),releases.length,percentile(releases,.95),errors,edits]
  observer.disconnect()
  window.fetch=fetchReal
  const report=new URLSearchParams({stats:result.join(',')})
  try {report.set('ui',await checkPreview(preview,frames))}
  catch(error){
    report.set('ui','failed')
    report.set('reason',error.check || 'Unexpected browser error during preview checks')
  }
  await fetchReal('fixture-result?'+report)
}

const {promise,resolve:finish,reject}=Promise.withResolvers()
const server=await listen(async req=>{
  const url=new URL(req.url)
  if(url.pathname==='/fixture-start' && !timer){
    start=performance.now();frame()
    return new Response(null,{status:204})
  }
  if(url.pathname==='/fixture-result'){
    const stats=(url.searchParams.get('stats')??'').split(',').map(Number)
    const previewChecks=url.searchParams.get('ui'),reason=url.searchParams.get('reason')
    if (stats.length===9 && stats.every(Number.isFinite))finish({stats,previewChecks,reason})
    else reject(Error('Incomplete browser sample'))
    return new Response(null,{status:204})
  }
  if(url.pathname==='/fixture-error'){
    reject(Error('Browser could not sample the packaged controls. Check the preview and joystick markup.'))
    return new Response(null,{status:204})
  }
  const res=await panel.handleLoopback(req)
  if(url.pathname!=='/panel.mjs')return res
  return new Response(await res.text()+'\n;('+measure.toString()+')('+checkPreview.toString()+
    ').catch(()=>fetch("fixture-error"))', {headers:res.headers})
},0)
const profile=await mkdtemp(join(tmpdir(),'pocket-use-measure-'))
let child,timeout
try{
  child=spawn(chromium,['--headless','--disable-background-networking','--disable-sync','--no-first-run',
    '--no-default-browser-check','--disable-component-update','--disable-default-apps',
    '--user-data-dir='+profile,'--window-size='+size,server.url],{stdio:'ignore',windowsHide:true})
  child.once('error',()=>reject(Error('Browser unavailable')))
  child.once('exit',()=>reject(Error('Browser exited early')))
  timeout=setTimeout(()=>reject(Error('No browser result within 30 seconds. Check Chromium startup and panel loading.')),30000)
  const {stats,previewChecks,reason}=await promise
  const [fps,p95GapMs,turns,turnP50Ms,turnP95Ms,stopsSeen,stopP95Ms,errors,formMutations]=stats
  console.log(JSON.stringify({buildId,fps,p95GapMs,turns,turnP50Ms,turnP95Ms,stopsSeen,stopP95Ms,
    errors,formMutations,applied,releaseActions,zeroVectors:stops,previewChecks,...(reason?{reason}:{})}))
  assert(turns===12 && stopsSeen===12 && Math.max(stops,releaseActions)===12 && !errors,
    'Expected twelve successful joystick reversals and releases')
  assert(['passed','skipped-legacy'].includes(previewChecks),reason || 'Invalid preview check result')
  if(previewChecks==='passed'){
    assert.equal(releaseActions,12)
    assert.equal(stops,0,'Release should send one stop action without a second center vector')
    assert.deepEqual(privacyChanges,[true,false],'Expected one privacy pause and one resume')
    assert.equal(streamStops,1,'Expected one normal stream stop')
  }
} finally {
  clearTimeout(timeout);clearTimeout(timer);panel.close()
  await server.close()
  if(child?.pid && child.exitCode===null) {
    const done=once(child,'exit')
    child.kill()
    await Promise.race([done,delay(1500)])
  }
  await rm(profile,{force:true,recursive:true,maxRetries:8,retryDelay:150})
}
