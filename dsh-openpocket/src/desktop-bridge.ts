import type {HardwareBridge, LifecycleEvent, Source, UiAction, ViewState} from './bridge.js'
import type {DiagnosticRecord} from './diagnostic-log.js'
import {nativeFailure} from './startup-diagnostics.js'
import {validateStreamConfig} from './livestream.js'
import {checkEdgeCall} from './edge-policy.js'
import {untilAbort} from './transaction.js'

export const nativeMethods = [
  'ble.scan','ble.connect','ble.arm','ble.write','ble.disconnect',
  'rtmp.listen','rtmp.stop','sta.open','sta.send','sta.close','ap.open','ap.close',
  'audio.begin','audio.chunk','audio.end','audio.stop','mic.open','mic.close','display.update','display.montage','display.crop','stop',
] as const
export type NativeMethod = typeof nativeMethods[number]
export type Fields = Record<string, unknown>
export interface NativeEvent { name: string; data: Fields; epoch: string; atMs: number }
export interface NativePort {
  readonly epoch: string
  readonly supportsCrop?: boolean
  /** Local receiver check only. Never forwarded as a wire method. */
  verifyPublisher?(signal: AbortSignal): Promise<void>
  /** Conservative upper bound in the native monotonic domain. */
  now(): number
  /** Lower clock bound for correlated BLE replies during startup. Motion always uses now(). */
  controlNow?(): number
  request(method: NativeMethod, args: Fields, signal: AbortSignal): Promise<unknown>
  onEvent(callback: (event: NativeEvent) => void): () => void
  onClose(callback: () => void): () => void
  close(): void
}
export interface BridgeSelection {enable: true; deviceId: string; localAddress: string}
export function checkSelection(s: BridgeSelection) {
  if (s?.enable !== true || typeof s.deviceId !== 'string' || !s.deviceId.trim() || s.deviceId.length > 160)
    throw new Error('Select a device and explicitly enable this bridge.')
  validateStreamConfig({receiver:s.localAddress, resolution:'480p', ssid:'validation',password:''})
}
export function packBytes(bytes: Uint8Array) {
  let out = ''
  for (let i=0;i<bytes.length;i+=8192) out += String.fromCharCode(...bytes.subarray(i,i+8192))
  return btoa(out)
}
export function unpackBytes(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit/3)*4 || !value.length) throw Error('Invalid binary field')
  const decoded = atob(value)
  if (decoded.length > limit) throw Error('Oversize binary field')
  // A per-byte mapping callback is expensive for every full-resolution JPEG.
  const result = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) result[i] = decoded.charCodeAt(i)
  return result
}
const actions = new Set<UiAction>(['center','selfie','emergencyStop','interrupt','mute','stopWatch','startWatch','toggleLayout',
  'togglePreview','togglePrivacy','profile480','profile720','nudgeLeft','nudgeRight','nudgeUp','nudgeDown',
  'steerLeft','steerRight','steerUp','steerDown','steerStop'])
const idle = () => AbortSignal.timeout(10000)

