import {createServer,isIPv4} from 'node:net'
import {untilAbort} from '../lib/transaction.js'
import {StartupError,startupFailure} from '../lib/startup-diagnostics.js'

function bindFailure(error) {
  if(error?.code==='EADDRINUSE')return new StartupError('RTMP_BIND_PORT')
  if(error?.code==='EADDRNOTAVAIL')return new StartupError('RTMP_BIND_ADDRESS')
  return new StartupError('RTMP_BIND')
}
const receiverCodes=new Set(['RTMP_HANDSHAKE','RTMP_COMMAND','RTMP_MEDIA','RTMP_TIMEOUT','RTMP_DISCONNECTED',
  'RTMP_PIPE','RTMP_BIND','RTMP_BIND_PORT','RTMP_BIND_ADDRESS'])

function privateAddress(address) {
  if(!isIPv4(address)) return false
  const [first,second]=address.split('.').map(Number)
  return first===10 || first===192 && second===168 || first===172 && second>=16 && second<=31
}

// Desktop owns TCP admission. Decoding, timestamps and STA use the Apple broker's clock and publisher.
export function desktopReceiver(port, selected, makeServer=createServer) {
  let server, socket, used=false, stopped=false, published=false, cancelBind, pendingSta
  const ingest=new AbortController()
  const unavailable=()=>Error('Selected RTMP receiver unavailable')
  const listeners=new Set(), phases=new Set()
  function dispatch(event) {
    if(event.name==='lifecycle' && event.data.type==='rtmpPhase') {
      const {phase,code}=event.data
      if(stopped || event.epoch!==port.epoch || !['tcp','published','failed'].includes(phase) || phases.has(phase))return
      phases.add(phase)
      event={epoch:event.epoch,atMs:event.atMs,name:'lifecycle',data:{type:'rtmpPhase',phase,
        ...(phase==='failed'?{code:receiverCodes.has(code)?code:'RTMP_PIPE'}:{})}}
    }
    for(const receive of listeners)receive(event)
  }
  const offEvents=port.onEvent?.(dispatch)
  function phase(value,code) {
    if(listeners.size)dispatch({name:'lifecycle',epoch:port.epoch,atMs:port.now(),
      data:{type:'rtmpPhase',phase:value,...(code?{code}:{})}})
  }
  function closeInput() {
    stopped=true;published=false
    cancelBind?.()
    ingest.abort()
    const listener=server;server=undefined
    listener?.close()
    socket?.destroy()
  }
  const off=port.onClose(closeInput)
  async function accept(peer) {
    if(stopped || socket || !privateAddress(peer.remoteAddress) ||
       selected.publisher !== undefined && peer.remoteAddress!==selected.publisher ||
       peer.localAddress!==selected.localAddress) {peer.destroy();return}
    socket=peer
    phase('tcp')
    peer.on('error',()=>peer.destroy())
    server?.close();server=undefined
    let failure='RTMP_DISCONNECTED'
    peer.setTimeout(15000,()=>{failure='RTMP_TIMEOUT';peer.destroy()})
    try {
      await port.request('rtmp.pipeStart',{peer:peer.remoteAddress},ingest.signal)
      for await(const chunk of peer) {
        for(let start=0;start<chunk.length;start+=65536) {
          const bytes=chunk.subarray(start,start+65536).toString('base64')
          const result=await port.request('rtmp.pipeFeed',{bytes},ingest.signal)
          if(typeof result?.bytes!=='string' || result.bytes.length>349528 || typeof result.done!=='boolean' || typeof result.published!=='boolean')throw unavailable()
          published=result.published
          if(published)phase('published')
          if(result.bytes) await new Promise((resolve,reject)=>peer.write(Buffer.from(result.bytes,'base64'),err=>err?reject(err):resolve()))
          if(result.done)return
        }
      }
    } catch(error) {
      if(failure!=='RTMP_TIMEOUT')failure=startupFailure(error,'RTMP_PIPE').code
    }
    finally {
      peer.destroy()
      if(!stopped) {
        phase('failed',failure)
        closeInput()
        // The caller still needs the BLE pipe to stop the camera if its publisher fails.
        try { await port.request('rtmp.stop',{},AbortSignal.timeout(2000)) } catch { /* Host owns the lease. */ }
      }
    }
  }
  async function authorizePeer(signal, openSta) {
    signal.throwIfAborted()
    const peer=socket, ip=peer?.remoteAddress
    if(stopped || !published || peer?.destroyed || !privateAddress(ip) || pendingSta)
      throw unavailable()
    if(selected.publisher !== undefined) {
      if(ip!==selected.publisher)throw unavailable()
      if(openSta)return port.request('sta.open',{},signal)
      return
    }
    if(typeof selected.confirmPublisher!=='function')throw unavailable()
    pendingSta=new AbortController()
    const permission=AbortSignal.any([signal,ingest.signal,pendingSta.signal])
    try {
      const allowed=await untilAbort(Promise.resolve(selected.confirmPublisher(ip,permission)),permission)
      permission.throwIfAborted()
      if(allowed!==true || stopped || !published || socket!==peer || peer.destroyed || peer.remoteAddress!==ip)
        throw unavailable()
      // The local authenticated helper checks its live RTMP peer again on the media queue.
      if(openSta)return await port.request('rtmp.pipeOpenSta',{peer:ip},permission)
    } finally {pendingSta=undefined}
  }
  return {...port,
    verifyPublisher:signal=>authorizePeer(signal,false),
    onEvent(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    close(){closeInput();off();offEvents?.();listeners.clear();port.close()},
    async request(method,args,signal) {
      signal.throwIfAborted()
      if(method==='rtmp.listen') {
        if(used || stopped || !privateAddress(selected.localAddress) ||
           selected.publisher !== undefined && !privateAddress(selected.publisher) || args.localAddress!==selected.localAddress ||
           args.port!==1935 || args.app!=='live' || args.streamKey!=='pocket')throw unavailable()
        used=true
        server=makeServer(peer=>{ void accept(peer) })
        try {
          await new Promise((resolve,reject)=>{
            cancelBind=error=>reject(bindFailure(error))
            signal.addEventListener('abort',cancelBind,{once:true})
            server.once('error',cancelBind)
            server.listen({host:selected.localAddress,port:1935,exclusive:true,signal:ingest.signal},resolve)
          })
          server?.on('error',error=>{phase('failed',bindFailure(error).code);closeInput()})
        } catch(error) {closeInput();throw error instanceof StartupError?error:bindFailure(error)}
        finally {
          signal.removeEventListener('abort',cancelBind)
          server?.off('error',cancelBind);cancelBind=undefined
        }
        return true
      }
      if(method==='rtmp.pipeOpenSta')throw unavailable()
      if(method==='sta.open') {
        if(Object.keys(args).length)throw unavailable()
        return authorizePeer(signal,true)
      }
      if(method==='sta.close')pendingSta?.abort()
      if(method==='stop' || method==='rtmp.stop')closeInput()
      return port.request(method,args,signal)
    }}
}
