// Private child stdio is the authority. No listeners, DLL loads or GATT calls on import.
import {spawn,execFile} from 'node:child_process'
import {isAbsolute,win32} from 'node:path'
import {stat} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {StringDecoder} from 'node:string_decoder'
import {detectDeviceProfile} from '../lib/device-profiles.js'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {bridgeClockWindow} from '../lib/remote-bridge.js'
import {checkSelection,launchWindowsBridge,listWindowsPocketCameras} from '../lib/desktop-bridge.js'
import {untilAbort} from '../lib/transaction.js'
import {pickerNetworks} from '../lib/wifi-networks.js'
import {StartupError} from '../lib/startup-diagnostics.js'
import {version, buildId} from '../lib/release.js'
import {normalizePhoto,cropWebcam} from './photo.mjs'
import {openWebcam} from './webcam.mjs'
import {createSdMediaFtp} from './sd-media-ftp.mjs'
import {createPresetStore} from './preset-store.mjs'
import {createSavedWifiStore} from './saved-wifi-store.mjs'
import {resolveDefaultHelper} from './binary-resolver.mjs'

const startedAt = new Date().toISOString()

export function defaultWindowsHelper(options = {}) {
  return resolveDefaultHelper({ platform: 'win32', ...options })
}

export function isWindowsUnifiedHelper(source) {
  return typeof source === 'string' && source.length > 0
}

export async function windowsRuntimeInfo(source, inspect = stat) {
  const target = isWindowsUnifiedHelper(source) ? source : source?.ble
  let helperReady = false
  let helperMtime = null
  if (target) {
    try {
      const info = await inspect(target)
      if (info.isFile()) {
        helperReady = true
        helperMtime = info.mtime ? info.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z') : null
      }
    } catch { helperReady = false }
  }
  return { version, buildTag: buildId, pid: process.pid, startedAt, helperReady, helperMtime }
}

// Inspect files only. Opening a workbench must not start a worker or scan the radio.
export async function windowsFilesReady(paths, inspect=stat) {
  if (!paths) return false
  if (isWindowsUnifiedHelper(paths)) {
    try { return (await inspect(paths)).isFile() } catch { return false }
  }
  const folder=win32.dirname(paths.worker)
  const files=[paths.ble,paths.python,paths.ffmpeg,paths.worker,
    win32.join(folder,'win_media.py'),win32.join(folder,'win_audio.py'),
    win32.join(folder,'rtmp_receiver.py')]
  try {
    const info=await Promise.all(files.map(file=>inspect(file)))
    return info.every(file=>file.isFile())
  } catch { return false }
}

// A missing WLAN service or an older bridge still permits manual SSID entry.
export async function windowsWifiPickerReady(paths,inspect=stat) {
  if(!paths)return false
  if(isWindowsUnifiedHelper(paths)) {
    try { return (await inspect(paths)).isFile() } catch { return false }
  }
  const reader=win32.join(win32.dirname(paths.worker),'win_wifi.py')
  try { return (await inspect(reader)).isFile() } catch { return false }
}

export async function windowsWifiPicker(paths,run=execFile) {
  const empty={networks:[],security:'unknown',currentHidden:false,keychainAvailable:false,autoWifiAvailable:false}
  if(!paths)return empty
  const unified=isWindowsUnifiedHelper(paths)
  const exe=unified ? paths : paths.python
  const args=unified ? ['--wifi-networks'] : ['-I','-B',win32.join(win32.dirname(paths.worker),'win_wifi.py')]
  return new Promise(resolve=>{
    run(exe,args,{windowsHide:true,encoding:'utf8',timeout:5000,maxBuffer:65536},(err,out)=>{
      if(err)return resolve(empty)
      try {
        const {networks,currentHidden}=JSON.parse(out)
        if(!Array.isArray(networks))return resolve(empty)
        resolve({...empty,networks:pickerNetworks(networks),currentHidden:currentHidden===true})
      }catch{resolve(empty)}
    })
  })
}