/** Adapts the operator's private OS broker (stdio, socketpair or authenticated WSS) to one generation. */
export function createDesktopBridge(port: NativePort, selection: BridgeSelection, nativeMontage = false,
                                    trace?: (entry: DiagnosticRecord) => void) {
  checkSelection(selection)
  const {deviceId,localAddress} = selection
  const lifetime = new AbortController()
  const handlers = new Map<string,Set<(e:NativeEvent)=>void>>()
  let usedBLE = false, usedMedia = false, connected = false, listening = false, sta = false, mic = false
  const stamp = () => ({epoch:port.epoch, atMs:port.now()})
  function on(name:string, fn:(e:NativeEvent)=>void) {
    const group = handlers.get(name) ?? new Set()
    handlers.set(name,group); group.add(fn)
    return () => { group.delete(fn) }
  }
  const dispatch = (e:NativeEvent) => { for (const fn of [...(handlers.get(e.name) ?? [])]) fn(e) }
  const mediaQueue:NativeEvent[] = []
  const gaps = new Map<string,number>()
  let scheduled = false, suspended = false, resumeAfter = -Infinity
  function allowMedia(e:NativeEvent) {
    if (suspended || e.atMs <= resumeAfter) return false
    const earliest = e.data.captureEarliestMs
    return e.name !== 'frame' || earliest == null ||
      (typeof earliest === 'number' && Number.isFinite(earliest) && earliest <= e.atMs && earliest > resumeAfter)
  }
  function reportGap(name:string, dropped:number) {
    dispatch({epoch:port.epoch,name:'lifecycle',atMs:port.now(),
      data:{type:'mediaGap',stream:name === 'camera' ? 'camera_mic' : 'user_mic',dropped}})
  }
  function drain() {
    scheduled=false
    const batch=mediaQueue.splice(0)
    for(const item of batch) {
      if (lifetime.signal.aborted) return
      if (!allowMedia(item)) continue
      if (item.name !== 'frame') {
        const missed=gaps.get(item.name)
        if(missed) {gaps.delete(item.name);reportGap(item.name,missed)}
      }
      if (port.now()-item.atMs <= 5000) {
        try { dispatch(item) } catch { lost();port.close();return }
      } else if (item.name !== 'frame') reportGap(item.name,1)
    }
  }
  function enqueue(e:NativeEvent) {
    if (!allowMedia(e)) return
    if (e.name === 'frame' || mediaQueue.filter(item=>item.name===e.name).length >= 8) {
      const oldest=mediaQueue.findIndex(item=>item.name===e.name)
      if(oldest>=0) {
        mediaQueue.splice(oldest,1)
        if(e.name!=='frame') gaps.set(e.name,(gaps.get(e.name)??0)+1)
      }
    }
    mediaQueue.push(e)
    if(!scheduled) {scheduled=true;queueMicrotask(drain)}
  }
  const offEvent = port.onEvent(e => {
    if (lifetime.signal.aborted || e.epoch !== port.epoch || !Number.isFinite(e.atMs)) return
    const age = port.now()-e.atMs
    const d = e.data
    const revoke = e.name === 'action' && e.data.action === 'emergencyStop' ||
      e.name === 'lifecycle' && (d.type === 'rtmpPhase' && d.phase === 'failed' && nativeFailure({code:d.code})?.code.startsWith('RTMP_') ||
        d.type === 'link' && d.connected === false ||
        d.type === 'foreground' && d.active === false || d.type === 'micInvalidated' || d.type === 'memoryPressure' ||
        d.type === 'thermal' && ['critical','serious'].includes(String(d.level)))
    if (!revoke && (age < -1 || age > 5000)) {
      if (e.name === 'notification') trace?.({level:'warn', category:'ble', event:'ble.drop',
        fields:{reason:'age', ageMs:Math.round(age), channel:typeof d.channel==='string'?d.channel:'unknown'}})
      if (e.name === 'camera' || e.name === 'mic') reportGap(e.name,1)
      return
    }
    const controlAge = (port.controlNow?.() ?? port.now())-e.atMs
    if (e.name === 'notification' && controlAge > 2000) {
      trace?.({level:'warn', category:'ble', event:'ble.drop',
        fields:{reason:'controlAge', ageMs:Math.round(age), controlAgeMs:Math.round(controlAge), channel:typeof d.channel==='string'?d.channel:'unknown'}})
      return
    }
    if (e.name === 'datagram' && age > 250) return
    if (e.name === 'lifecycle' && d.type === 'link' && d.link === 'ble' && d.connected === false) connected = false
    if (['frame','camera','mic'].includes(e.name)) enqueue(e)
    else dispatch(e)
  })
  function lost() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    dispatch({epoch:port.epoch,atMs:port.now(),name:'lifecycle',data:{type:'link',link:'rtmp',connected:false}})
    handlers.clear();offEvent()
  }
  const offClose = port.onClose(lost)
  const call = async (m:NativeMethod, args:Fields={}, s:AbortSignal=idle()) => {
    const signal=AbortSignal.any([s,lifetime.signal])
    signal.throwIfAborted()
    if(!checkEdgeCall(m,args,{enable:true,deviceId,localAddress}))throw Error('Operation outside the native bridge scope')
    return untilAbort(port.request(m,args,signal),signal)
  }
  function pcm<T extends Source>(e:NativeEvent,source:T) {
    const {sampleRateHz,channels} = e.data
    if ((sampleRateHz!==16000 && sampleRateHz!==48000) || (channels!==1 && channels!==2)) throw Error('Invalid PCM format')
    const data=unpackBytes(e.data.pcm,192000)
    if(data.byteLength%(2*channels)) throw Error('Incomplete PCM')
    return {source, received:{atMs:e.atMs,epoch:e.epoch},sampleRateHz,channels,pcm:data} as const
  }
  let audioSerial=0
  let playbackAbort: AbortController | undefined
  let audioActive=false
  let lastView: ViewState | undefined, rendering=false
  async function render() {
    rendering=true
    try { while(lastView && !lifetime.signal.aborted) {
      const view=lastView;lastView=undefined;await call('display.update',{view})
    } } catch { /* Closing the native display does not requeue an action. */ }
    finally { rendering=false }
  }
  const bridge:HardwareBridge={
    ble:{
      async scan(s) {
        const peers=await call('ble.scan',{},s)
        if (!Array.isArray(peers)) throw Error('Invalid device list')
        return peers.filter(p=>p?.id===deviceId).map(p=>({id:deviceId,name:typeof p.name==='string'?p.name:null}))
      },
      async connect(id,s) {
        if(id!==deviceId || usedBLE) throw Error('Device outside this generation')
        usedBLE=true
        await call('ble.connect',{id},s);connected=true
        return {
          async subscribeNotifications(fn){return on('notification',e=>{
            if(connected && (e.data.channel==='FFF4'||e.data.channel==='FFF5'))fn(e.data.channel,unpackBytes(e.data.bytes,4096),{epoch:e.epoch,atMs:e.atMs})
          })},
          async armNotifications(signal){if(!connected)throw Error('BLE closed');await call('ble.arm',{},signal)},
          async writeFFF5(bytes,signal){
            if(!connected)throw Error('BLE closed')
            const started = performance.now()
            const result = await call('ble.write',{bytes:packBytes(bytes)},signal)
            const ms = Math.round(performance.now() - started)
            const info = result && typeof result === 'object' ? result as Record<string, unknown> : undefined
            trace?.({level:'info', category:'ble', event:'ble.write', fields:{
              bytes:bytes.length, ms,
              ...(typeof info?.mtu === 'number' ? {mtu:info.mtu} : {}),
              ...(typeof info?.chunks === 'number' ? {chunks:info.chunks} : {}),
              ...(typeof info?.withResponse === 'boolean' ? {withResponse:info.withResponse} : {}),
            }})
          },
          async disconnect(){if(connected){connected=false;await call('ble.disconnect')}},
        }
      }
    },
    rtmp:{ async listen(bind,s) {
      if(usedMedia || bind.localAddress!==localAddress||bind.port!==1935||bind.app!=='live'||bind.streamKey!=='pocket')
        throw Error('Receiver outside selected scope')
      usedMedia=true
      await call('rtmp.listen',{...bind},s);listening=true
      return {previewId:'pocket-'+port.epoch,onFrame(fn){return on('frame',e=>{
        if(!listening || typeof e.data.ptsMs!=='number' || !Number.isFinite(e.data.ptsMs))return
        const lumaGrid=unpackBytes(e.data.lumaGrid,144)
        if(lumaGrid.length !== 144) return
        const earliest=e.data.captureEarliestMs
        fn({received:{epoch:e.epoch,atMs:e.atMs},ptsMs:e.data.ptsMs,
          captureEarliestMs:typeof earliest==='number' && Number.isFinite(earliest)&&earliest<=e.atMs?earliest:null,
          jpeg:unpackBytes(e.data.jpeg,1048576),lumaGrid})
      })},onCameraPcm(fn){return on('camera',e=>{if(listening)fn(pcm(e,'camera_mic'))})},
        ...(port.verifyPublisher ? { verifyPublisher: (signal: AbortSignal) =>
          port.verifyPublisher!(AbortSignal.any([signal, lifetime.signal])) } : {}),
        async openStaControl(signal){
          if(!listening||sta) throw Error('STA unavailable')
          await call('sta.open',{},signal);sta=true
          return {onDatagram(fn){return on('datagram',e=>{if(sta)fn(unpackBytes(e.data.bytes,16383),{epoch:e.epoch,atMs:e.atMs})})},
            async send(bytes,s){if(!sta)throw Error('STA closed');await call('sta.send',{bytes:packBytes(bytes)},s)},
            async close(){if(sta){sta=false;await call('sta.close')}}}
        },
        async stop(){if(listening){listening=false;sta=false;await call('rtmp.stop')}}
      }
    }},
    ap:{ async open(s) {
      if (usedMedia || !localAddress.startsWith('192.168.2.')) throw Error('AP UDP:9004 requires a 192.168.2.x camera interface')
      usedMedia=true
      await call('ap.open',{},s);listening=true;sta=true
      let controlClaimed=false
      return {
        previewId:'pocket-ap-'+port.epoch,
        onFrame(fn){return on('frame',e=>{
          if(!listening || typeof e.data.ptsMs!=='number' || !Number.isFinite(e.data.ptsMs))return
          const lumaGrid=unpackBytes(e.data.lumaGrid,144)
          if(lumaGrid.length !== 144) return
          const earliest=e.data.captureEarliestMs
          fn({received:{epoch:e.epoch,atMs:e.atMs},ptsMs:e.data.ptsMs,
            captureEarliestMs:typeof earliest==='number' && Number.isFinite(earliest)&&earliest<=e.atMs?earliest:null,
            jpeg:unpackBytes(e.data.jpeg,1048576),lumaGrid})
        })},
        onCameraPcm(){return ()=>{}},
        async openStaControl(){
          if(!listening||!sta||controlClaimed) throw Error('AP control unavailable')
          controlClaimed=true
          return {
            onDatagram(fn){return on('datagram',e=>{if(sta)fn(unpackBytes(e.data.bytes,16383),{epoch:e.epoch,atMs:e.atMs})})},
            async send(bytes,sig){if(!sta)throw Error('AP closed');await call('sta.send',{bytes:packBytes(bytes)},sig)},
            async close(){if(sta){sta=false;listening=false;await call('ap.close').catch(()=>{})}},
          }
        },
        async stop(){if(listening||sta){listening=false;sta=false;await call('ap.close')}},
      }
    }},
    audioOut:{
      async play(id,source,rate,s) {
        if(audioActive || !id || !Number.isSafeInteger(rate)||rate<8000||rate>192000)throw Error('Invalid playback')
        audioActive=true;const generation=++audioSerial
        playbackAbort=new AbortController()
        const playing=AbortSignal.any([s,lifetime.signal,playbackAbort.signal])
        const iterator=source[Symbol.asyncIterator]()
        const cancel=()=>{if(generation===audioSerial)void bridge.audioOut.stop().catch(()=>{})}
        s.addEventListener('abort',cancel,{once:true})
        try {
          await call('audio.begin',{id,rate},playing)
          while(true) {
            const next=await untilAbort(iterator.next(),playing)
            if(generation!==audioSerial) throw Error('Playback stopped')
            if(next.done)break
            if(next.value.length%2)throw Error('Unaligned PCM')
            for(let i=0;i<next.value.length;i+=8192)
              await call('audio.chunk',{id,bytes:packBytes(next.value.subarray(i,i+8192))},playing)
          }
          await call('audio.end',{id},playing)
        } catch(e) {cancel();throw e} finally {
          s.removeEventListener('abort',cancel);if(generation===audioSerial)audioActive=false
          void iterator.return?.().catch(()=>{})
        }
      },
      async stop(){++audioSerial;audioActive=false;playbackAbort?.abort();await call('audio.stop')},
      onPlayback(fn){return on('playback',e=>{
        const {phase,route,utteranceId}=e.data
        if((phase==='start'||phase==='end')&&(route==='speaker'||route==='headphones')&&typeof utteranceId==='string')
          fn({epoch:e.epoch,atMs:e.atMs,phase,route,utteranceId})
      })}
    },
    lifecycle:{now:stamp,onEvent(fn){return on('lifecycle',e=>fn({...e.data,epoch:e.epoch,atMs:e.atMs} as LifecycleEvent & ReturnType<typeof stamp>))},
      async openUserMic(fn,s){
        if(mic) throw Error('Microphone already active')
        mic=true
        const off=on('mic',e=>fn(pcm(e,'user_mic')))
        try{await call('mic.open',{},s)}catch(e){off();mic=false;throw e}
        return ()=>{if(mic){mic=false;off();void call('mic.close').catch(()=>{})}}
      }},
    display:{...(nativeMontage ? {
      async composeMontage(frames:readonly import('./bridge.js').VideoFrame[],s:AbortSignal) {
        return unpackBytes(await call('display.montage',{frames:frames.map(f=>({ptsMs:f.ptsMs,jpeg:packBytes(f.jpeg)}))},s),1048576)
      },
    } : {}), ...(nativeMontage || port.supportsCrop ? {
      async cropImage(jpeg:Uint8Array, region:import('./bridge.js').CropRegion, s:AbortSignal) {
        return unpackBytes(await call('display.crop',{jpeg:packBytes(jpeg),x:region.x,y:region.y,width:region.width,height:region.height},s),1048576)
      },
    } : {}),update(view){
      const pause = view.privacyPaused === true || view.rtmp === 'stopped'
      if (pause !== suspended) {
        suspended = pause
        if (!pause) resumeAfter = port.now()
        mediaQueue.length = 0
        gaps.clear()
        // A coalesced ordinary UI update must never hide a pause/resume boundary.
        // The wire enqueues calls synchronously in order, even with a pending ACK.
        lastView = undefined
        void call('display.update',{view:{...view}}).catch(() => { lost(); port.close() })
      } else {
        lastView = {...view}
        if (!rendering) void render()
      }
    },
      onAction(fn){return on('action',e=>{const a=e.data.action as UiAction;if(actions.has(a))fn(a)})}}
  }
  return {bridge, nativePort:port, async close(){if(!lifetime.signal.aborted)try{await port.request('stop',{},idle())}finally{lost();offClose();port.close()}}}
}


