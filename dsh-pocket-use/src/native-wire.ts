// Versioned JSON wire protocol between the core and a native bridge process: the authenticated
// client endpoint (connectBridgeWire / connectAppleBridgeWire), the serving endpoint
// (serveRemoteBridge), the canonical WebSocket v1 envelope and the clock-window bound.
// Keep byte-level behaviour consistent with the Swift and C++ bridges.
import {nativeFailure, StartupError} from './startup-diagnostics.js'
import {checkEdgeCall} from './edge-policy.js'
import {checkSelection, nativeMethods} from './native-port.js'
import type {NativePort, NativeMethod, NativeEvent, Fields, BridgeSelection} from './native-port.js'

export interface Wire {
  send(text: string): void
  receive(fn:(text:string)=>void, closed:()=>void):()=>void
  close():void
}
export interface Edge {
  now():number
  request(method:NativeMethod,args:Fields,signal:AbortSignal):Promise<unknown>
  onEvent(fn:(name:string,data:Fields,atMs:number)=>void):()=>void
  onClose?(fn:()=>void):()=>void
  /** Abort all outstanding I/O and release this lease's devices. */
  close():void
}
const maximum=2*1024*1024
const ttl=10000
const utf8 = new TextEncoder()
const bounded = (s:string) => s.length <= maximum && utf8.encode(s).length <= maximum
const fail=()=>Error('Bridge session unavailable')
/** The remote stamp was produced between local send and receipt. Intersect causal
 * bounds before exposing a port, so its motion clock never needs to step backwards. */
export function bridgeClockWindow(sent:number,received:number,atMs:unknown,prior?:{lower:number;upper:number}) {
  if(typeof atMs!=='number'||!Number.isFinite(atMs)||atMs<0||atMs>Number.MAX_SAFE_INTEGER||received<sent)throw fail()
  // Allow for the resolution of the two monotonic clocks.
  const lower=Math.max(atMs-received-1,prior?.lower ?? -Infinity)
  const upper=Math.min(atMs-sent+1,prior?.upper ?? Infinity)
  if(lower>upper)throw fail()
  return {lower,upper}
}
function read(text:string):Fields {
  if(typeof text!=='string'||!bounded(text))throw fail()
  const p=JSON.parse(text)
  if(!p||typeof p!=='object'||Array.isArray(p)||p.v!==1)throw fail()
  return p
}
function send(w:Wire, data:Fields){
  const s=JSON.stringify({v:1,...data})
  if(!bounded(s))throw fail()
  w.send(s)
}
function validDeadline(value:unknown) {
  const now=Date.now()
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>=now&&value<=now+30000
}
/** A private child pipe cannot be replayed by another party. A wall-clock step or a long
 * event-loop stall must not end a live session; stale media is dropped by monotonic age. */
function wellFormedDeadline(value:unknown) {
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>0
}
function uid(x:unknown):x is string{return typeof x==='string'&&/^[a-zA-Z0-9-]{1,80}$/.test(x)}
const knownEvents=['notification','datagram','frame','camera','mic','playback','lifecycle','action','scanCandidate']
function checkToken(x:string){if(typeof x!=='string'||x.length<32||x.length>256)throw fail()}
function sameSecret(a:string,b:unknown) {
  if(typeof b!=='string'||a.length!==b.length)return false
  let diff=0
  for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i)
  return diff===0
}

function primitive(method:string) {
  const prefix = method.split('.')[0]
  if (prefix === 'ble' || prefix === 'notification' || prefix === 'scanCandidate') return 'ble'
  if (['rtmp','sta','frame','camera','datagram'].includes(prefix)) return 'rtmp'
  if (prefix === 'audio' || prefix === 'playback') return 'audioOut'
  if (prefix === 'display' || prefix === 'action') return 'display'
  return 'lifecycle'
}