// This helper owns one PocketUse record, entirely separate from Windows WLAN profiles.
// Older bridge bundles can still connect with a manually entered password.
export async function windowsSavedWifiStore(paths, inspect=stat, run=execFile, baseDir) {
  if(!paths)return
  const unified=isWindowsUnifiedHelper(paths)
  const checkFile=unified ? paths : win32.join(win32.dirname(paths.worker),'win_saved_wifi.py')
  try { if(!(await inspect(checkFile)).isFile())return } catch { return }
  const exe=unified ? paths : paths.python
  const args=unified ? ['--private-saved-wifi'] : ['-I','-B',checkFile,'--private-saved-wifi']
  return createSavedWifiStore(baseDir,(request,signal)=>new Promise((resolve,reject)=>{
    const fail=()=>reject(new Error('Wi-Fi credential operation unavailable'))
    const child=run(exe,args,
      {windowsHide:true,encoding:'utf8',timeout:5000,maxBuffer:4096,signal},(err,out)=>{
        if(err || signal?.aborted)return fail()
        try { resolve(JSON.parse(out)) } catch { fail() }
      })
    child.stdin.on('error',fail)
    child.stdin.end(JSON.stringify(request),'utf8')
  }),{legacy:false})
}

// An address stays in the Windows worker adapter. Each explicit scan issues
// fresh opaque IDs to the panel, including to paired sidebar clients.
export function windowsConsoleIO(paths, {list=listWindowsPocketCameras,launch=launchWindowsBridge,
  wifi=windowsWifiPicker,pickerAvailable=true,savedWifiStore}={}) {
  const unified=isWindowsUnifiedHelper(paths)
  const tools=unified ? paths : (paths && Object.freeze({...paths}))
  const bleExecutable=unified ? tools : tools?.ble
  const devices=new Map()
  const wifiPicker=!!tools && pickerAvailable
  const wifiStore=!!tools && !!savedWifiStore
  const defaultHelper=()=>bleExecutable ?? ''
  return {
    capabilities:{bridgeReady:!!tools,cameraAp:false,wifiPicker,wifiAutoSwitch:false,
      wifiLookup:false,wifiStore,debugAccess:false,sdReadOnly:unified,usbRndis:unified,usbWebcam:unified,webcamTelemetry:false,
      ...(!tools ? {setupHint:'请安装原生 pocket-use-win.exe，或在插件设置中配置 helperPath 或 windowsPaths 后重新加载插件。'} : {})},
    defaultHelper,selectHelper:defaultHelper,createPresetStore,
    ...(unified ? {createSdMedia:createSdMediaFtp,normalizePhoto,openWebcam,cropWebcam} : {}),
    runtimeInfo:()=>windowsRuntimeInfo(tools),
    ...(wifiPicker ? {wifiNetworks:()=>wifi(tools)} : {}),
    ...(wifiStore ? {createSavedWifiStore:()=>savedWifiStore} : {}),
    deviceKey(deviceId) {
      const address=devices.get(deviceId)
      return address ? createHash('sha256').update('pocket-use-win-ble-v1\0'+address,'utf8').digest('hex') : null
    },
    async discover(_path,signal) {
      devices.clear()
      signal.throwIfAborted()
      if(!tools || !bleExecutable)throw new StartupError('HELPER_START')
      const found=await list(bleExecutable,{enable:true},signal)
      signal.throwIfAborted()
      const rows=[], seen=new Set()
      for(const candidate of found) {
        const address=candidate.id.toLowerCase()
        if(!/^[0-9a-f]{12}$/.test(address) || /^0+$/.test(address) || seen.has(address))continue
        seen.add(address)
        const id=randomUUID()
        // An advertisement can include the address in its friendly name. Keep
        // only the model hint in that case, including an unverified or unknown model.
        const compact=candidate.name.toLowerCase().replace(/[^a-z0-9]/g,'')
        const name=compact.includes(address)
          ? detectDeviceProfile(candidate.name).displayName : candidate.name
        const rssi=Number.isInteger(candidate.rssi) && candidate.rssi>=-127 && candidate.rssi<=20 ? candidate.rssi : null
        devices.set(id,address)
        rows.push({id,name,rssi})
      }
      return rows
    },
    async launch(_path,choice,signal) {
      signal.throwIfAborted()
      const {deviceId,localAddress,publisher,maximumDelayMs,confirmPublisher}=choice
      const address=devices.get(deviceId)
      if(!tools)throw new StartupError('HELPER_START')
      if(deviceId==='usb_rndis') {
        if(!unified || publisher!==undefined || confirmPublisher!==undefined || maximumDelayMs!==undefined)
          throw new StartupError('FORM_INVALID')
        const wired={enable:true,deviceId,localAddress}
        checkSelection(wired)
        return launch(wired,tools,signal)
      }
      if(!address || publisher===localAddress || (publisher===undefined && typeof confirmPublisher!=='function'))
        throw new StartupError('FORM_INVALID')
      const lease=await launch({enable:true,deviceId:address,localAddress,publisher,maximumDelayMs,
        ...(publisher===undefined?{confirmPublisher}:{})},tools,signal)
      const underlying=lease.bridge.ble
      const ble={
        async scan(s) {
          const rows=await underlying.scan(s)
          return rows.filter(row=>row.id===address).map(()=>({id:deviceId,name:null}))
        },
        async connect(id,s) {
          if(id!==deviceId)throw new Error('Select the scanned camera')
          return underlying.connect(address,s)
        },
      }
      return {bridge:{...lease.bridge,ble},close:()=>lease.close()}
    },
  }
}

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
        if(!Array.isArray(rows)||rows.length>128||!rows.every(r=>/^[0-9a-f]{12}$/i.test(r.id)&&typeof r.name==='string'&&
          (r.rssi===undefined||r.rssi===null||(Number.isInteger(r.rssi)&&r.rssi>=-127&&r.rssi<=20))))throw Error()
        resolve(rows.map(({id,name,rssi})=>({id,name,rssi:Number.isInteger(rssi)?rssi:null})))
      }catch{reject(Error('Windows camera selection unavailable'))}
    })
  })
}