/** Fish Pocket transfers ownership of its socketpair descriptor to embedded Node exactly once. */
export async function connectEmbeddedBridge(fd:number,token:string,selection:BridgeSelection,signal:AbortSignal) {
  checkSelection(selection);signal.throwIfAborted()
  const path='../native/local.mjs'
  const io=await import(path)
  const {connectAppleBridgeWire}=await import('./remote-bridge.js')
  return createDesktopBridge(await connectAppleBridgeWire(io.embedded(fd),token,signal),selection,true)
}

export async function launchDesktopBridge(executable:string,selection:BridgeSelection & {publisher?:string;confirmPublisher?:(address:string,signal:AbortSignal)=>Promise<boolean>;maximumDelayMs?:number;gateBleExecutable?:string;trace?:(entry:DiagnosticRecord)=>void},signal:AbortSignal) {
  checkSelection(selection);signal.throwIfAborted()
  if(selection.publisher)checkSelection({...selection,localAddress:selection.publisher})
  if(selection.maximumDelayMs!==undefined && !(Number.isFinite(selection.maximumDelayMs)&&selection.maximumDelayMs>0&&selection.maximumDelayMs<=60000))
    throw Error('Invalid calibrated media delay')
  const path='../native/local.mjs'
  const io=await import(path)
  const {connectBridgeWire,connectAppleBridgeWire}=await import('./remote-bridge.js')
  if(selection.gateBleExecutable !== undefined) await io.checkExecutable(selection.gateBleExecutable)
  const {wire,token}=await io.desktop(executable,selection)
  const apple=io.isAppleBridge === true
  const connect=apple ? connectAppleBridgeWire : connectBridgeWire
  const port=await connect(wire,token,signal)
  try {
    const mediaPath='../native/desktop-rtmp.mjs'
    const media:NativePort=apple ? (await import(mediaPath)).desktopReceiver(port,selection) : port
    const gate='../native/gate-ble.mjs'
    const active=selection.gateBleExecutable === undefined ? media :
      await (await import(gate)).gatePort(selection.gateBleExecutable,selection,media,signal)
    return createDesktopBridge(active,selection,apple,selection.trace)
  } catch(error) {port.close();throw error}
}