/** Canonical WebSocket v1 envelope. Embedded Apple stdio keeps its existing compact format. */
export function remoteEnvelopeWire(wire:Wire):Wire {
  function operation(p:Fields) {
    if (p.kind === 'call') return p.method
    if (p.kind === 'event') return p.name
    return p.kind
  }
  return {
    send(text) {
      const p = read(text), method = operation(p)
      if (typeof method !== 'string') throw fail()
      const {v, id, expires, ...rest} = p
      const encoded = JSON.stringify({...rest, version:v, epoch:p.epoch ?? null, requestId:id ?? 0,
        method, primitive:primitive(method), deadline:expires ?? Date.now()+ttl})
      if (!bounded(encoded)) throw fail()
      wire.send(encoded)
    },
    receive(fn,closed) {
      return wire.receive(text => {
        try {
          if (!bounded(text)) throw fail()
          const p = JSON.parse(text)
          if (!p || p.version !== 1 || !validDeadline(p.deadline) || 'v' in p || 'id' in p || 'expires' in p ||
              typeof p.method !== 'string' || p.method !== operation(p) || p.primitive !== primitive(p.method) ||
              !(p.kind === 'auth' ? p.epoch === null : uid(p.epoch)) ||
              !Number.isSafeInteger(p.requestId) ||
              (['call','reply','cancel'].includes(p.kind) ? p.requestId <= 0 : p.requestId !== 0)) throw fail()
          const {version, requestId, deadline, primitive:_, ...body} = p
          fn(JSON.stringify({...body, v:version, id:requestId, expires:deadline}))
        } catch { closed() }
      },closed)
    },
    close:()=>wire.close()
  }
}

/** Invoke from the platform's verified TLS upgrade callback with a fresh, locally approved edge. */
export function serveRemoteBridge(wire:Wire, edge:Edge, options:BridgeSelection & {secure:boolean;token:string;maximumDelayMs?:number}) {
  checkSelection(options);checkToken(options.token)
  if(options.secure!==true)throw fail()
  const epoch=crypto.randomUUID()
  let active=false,closed=false,sequence=0,lastId=0,lastHeard=Date.now()
  const watchdog=setInterval(()=>{if(Date.now()-lastHeard>15000)close()},5000)
  const pending=new Map<number,AbortController>()
  const lastStamp = new Map<string,number>()
  const deadlines=new Set<ReturnType<typeof setTimeout>>()
  const authTimer=setTimeout(()=>close(),5000)
  let off=()=>{}, offEvents=()=>{},offEdge=()=>{}
  function close() {
    if(closed)return
    closed=true;clearInterval(watchdog);clearTimeout(authTimer)
    for(const c of pending.values())c.abort()
    pending.clear();for(const timer of deadlines)clearTimeout(timer);deadlines.clear()
    off();offEvents();offEdge()
    try{edge.close()}finally{wire.close()}
  }
  const reply=(id:number,ok:boolean,value?:unknown,error?:StartupError)=>send(wire,{kind:'reply',epoch,id,ok,value,
    ...(error ? {error:{code:error.code,attStatus:error.detail.attStatus}} : {}),expires:Date.now()+ttl})
  off=wire.receive(text=>{
    try{
      const p=read(text)
      if(!active) {
        if(p.kind!=='auth'||!sameSecret(options.token,p.token))throw fail()
        active=true;clearTimeout(authTimer)
        send(wire,{kind:'ready',epoch,atMs:edge.now(),clockProbe:true,expires:Date.now()+ttl})
        offEdge=edge.onClose?.(close)??(()=>{})
        offEvents=edge.onEvent((name,data,atMs)=>{
          if (closed || !knownEvents.includes(name)) return
          if (!Number.isFinite(atMs) || atMs < 0 || atMs > edge.now()+1) { close();return }
          if (['frame','camera','mic','notification','datagram'].includes(name)) {
            const key = name === 'notification' ? name+String(data.channel) : name
            if (atMs < (lastStamp.get(key) ?? 0)) return
            lastStamp.set(key,atMs)
          }
          if (name === 'frame') {
            const bound = options.maximumDelayMs, original = data.captureEarliestMs
            const calibrated = typeof bound === 'number' && Number.isFinite(bound) && bound > 0 && bound <= 60000
            data = {...data, captureEarliestMs:calibrated && typeof original === 'number' &&
              Number.isFinite(original) && original <= atMs ? Math.min(original, atMs-bound) : null}
          }
          if(!closed && knownEvents.includes(name))try{send(wire,{kind:'event',epoch,seq:++sequence,name,data,atMs,expires:Date.now()+ttl})}catch{close()}
        })
        return
      }
      if(p.epoch!==epoch||!validDeadline(p.expires))throw fail()
      lastHeard=Date.now()
      if(p.kind==='ping'){
        if(p.probe!==undefined && !uid(p.probe))throw fail()
        send(wire,{kind:'pong',epoch,expires:Date.now()+ttl,
          ...(p.probe===undefined ? {} : {probe:p.probe,atMs:edge.now()})});return
      }
      if(!Number.isSafeInteger(p.id))throw fail()
      const id=p.id as number
      if(p.kind==='cancel'){pending.get(id)?.abort();return}
      if(p.kind!=='call'||id<=lastId||!nativeMethods.includes(p.method as NativeMethod)||!p.args||
         typeof p.args!=='object'||Array.isArray(p.args))throw fail()
      lastId=id
      const m=p.method as NativeMethod,args=p.args as Fields
      if(!checkEdgeCall(m,args,options))throw fail()
      if(m==='stop'){
        // Terminal, synchronous cancellation; never wait for a queued media/command operation.
        for(const c of pending.values())c.abort()
        reply(id,true);close();return
      }
      if(pending.size >= (m==='audio.stop'?25:24))throw fail()
      const abort=new AbortController();pending.set(id,abort)
      const timer=setTimeout(()=>{abort.abort();close()},(p.expires as number)-Date.now())
      deadlines.add(timer)
      const finish=(ok:boolean,value?:unknown,error?:StartupError)=>{
        clearTimeout(timer);deadlines.delete(timer);pending.delete(id)
        if(!closed)try{reply(id,ok&&!abort.signal.aborted,value,error)}catch{close()}
      }
      void Promise.resolve().then(()=>{
        abort.signal.throwIfAborted()
        return edge.request(m,args,abort.signal)
      }).then(v=>finish(true,v),e=>finish(false,undefined,e instanceof StartupError ? nativeFailure({code:e.code,attStatus:e.detail.attStatus}) : undefined))
    }catch{close()}
  },close)
  return {close}
}