// One bounded, pipe-only crop per lease. The existing FFmpeg binary receives
// a single JPEG from memory. The normalized region is checked at both edges.
export function windowsCropImage(ffmpeg, {jpeg,x,y,width,height}, signal) {
  signal.throwIfAborted()
  const bytes=Buffer.from(jpeg,'base64')
  if(bytes.length>1048576 || bytes[0]!==255 || bytes[1]!==216)throw Error('Invalid JPEG')
  const filter=`crop='max(16,ceil(iw*${width}))':'max(16,ceil(ih*${height}))':floor(iw*${x}):floor(ih*${y}):exact=1`
  return new Promise((resolve,reject)=>{
    const child=execFile(ffmpeg,['-nostdin','-loglevel','error','-protocol_whitelist','pipe',
      '-max_pixels','2359296','-f','mjpeg','-i','pipe:0','-frames:v','1','-vf',filter,
      '-q:v','3','-f','mjpeg','pipe:1'],
      {windowsHide:true,encoding:'buffer',maxBuffer:1048576,timeout:4000,signal},(err,out)=>{
        if(err || signal.aborted || out[0]!==255 || out[1]!==216)return reject(Error('Windows JPEG crop failed'))
        resolve(out.toString('base64'))
      })
    child.stdin.on('error',()=>{})
    child.stdin.end(bytes)
  })
}