/** Windows private WinRT and media workers, loaded only after explicit operator selection. */
export async function launchWindowsBridge(selection: BridgeSelection & {
    publisher?:string;confirmPublisher?:(address:string,signal:AbortSignal)=>Promise<boolean>;maximumDelayMs?:number},
    paths: {python:string;worker:string;ble:string;ffmpeg:string}, signal: AbortSignal) {
  checkSelection(selection)
  if (selection.publisher !== undefined) checkSelection({...selection,localAddress:selection.publisher})
  if (selection.publisher === selection.localAddress ||
      (selection.publisher === undefined && typeof selection.confirmPublisher !== 'function'))
    throw new Error('Select or confirm the Windows publisher')
  if (!/^[0-9a-f]{12}$/i.test(selection.deviceId) || /^0+$/.test(selection.deviceId) ||
      selection.maximumDelayMs !== undefined && !(Number.isFinite(selection.maximumDelayMs) &&
        selection.maximumDelayMs > 0 && selection.maximumDelayMs <= 60000)) throw Error('Invalid Windows device selection')
  const path = '../native/windows.mjs'
  const io = await import(path)
  const port: NativePort = await io.openWindowsPort(selection, io.windowsWorkers(selection,paths), signal)
  return createDesktopBridge(port, selection)
}

