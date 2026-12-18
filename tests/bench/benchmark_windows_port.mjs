// node tests/bench/benchmark_windows_port.mjs [project-root-or-unpacked-package]
// This exercises openWindowsPort and createDesktopBridge over anonymous pipes.
// A synthetic child replaces the OS helpers. No devices, sockets or files are opened
// for media. Times start at child send or parent RPC dispatch, excluding decoding.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'

const fps=30, frameBytes=50000, frameCount=120, pcmCount=189
const selection={enable:true,deviceId:'aa001122bbcc',localAddress:'192.168.4.1',publisher:'192.168.4.2'}
const self=fileURLToPath(import.meta.url)

function syntheticChild(){
  const jpeg=Buffer.alloc(frameBytes,42).toString('base64')
  const lumaGrid=Buffer.alloc(144,127).toString('base64')
  const send=p=>process.stdout.write(JSON.stringify(p)+'\n')
  function start(){
    const origin=performance.now()
    // Schedule against one clock so coarse platform timers cannot accumulate drift.
    function pace(count,period,emit){
      let index=0
      function tick(){
        const ptsMs=Math.round(index*period)
        const delay=origin+ptsMs-performance.now()
        if(delay>0.5){setTimeout(tick,Math.ceil(delay));return}
        emit(index++,ptsMs)
        if(index<count)tick()
      }
      tick()
    }
    pace(frameCount,1000/fps,(_,ptsMs)=>send({event:'frame',atMs:performance.now(),ptsMs,jpeg,lumaGrid}))
    pace(pcmCount,1024/48,(index,ptsMs)=>send({event:'camera',atMs:performance.now(),ptsMs,
      sampleRateHz:48000,channels:2,pcm:Buffer.alloc(4096,index).toString('base64')}))
  }
  createInterface({input:process.stdin}).on('line',line=>{
    const {id,op}=JSON.parse(line)
    // sta.close is an inert synthetic reply. The child owns no native handles.
    assert.ok(['clock','rtmp.listen','sta.close','rtmp.stop'].includes(op))
    send({id,ok:true,value:op==='clock'?performance.now():true})
    if(op==='rtmp.listen')start()
  })
}

function summary(values){
  assert.ok(values.length>0 && values.every(Number.isFinite))
  const sorted=values.toSorted((a,b)=>a-b)
  const quantile=p=>Number(sorted[Math.ceil(sorted.length*p)-1].toFixed(1))
  return {samples:values.length,p50Ms:quantile(0.5),p95Ms:quantile(0.95),maxMs:quantile(1)}
}

function occupy(ms){
  // Simulate a synchronous consumer. Yielding here would let libuv drain the pipe.
  const end=performance.now()+ms
  while(performance.now()<end){}
}

async function measure(openWindowsPort,createDesktopBridge,stallMs){
  const signal=AbortSignal.timeout(20000)
  const port=await openWindowsPort(selection,{
    media:()=>spawn(process.execPath,[self,'--synthetic-worker'],{
      stdio:['pipe','pipe','inherit'],windowsHide:true,shell:false,
    }),
    ble:()=>assert.fail('Unexpected BLE operation'),
  },signal)
  const device=createDesktopBridge(port,selection)
  const video=[],audio=[],control=[],unblocked=[]
  let timer,pending,problem,previous=-1,nextStall=300,stalls=0
  try{
    const listener=await device.bridge.rtmp.listen({
      localAddress:selection.localAddress,port:1935,app:'live',streamKey:'pocket',
    },signal)
    listener.onFrame(frame=>{
      video.push(port.now()-frame.received.atMs)
      if(frame.ptsMs<=previous || frame.jpeg.length!==frameBytes || frame.lumaGrid.length!==144)
        problem=Error('Invalid or disordered preview')
      previous=frame.ptsMs
      if(stallMs && frame.ptsMs>=nextStall){
        stalls++
        nextStall=Math.round(1000*(9+20*stalls)/fps)
        occupy(stallMs)
      }
      occupy(2)
    })
    listener.onCameraPcm(packet=>{
      const index=audio.length
      audio.push(port.now()-packet.received.atMs)
      if(packet.channels!==2 || packet.sampleRateHz!==48000 ||
         !Buffer.from(packet.pcm).equals(Buffer.alloc(4096,index)))problem=Error('PCM loss or reordering')
    })
    timer=setInterval(()=>{
      if(pending)return
      const before=performance.now(),sequence=stalls
      pending=port.request('sta.close',{},signal)
        .then(()=>{
          const elapsed=performance.now()-before
          control.push(elapsed)
          // A request already in flight when we block JS cannot complete
          // until the synthetic stall ends. Keep these in overall metrics.
          if(sequence===stalls)unblocked.push(elapsed)
        },err=>{problem=err})
        .finally(()=>{pending=undefined})
    },50)
    while(audio.length<pcmCount && !problem)await wait(25,undefined,{signal})
    await wait(60,undefined,{signal})
    clearInterval(timer)
    await pending
    if(problem)throw problem
    assert.equal(audio.length,pcmCount)
    assert.ok(video.length<=frameCount)
    return {stallMs,stalls,video:summary(video),videoLate:video.filter(ms=>ms>1000/fps).length,
      cameraPcm:summary(audio),controlRoundTrip:summary(control),outsideStalls:summary(unblocked)}
  }finally{
    clearInterval(timer)
    await device.close()
  }
}

async function run(args){
  if(args[0]==='--package'){
    if(!args[1])throw Error('Missing --package directory')
    args=args.slice(1)
  }
  if(args.length>1 || args[0]?.startsWith('-'))throw Error('Pass a project root or unpacked dsh-openpocket package')
  const root=args.length?resolve(args[0]):fileURLToPath(new URL('../',import.meta.url))
  const dir=existsSync(join(root,'native','windows.mjs'))?root:join(root,'dsh-openpocket')
  const {openWindowsPort}=await import(pathToFileURL(join(dir,'native','windows.mjs')))
  const {createDesktopBridge}=await import(pathToFileURL(join(dir,'lib','desktop-bridge.js')))
  const runs=[]
  for(const stall of [0,120])runs.push(await measure(openWindowsPort,createDesktopBridge,stall))
  console.log(JSON.stringify({fps,frameBytes,frameCount,pcmCount,runs},null,2))
}

if(process.argv[2]==='--synthetic-worker')syntheticChild()
else await run(process.argv.slice(2))