// One bounded, pipe-only WIC JPEG crop via the unified native Windows helper (no FFmpeg).
export function windowsNativeCropImage(executable, {jpeg,x,y,width,height}, signal, run=execFile) {
  signal.throwIfAborted()
  const bytes=Buffer.from(jpeg,'base64')
  if(bytes.length>1048576 || bytes[0]!==255 || bytes[1]!==216)throw Error('Invalid JPEG')
  return new Promise((resolve,reject)=>{
    const child=run(executable,['--crop',String(x),String(y),String(width),String(height)],
      {windowsHide:true,encoding:'buffer',maxBuffer:1048576,timeout:4000,signal},(err,out)=>{
        if(err || signal.aborted || !out || out[0]!==255 || out[1]!==216)return reject(Error('Windows JPEG crop failed'))
        resolve(out.toString('base64'))
      })
    child.stdin.on('error',()=>{})
    child.stdin.end(bytes)
  })
}

export function windowsWorkers(selection, paths, platform = process.platform) {
  if (isWindowsUnifiedHelper(paths)) {
    if (platform !== 'win32' || (!isAbsolute(paths) && !/^[a-z]:[\\/]/i.test(paths))) {
      throw Error('Windows requires a fixed absolute path to pocket-use-win.exe')
    }
    return {
      media:()=>helper(paths,['--private-media-v2',selection.localAddress,
        selection.deviceId==='usb_rndis' ? 'usb_rndis' : selection.publisher ?? '-',String(selection.maximumDelayMs ?? '-')]),
      ble:()=>helper(paths,['--private-ble',selection.deviceId]),
      crop:(args,signal)=>windowsNativeCropImage(paths,args,signal),
    }
  }
  if (platform !== 'win32' || ![paths.python,paths.worker,paths.ble,paths.ffmpeg].every(p=>typeof p==='string'&&isAbsolute(p)))
    throw Error('Windows requires fixed absolute paths to the local worker and tools')
  return {
    // Legacy workers stamp media after decoding. Reject those at startup,
    // before opening BLE or starting the camera.
    media:()=>helper(paths.python,['-I','-B','-u',paths.worker,'--private-media-v2',selection.localAddress,
      selection.publisher ?? '-',paths.ffmpeg,String(selection.maximumDelayMs ?? '-')]),
    ble:()=>helper(paths.ble,['--private-ble',selection.deviceId]),
    crop:(args,signal)=>windowsCropImage(paths.ffmpeg,args,signal),
  }
}

