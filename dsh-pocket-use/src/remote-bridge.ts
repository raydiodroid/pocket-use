// Remote bridge transports: outbound WSS client, inbound authenticated acceptance, and mounting
// on an operator-controlled TLS listener. The wire protocol itself lives in native-wire.ts.
import {untilAbort} from './transaction.js'
import {checkSelection} from './native-port.js'
import type {NativePort, BridgeSelection} from './native-port.js'
import {createDesktopBridge} from './desktop-bridge.js'
import {
  bridgeUnavailable as fail, checkBridgeToken as checkToken, connectBridgeWire, maxWireTextLength as maximum,
  remoteEnvelopeWire, serveRemoteBridge,
} from './native-wire.js'
import type {Edge, Wire} from './native-wire.js'

// Public './remote-bridge' surface and lib/remote-bridge.js deep imports.
export {bridgeClockWindow, remoteEnvelopeWire, serveRemoteBridge, connectBridgeWire, connectAppleBridgeWire} from './native-wire.js'
export type {Edge, Wire} from './native-wire.js'

type RemoteSelection = BridgeSelection & {
  credentialRef: string
  resolveCredential(ref:string): HeadersInit | Promise<HeadersInit>
  loopbackTest?: boolean
  /** Camera-side upper bound, including measured jitter. Unknown until field calibration. */
  maximumDelayMs?: number
}

async function remoteToken(options:RemoteSelection) {
  try {
    if (!options.credentialRef?.trim() || typeof options.resolveCredential !== 'function') throw fail()
    const headers = new Headers(await options.resolveCredential(options.credentialRef))
    const token = /^Bearer ([^\s]+)$/i.exec(headers.get('authorization') ?? '')?.[1]
    if (!token) throw fail()
    checkToken(token)
    return token
  } catch { throw fail() }
}

/** A connected WebSocket adapted without a third-party library. */
function webSocketWire(socket: WebSocket):Wire {
  return {send(s){if(socket.readyState!==1||socket.bufferedAmount>maximum)throw fail();socket.send(s)},
    receive(fn,closed){
      const incoming=(e:MessageEvent)=>{if(typeof e.data==='string')fn(e.data);else closed()}
      socket.addEventListener('message',incoming)
      socket.addEventListener('close',closed);socket.addEventListener('error',closed)
      return ()=>{socket.removeEventListener('message',incoming);socket.removeEventListener('close',closed);socket.removeEventListener('error',closed)}
    },close(){socket.close()}}
}
export function remoteAddress(url:string, loopbackTest = false) {
  let addr:URL
  try { addr = new URL(url) } catch { throw fail() }
  const local = loopbackTest && addr.protocol === 'ws:' && ['127.0.0.1','[::1]'].includes(addr.hostname)
  if ((!local && addr.protocol !== 'wss:') || addr.username || addr.password || addr.search || addr.hash) throw fail()
  return addr
}
async function openRemoteWire(rawWire: Wire, token: string, options: RemoteSelection, signal: AbortSignal) {
  return createDesktopBridge(await connectBridgeWire(remoteEnvelopeWire(rawWire), token, signal, true), options)
}

/** The accepting transport must authenticate this exact TLS connection against the
 * selected edge (for example, via a pinned client certificate) before credential lookup.
 * A server-side TLS handshake alone does not identify the caller. */
export type IncomingRemoteSelection = RemoteSelection & {
  authenticatePeer(wire: Wire, deviceId: string, signal: AbortSignal): boolean | Promise<boolean>
}
export async function acceptRemoteBridge(rawWire: Wire, options: IncomingRemoteSelection, signal: AbortSignal) {
  let token: string
  try {
    checkSelection(options)
    const limit = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    limit.throwIfAborted()
    if (typeof options.authenticatePeer !== 'function' ||
        await untilAbort(Promise.resolve(options.authenticatePeer(rawWire, options.deviceId, limit)), limit) !== true)
      throw fail()
    limit.throwIfAborted()
    token = await untilAbort(remoteToken(options), limit)
    limit.throwIfAborted()
  } catch {
    try { rawWire.close() } catch {}
    throw fail()
  }
  return openRemoteWire(rawWire, token, options, signal)
}

export async function connectRemoteBridge(url:string,options:RemoteSelection,signal:AbortSignal){
  checkSelection(options);signal.throwIfAborted()
  const address = remoteAddress(url, options.loopbackTest)
  const token = await remoteToken(options)
  signal.throwIfAborted()
  const socket=new WebSocket(address)
  const waiting=AbortSignal.any([signal,AbortSignal.timeout(5000)])
  await new Promise<void>((yes,no)=>{
    const clean=()=>{socket.removeEventListener('open',open);socket.removeEventListener('error',error);socket.removeEventListener('close',error);waiting.removeEventListener('abort',error)}
    const open=()=>{clean();yes()}, error=()=>{clean();socket.close();no(fail())}
    socket.addEventListener('open',open);socket.addEventListener('error',error);socket.addEventListener('close',error)
    waiting.addEventListener('abort',error,{once:true});if(waiting.aborted)error()
  })
  return openRemoteWire(webSocketWire(socket), token, options, signal)
}


/** Attach to the existing, operator-controlled TLS listener. The edge is acquired only after authentication. */
export async function mountRemoteBridge(server:unknown,path:string,selection:RemoteSelection, acquire:()=>Edge){
  checkSelection(selection)
  const token = await remoteToken(selection)
  const adapter='../native/tls-websocket.mjs'
  const tls=await import(adapter)
  let leased=false
  return tls.mount(server,path,(wire:Wire)=>{
    let edge:Edge|undefined
    const lazy:Edge={
      now(){if(edge)return edge.now();if(leased)throw fail();edge=acquire();leased=true;return edge.now()},
      request(m,a,s){if(!edge)throw fail();return edge.request(m,a,s)},
      onEvent(fn){if(!edge)throw fail();return edge.onEvent(fn)},
      onClose(fn){return edge?.onClose?.(fn)??(()=>{})},
      close(){if(edge){try{edge.close()}finally{edge=undefined;leased=false}}}
    }
    return serveRemoteBridge(remoteEnvelopeWire(wire),lazy,{...selection,token,secure:true})
  },selection.loopbackTest === true) as ()=>void
}
export function edgeFromNativePort(port:NativePort):Edge {
  return {now:()=>port.now(),request:(m,a,s)=>port.request(m,a,s),
    onEvent:fn=>port.onEvent(e=>{if(e.epoch===port.epoch)fn(e.name,e.data,e.atMs)}),onClose:fn=>port.onClose(fn),close:()=>port.close()}
}