/** Invoke only from the user's 'Select Pocket 3' button; it does not connect or pair. */
export async function listWindowsPocketCameras(executable:string, options:{enable:true}, signal:AbortSignal):
    Promise<readonly {id:string;name:string;rssi?:number|null}[]> {
  if (options?.enable !== true) throw Error('Enable camera selection first')
  const path = '../native/windows.mjs'
  const io = await import(path)
  return io.listCandidates(executable,signal)
}

/** Bound by an official Windows host. Events from all four adapters use one QPC epoch. */
export interface WindowsHostBindings extends Pick<NativePort,'epoch'|'now'|'onEvent'|'onClose'|'close'> {
  winrtGatt?: NativePort['request']
  localRtmp?: NativePort['request']
  wasapi?: NativePort['request']
  display: NativePort['request']
}
export function createWindowsHostBridge(bindings:WindowsHostBindings, selection:BridgeSelection) {
  const port:NativePort={
    epoch:bindings.epoch, now:()=>bindings.now(), onEvent:cb=>bindings.onEvent(cb),
    onClose:cb=>bindings.onClose(cb), close:()=>bindings.close(),
    async request(method,args,s) {
      s.throwIfAborted()
      if(method==='stop'){ bindings.close();return true }
      const prefix=method.split('.')[0]
      const handler=prefix==='ble' ? bindings.winrtGatt :
        prefix==='audio'||prefix==='mic' ? bindings.wasapi :
        prefix==='rtmp'||prefix==='sta' ? bindings.localRtmp : bindings.display
      if(!handler) throw Error('Windows '+prefix+' adapter unavailable')
      return handler.call(bindings,method,args,s)
    }
  }
  return createDesktopBridge(port,selection)
}