export async function openWindowsPort(selection, factories, signal) {
  signal.throwIfAborted()
  selection=Object.freeze({...selection})
  const usb=selection.deviceId==='usb_rndis'
  if(usb) {
    checkSelection(selection)
    if(selection.publisher!==undefined || selection.confirmPublisher!==undefined || selection.maximumDelayMs!==undefined)
      throw new StartupError('FORM_INVALID')
  }
  const auto=!usb && selection.publisher===undefined
  if(auto && typeof selection.confirmPublisher!=='function')throw new StartupError('FORM_INVALID')
  const epoch = randomUUID(), events = new Set(), closedEvents = new Set(), workers = new Map(), pending = new Map()
  const publisherLifetime=new AbortController()
  let resumeAfter=-Infinity
  let cropping=false
  let approval,bounds,lateFrame,lateTimer
  let serial=0, closed=false, bleLost=false
  const failure=()=>Error('Windows bridge operation unavailable')
  const now=()=>bounds?performance.now()+bounds.upper:performance.now()
  function clearLateFrame(){
    clearTimeout(lateTimer)
    lateTimer=lateFrame=undefined
  }
  publisherLifetime.signal.addEventListener('abort',clearLateFrame,{once:true})
  function deliver(event){
    if((event.name==='frame'||event.name==='camera') && resumeAfter!==-Infinity){
      // FFmpeg may emit a sample received during pause after resume. Compare
      // its *first* TCP read against the upper bound of the resume clock.
      const {sourceAtMs,pcm,channels,sampleRateHz}=event.data
      const duration=event.name==='camera'
        ? 1000*Buffer.byteLength(pcm,'base64')/(2*channels*sampleRateHz) : 0
      const earliest=sourceAtMs-duration-(selection.maximumDelayMs??0)
      if(!Number.isFinite(sourceAtMs)||sourceAtMs>event.atMs||!Number.isFinite(earliest)||earliest<=resumeAfter)return
    }
    for(const fn of events)fn(event)
  }
  function preview(event){
    if(publisherLifetime.signal.aborted)return
    // A slow parent can leave several JPEGs in different OS pipe reads.
    // Give already-late frames one short turn to coalesce across reads.
    // Use the lower clock bound so sampling error cannot delay fresh frames.
    if(bounds && performance.now()+bounds.lower-event.atMs>1000/30){
      lateFrame=event
      lateTimer??=setTimeout(()=>{
        const frame=lateFrame
        lateTimer=lateFrame=undefined
        if(frame && !publisherLifetime.signal.aborted){
          try{deliver(frame)}catch{close()}
        }
      },1)
      return
    }
    if(lateTimer)clearLateFrame()
    deliver(event)
  }
  function close() {
    if(closed)return
    closed=true
    publisherLifetime.abort()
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
  function dropBle(child) {
    if(closed)return
    if(child && workers.get('ble')!==child)return
    const current=workers.get('ble')
    bleLost=true
    if(!current)return
    workers.delete('ble')
    for(const request of [...pending.values()]) {
      if(request.kind==='ble')request.finish(false)
    }
    try{current.stdin.destroy()}catch{}
    try{current.kill()}catch{}
    deliver({epoch,name:'lifecycle',atMs:now(),data:{type:'link',link:'ble',connected:false}})
  }
  function start(kind) {
    if(workers.has(kind))return workers.get(kind)
    const child=factories[kind]()
    workers.set(kind,child)
    const failWorker=kind==='ble'?()=>dropBle(child):close
    let tail=''
    const decoder=new StringDecoder('utf8')
    child.stdout.on('data',chunk=>{
      if(closed || workers.get(kind)!==child)return
      try {
        // Large JPEGs can span hundreds of pipe reads. Search only new text
        // and flatten the accumulated line once when its delimiter arrives.
        const text=decoder.write(chunk)
        let start=0,end
        while((end=text.indexOf('\n',start))>=0) {
          if(tail.length+end-start>2097152)throw failure()
          const p=JSON.parse(tail+text.slice(start,end));tail='';start=end+1
          if(p.lost){failWorker();return}
          if(p.event) {
            const allowed=kind==='ble'?['notification']:['frame','camera','datagram','lifecycle','playback','mic']
            if(!allowed.includes(p.event)||!Number.isFinite(p.atMs))throw failure()
            const {event:name,atMs,...data}=p
            if(name==='lifecycle' && data.type==='link' && data.link==='rtmp' && data.connected===false)
              publisherLifetime.abort()
            const event={epoch,name,atMs,data}
            if(name==='frame')preview(event)
            else deliver(event)
          } else {
            const request=pending.get(p.id)
            if(typeof p.ok!=='boolean'||request&&request.kind!==kind)throw failure()
            request?.finish(p.ok,p.value)
          }
        }
        if(tail.length+text.length-start>2097152)throw failure()
        tail+=text.slice(start)
      } catch {failWorker()}
    })
    child.on('error',failWorker);child.stdout.on('error',failWorker);child.stdout.on('end',failWorker)
    child.on('exit',failWorker)
    return child
  }
  function invoke(kind,op,args,s) {
    s.throwIfAborted()
    if(closed || (kind==='ble' && bleLost) || (pending.size>=24 && op!=='audio.stop'))return Promise.reject(failure())
    const child=start(kind), id=++serial
    const failKind=kind==='ble'?()=>dropBle(child):close
    return new Promise((resolve,reject)=>{
      function finish(ok,value) {
        clearTimeout(timer);s.removeEventListener('abort',cancel);pending.delete(id)
        if(ok)resolve(value);else reject(failure())
      }
      function abandon() {
        // rtmp.peer is read-only; sta.send is a single UDP datagram whose cancellation
        // is tracked by datalink.ts without revoking the entire bridge lease.
        if(op==='rtmp.peer'||op==='sta.send'||op==='sta.close')return
        // The media worker also carries the live RTMP publisher. An uncertain STA open
        // releases only the STA socket so L1 recovery can retry without ending video.
        if(op==='sta.open'){
          void invoke('media','sta.close',{},AbortSignal.timeout(3000)).catch(()=>{})
          return
        }
        // Playback cancellation releases only the output lane. All other uncertain I/O revokes the lease.
        if(['audio.begin','audio.chunk','audio.end'].includes(op)){
          void invoke('media','audio.stop',{},AbortSignal.timeout(1000)).catch(close)
        }else failKind()
      }
      function cancel() {
        finish(false)
        abandon()
      }
      const timer=setTimeout(()=>{finish(false);(op==='sta.open'||op==='sta.close')?abandon():failKind()},op==='ble.connect'?25000:10000)
      pending.set(id,{kind,finish});s.addEventListener('abort',cancel,{once:true})
      const msg=kind==='ble'?{id,op,...args}:{id,op,args}
      if(child.stdin.writableLength>1048576){finish(false);failKind();return}
      child.stdin.write(JSON.stringify(msg)+'\n',e=>{if(e){finish(false);failKind()}})
    })
  }
  // Wait outside the worker RPC timeout. The worker owns a single TCP client
  // and checks the verified address under its lock before opening STA.
  async function authorize(s,openSta) {
    if(closed || approval)throw failure()
    approval=new AbortController()
    const permission=AbortSignal.any([publisherLifetime.signal,approval.signal,s,AbortSignal.timeout(60000)])
    try {
      const peer=await invoke('media','rtmp.peer',{},permission)
      permission.throwIfAborted()
      checkSelection({...selection,localAddress:peer})
      if(peer===selection.localAddress)throw failure()
      const accepted=await untilAbort(Promise.resolve(selection.confirmPublisher(peer,permission)),permission)
      permission.throwIfAborted()
      if(accepted!==true)throw failure()
      if(await invoke('media','rtmp.peer',{},permission)!==peer)throw failure()
      permission.throwIfAborted()
      if(openSta)return await invoke('media','sta.open',{peer},permission)
    } finally { approval=undefined }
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
    try { bounds=await sample(await sample()) }
    catch {
      signal.throwIfAborted()
      throw new StartupError('WINDOWS_WORKER_START')
    }
    return {epoch,supportsCrop:!!factories.crop,now:()=>performance.now()+bounds.upper,controlNow:()=>performance.now()+bounds.lower,
      ...(auto?{verifyPublisher:s=>authorize(s,false)}:{}),
      close,onClose(fn){if(closed)fn();else closedEvents.add(fn);return ()=>closedEvents.delete(fn)},
      onEvent(fn){events.add(fn);return ()=>events.delete(fn)},
      async request(method,args,s) {
        s.throwIfAborted()
        if(closed || !checkEdgeCall(method,args,selection))throw failure()
        if(method==='stop'){close();return true}
        if(method==='rtmp.stop')publisherLifetime.abort()
        if(method==='sta.close')approval?.abort()
        if(method==='sta.open' && auto)return authorize(s,true)
        if(method==='display.crop'){
          if(!factories.crop || cropping)throw failure()
          cropping=true
          try { return await factories.crop(args,AbortSignal.any([s,publisherLifetime.signal])) }
          finally { cropping=false }
        }
        if(method==='display.update'){
          if(args.view.privacyPaused===true){
            resumeAfter=Infinity
            clearLateFrame()
          }else if(resumeAfter===Infinity)resumeAfter=now()
          return true // the DSH panel already owns and renders ViewState
        }
        if(method==='ble.scan')return [{id:selection.deviceId,name:null}] // operator-selected OS address
        if(method.startsWith('ble.')){
          return invoke('ble',method,method==='ble.connect'?{deviceId:selection.deviceId}:args,s)
        }
        return invoke('media',method,args,s)
      }}
  }catch(e){close();throw e}
}