/** Used by the embedded private socketpair and by connectRemoteBridge after TLS validation. */
export function connectBridgeWire(wire:Wire,token:string,signal:AbortSignal,heartbeat=false) {
  return openWire(wire,token,signal,heartbeat ? 'remote' : 'local')
}

/** Apple control requires the calibrated 21.6-unit velocity and 120 deg/s angle policy. */
export function connectAppleBridgeWire(wire:Wire,token:string,signal:AbortSignal) {
  return openWire(wire,token,signal,'apple')
}

async function openWire(wire:Wire,token:string,signal:AbortSignal,mode:'local'|'remote'|'apple'):Promise<NativePort>{
  const heartbeat = mode === 'remote'
  const deadlineOK = heartbeat ? validDeadline : wellFormedDeadline
  checkToken(token)
  let epoch='',lastSeq=0,id=0,closed=false
  let sentAt:number|undefined,probe:string|undefined
  let bounds:{lower:number;upper:number}
  const events=new Set<(e:NativeEvent)=>void>(),ends=new Set<()=>void>()
  const pending=new Map<number,{settle:(ok:boolean,value?:unknown)=>void}>()
  let ready!:()=>void, reject!:(e:Error)=>void
  const handshake=new Promise<void>((ok,no)=>{ready=ok;reject=no})
  let pulse:ReturnType<typeof setInterval>|undefined, lastPong=Date.now()
  let limit=setTimeout(()=>close(),5000)
  let off=()=>{}
  function close(){
    if(closed)return
    closed=true;clearInterval(pulse);clearTimeout(limit);signal.removeEventListener('abort',close)
    off();wire.close();reject(fail())
    for(const p of pending.values())p.settle(false)
    for(const fn of ends)fn()
    ends.clear();events.clear()
  }
  off=wire.receive(text=>{
    try{
      const p=read(text)
      if(!deadlineOK(p.expires))throw fail()
      if(!epoch){
        if(sentAt===undefined||p.kind!=='ready'||!uid(p.epoch)||
            (p.clockProbe!==undefined && typeof p.clockProbe!=='boolean'))throw fail()
        if (mode === 'apple' && p.motionPolicy !== 2) {
          reject(new StartupError('APPLE_BRIDGE_VERSION'))
          close()
          return
        }
        bounds=bridgeClockWindow(sentAt,performance.now(),p.atMs)
        epoch=p.epoch;clearTimeout(limit)
        if(p.clockProbe===true){
          // Separate process startup from the clock exchange. This packet cannot touch hardware.
          probe=crypto.randomUUID();limit=setTimeout(()=>close(),5000)
          sentAt=performance.now();send(wire,{kind:'ping',epoch,probe,expires:Date.now()+ttl})
        }else ready() // Old peers retain the wider, conservative authenticated bounds.
        return
      }
      if(p.epoch!==epoch)throw fail()
      if(p.kind==='pong'){
        if(probe!==undefined){
          if(p.probe!==probe||sentAt===undefined)throw fail()
          bounds=bridgeClockWindow(sentAt,performance.now(),p.atMs,bounds)
          probe=undefined;clearTimeout(limit);ready();return
        }
        if(!heartbeat||p.probe!==undefined)throw fail()
        lastPong=Date.now();return
      }
      if(p.kind==='reply'){
        if(!Number.isSafeInteger(p.id)||typeof p.ok!=='boolean')throw fail()
        pending.get(p.id as number)?.settle(p.ok,p.ok ? p.value : nativeFailure(p.error))
      }else if(p.kind==='event'){
        if(!Number.isSafeInteger(p.seq)||(p.seq as number)<=lastSeq||!knownEvents.includes(String(p.name))||
          typeof p.atMs!=='number'||!Number.isFinite(p.atMs)||!p.data||typeof p.data!=='object'||Array.isArray(p.data)||p.atMs<0)throw fail()
        lastSeq=p.seq as number
        for(const fn of events)fn({epoch,name:String(p.name),data:p.data as Fields,atMs:p.atMs})
      }else throw fail()
    }catch{close()}
  },close)
  if(closed)off()
  else if(signal.aborted)close()
  else {
    signal.addEventListener('abort',close,{once:true})
    try{sentAt=performance.now();send(wire,{kind:'auth',token})}catch{close()}
  }
  await handshake
  if(closed)throw fail()
  if(heartbeat) {
    pulse=setInterval(()=>{
      if(Date.now()-lastPong>15000){close();return}
      try{send(wire,{kind:'ping',epoch,expires:Date.now()+ttl})}catch{close()}
    },4000)
    ;(pulse as { unref?: () => void }).unref?.()
  }
  return { epoch,now:()=>performance.now()+bounds.upper,
    controlNow:()=>performance.now()+bounds.lower,close,
    onClose(fn){if(closed)fn();else ends.add(fn);return ()=>{ends.delete(fn)}},
    onEvent(fn){events.add(fn);return ()=>{events.delete(fn)}},
    async request(method,args,s){
      s.throwIfAborted()
      if(closed || pending.size>=24 && !['stop','audio.stop'].includes(method))throw fail()
      const requestId=++id, lifetime=method==='ble.connect'?25000:method==='ble.scan'?15000:ttl
      const expires=Date.now()+lifetime
      return new Promise((yes,no)=>{
        function settle(ok:boolean,value?:unknown){
          s.removeEventListener('abort',cancel);clearTimeout(timer);pending.delete(requestId)
          if(ok)yes(value);else no(value instanceof StartupError ? value : fail())
        }
        function cancel(){
          try{send(wire,{kind:'cancel',epoch,id:requestId,expires:Date.now()+ttl})}catch{close()}
          settle(false)
        }
        const timer=setTimeout(()=>{cancel();close()},lifetime)
        pending.set(requestId,{settle});s.addEventListener('abort',cancel,{once:true})
        try{send(wire,{kind:'call',epoch,id:requestId,method,expires,args})}catch{settle(false);close()}
      })
    }}
}

// Shared with the remote transports in remote-bridge.ts.
export {maximum as maxWireTextLength, fail as bridgeUnavailable, checkToken as checkBridgeToken}
