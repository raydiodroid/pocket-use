// Private child stdio is the authority. No listeners, DLL loads or GATT calls on import.
import {spawn,execFile} from 'node:child_process'
import {isAbsolute} from 'node:path'
import {randomUUID} from 'node:crypto'
import {StringDecoder} from 'node:string_decoder'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {bridgeClockWindow} from '../lib/remote-bridge.js'

function helper(executable, args) {
  const child = spawn(executable,args,{stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true})
  child.stdin.on('error',()=>{})
  return child
}

export function listCandidates(executable, signal) {
  signal.throwIfAborted()
  if(process.platform!=='win32' || !isAbsolute(executable))throw Error('Select the installed WinRT helper')
  return new Promise((resolve,reject)=>{
    execFile(executable,['--select-camera'],{signal,timeout:8000,maxBuffer:65536,windowsHide:true},(error,out)=>{
      try {
        if(error)throw error
        const rows=JSON.parse(out)
        if(!Array.isArray(rows)||rows.length>128||!rows.every(r=>/^[0-9a-f]{12}$/i.test(r.id)&&typeof r.name==='string'))throw Error()
        resolve(rows)
      }catch{reject(Error('Windows camera selection unavailable'))}
    })
  })
}

export function windowsWorkers(selection, paths) {
  if (process.platform !== 'win32' || ![paths.python,paths.worker,paths.ble,paths.ffmpeg].every(p=>typeof p==='string'&&isAbsolute(p)))
    throw Error('Windows requires fixed absolute paths to the local worker and tools')
  return {
    media:()=>helper(paths.python,['-I','-B','-u',paths.worker,'--private-media',selection.localAddress,
      selection.publisher,paths.ffmpeg,String(selection.maximumDelayMs ?? '-')]),
    ble:()=>helper(paths.ble,['--private-ble',selection.deviceId]),
  }
}

export async function openWindowsPort(selection, factories, signal) {
  signal.throwIfAborted()
  const epoch = randomUUID(), events = new Set(), closedEvents = new Set(), workers = new Map(), pending = new Map()
  let serial=0, closed=false
  const failure=()=>Error('Windows bridge operation unavailable')
  function close() {
    if(closed)return
    closed=true
    signal.removeEventListener('abort',close)
    for(const request of [...pending.values()])request.finish(false)
    for(const child of workers.values()) {
      // Dropping queued writes takes priority over flushing the pipe. Orderly device
      // shutdown uses rtmp.stop/ble.disconnect before close; an emergency revokes both now.
      child.stdin.destroy()
      child.kill()
    }
    workers.clear()
    for(const fn of closedEvents)fn()
    closedEvents.clear();events.clear()
  }
  function start(kind) {
    if(workers.has(kind))return workers.get(kind)
    const child=factories[kind]()
    workers.set(kind,child)
    let tail=''
    const decoder=new StringDecoder('utf8')
    child.stdout.on('data',chunk=>{
      if(closed)return
      try {
        tail+=decoder.write(chunk)
        let end
        while((end=tail.indexOf('\n'))>=0) {
          if(end>2097152)throw failure()
          const p=JSON.parse(tail.slice(0,end));tail=tail.slice(end+1)
          if(p.lost)throw failure()
          if(p.event) {
            const allowed=kind==='ble'?['notification']:['frame','camera','datagram','lifecycle','playback','mic']
            if(!allowed.includes(p.event)||!Number.isFinite(p.atMs))throw failure()
            const {event:name,atMs,...data}=p
            for(const fn of events)fn({epoch,name,atMs,data})
          } else {
            const request=pending.get(p.id)
            if(typeof p.ok!=='boolean'||request&&request.kind!==kind)throw failure()
            request?.finish(p.ok,p.value)
          }
        }
        if(tail.length>2097152)throw failure()
      } catch {close()}
    })
    child.on('error',close);child.stdout.on('error',close);child.stdout.on('end',close)
    child.on('exit',close)
    return child
  }
  function invoke(kind,op,args,s) {
    s.throwIfAborted()
    if(closed || (pending.size>=24 && op!=='audio.stop'))return Promise.reject(failure())
    const child=start(kind), id=++serial
    return new Promise((resolve,reject)=>{
      function finish(ok,value) {
        clearTimeout(timer);s.removeEventListener('abort',cancel);pending.delete(id)
        if(ok)resolve(value);else reject(failure())
      }
      function cancel() {
        finish(false)
        // Playback cancellation releases only the output lane. All other uncertain I/O revokes the lease.
        if(['audio.begin','audio.chunk','audio.end'].includes(op)){
          void invoke('media','audio.stop',{},AbortSignal.timeout(1000)).catch(close)
        }else close()
      }
      const timer=setTimeout(()=>{finish(false);close()},op==='ble.connect'?25000:10000)
      pending.set(id,{kind,finish});s.addEventListener('abort',cancel,{once:true})
      const msg=kind==='ble'?{id,op,...args}:{id,op,args}
      if(child.stdin.writableLength>1048576){finish(false);close();return}
      child.stdin.write(JSON.stringify(msg)+'\n',e=>{if(e){finish(false);close()}})
    })
  }
  signal.addEventListener('abort',close,{once:true})
  try {
    async function sample(prior) {
      const before=performance.now()
      const time=await invoke('media','clock',{},signal)
      return bridgeClockWindow(before,performance.now(),time,prior)
    }
    // The first private QPC query can include launching Python. Both use the
    // existing worker command and never load or invoke the BLE worker.
    const bounds=await sample(await sample())
    return {epoch,now:()=>performance.now()+bounds.upper,controlNow:()=>performance.now()+bounds.lower,
      close,onClose(fn){if(closed)fn();else closedEvents.add(fn);return ()=>closedEvents.delete(fn)},
      onEvent(fn){events.add(fn);return ()=>events.delete(fn)},
      async request(method,args,s) {
        s.throwIfAborted()
        if(closed || !checkEdgeCall(method,args,selection))throw failure()
        if(method==='stop'){close();return true}
        if(method==='display.update')return true // the DSH panel already owns and renders ViewState
        if(method==='ble.scan')return [{id:selection.deviceId,name:null}] // operator-selected OS address
        if(method.startsWith('ble.')){
          return invoke('ble',method,method==='ble.connect'?{deviceId:selection.deviceId}:args,s)
        }
        return invoke('media',method,args,s)
      }}
  }catch(e){close();throw e}
}
