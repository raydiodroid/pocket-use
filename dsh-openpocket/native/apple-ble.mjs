// The persistent Gate 0 helper communicates exclusively through inherited anonymous pipes.
import {spawn} from 'node:child_process'
import {StringDecoder} from 'node:string_decoder'
import {checkExecutable} from './apple-bridge.mjs'
import {checkEdgeCall} from '../lib/edge-policy.js'

const failure = () => Error('Gate 0 BLE pipe unavailable')
export async function gatePort(executable, selection, media, signal) {
  if (process.platform !== 'darwin') throw failure()
  await checkExecutable(executable)
  signal.throwIfAborted()
  return attachGatePipe(media, selection, signal, () => spawn(executable,
    ['--openpocket-ble-pipe',selection.deviceId,selection.localAddress], {shell:false,stdio:['pipe','pipe','ignore']}))
}

export function attachGatePipe(media, selection, signal, spawnSelected) {
  let child, pending, closed=false, stopping=false
  const handlers=new Set(), ends=new Set(), decoder=new StringDecoder('utf8')
  let tail=''
  const failureClose = () => close()
  const childEnded = () => { if (!stopping) close() }
  const unlisten = media.onEvent(e => { for (const fn of handlers) fn(e) })
  let unclose
  unclose = media.onClose(failureClose)
  function close() {
    if (closed) return
    closed=true
    signal.removeEventListener('abort',failureClose)
    unlisten(); unclose?.()
    pending?.finish(false)
    child?.stdin.destroy(); child?.kill()
    media.close()
    for (const fn of ends) fn()
    handlers.clear(); ends.clear()
  }
  function event(name,data,atMs=media.now()) {
    for (const fn of handlers) fn({name,data,atMs,epoch:media.epoch})
  }
  function line(value) {
    if (value==='LOST') { event('lifecycle',{type:'link',link:'ble',connected:false});return }
    if (value.startsWith('FRAME ')) {
      const match=/^FRAME (FFF[45]) (\d+(?:\.\d+)?) ((?:[0-9a-f]{2}){13,1023})$/.exec(value)
      if (!match || !Number.isFinite(Number(match[2]))) throw failure()
      event('notification',{channel:match[1],bytes:Buffer.from(match[3],'hex').toString('base64')},Number(match[2]))
      return
    }
    if (!pending) throw failure()
    if (value==='UNAVAILABLE') { pending.finish(false);return }
    if (pending.expected==='CANDIDATES' && value.startsWith('CANDIDATES ')) {
      const rows=JSON.parse(value.slice(11))
      if (!Array.isArray(rows) || rows.length>128) throw failure()
      pending.finish(true,rows.filter(p=>p?.id?.toUpperCase() === selection.deviceId.toUpperCase())
        .map(p=>({id:selection.deviceId,name:typeof p.name==='string'?p.name:null})))
    } else if (value===pending.expected) pending.finish(true,true)
    else throw failure()
  }
  function start() {
    if (child) return child
    child=spawnSelected()
    child.once('error',childEnded);child.once('exit',childEnded)
    child.stdin.on('error',childEnded);child.stdout.on('error',childEnded);child.stdout.on('end',childEnded)
    child.stdout.on('data',chunk=>{
      try {
        tail+=decoder.write(chunk)
        let end
        while (!closed && (end=tail.indexOf('\n'))>=0) {
          if(end>65536) throw failure()
          const value=tail.slice(0,end);tail=tail.slice(end+1);line(value)
        }
        if(tail.length>65536) throw failure()
      } catch { close() }
    })
    return child
  }
  signal.addEventListener('abort',failureClose,{once:true})
  if(signal.aborted) close()
  return {epoch:media.epoch,now:()=>media.now(),close,
    ...(media.verifyPublisher ? {verifyPublisher:s=>media.verifyPublisher(s)} : {}),
    onEvent(fn){handlers.add(fn);return ()=>handlers.delete(fn)},
    onClose(fn){if(closed) fn();else ends.add(fn);return ()=>ends.delete(fn)},
    async request(method,args,s) {
      s.throwIfAborted()
      if(closed || stopping || !checkEdgeCall(method,args,selection)) throw failure()
      if(method==='stop') {
        // Revoke the BLE writer before waiting for the media broker's terminal ACK.
        stopping=true; pending?.finish(false)
        child?.stdin.destroy(); child?.kill()
        try { return await media.request('stop',{},s) } finally { close() }
      }
      if(!method.startsWith('ble.')) return media.request(method,args,s)
      if(pending) throw failure()
      const entries={'ble.scan':['SCAN','CANDIDATES'],'ble.connect':['CONNECT','READY '+selection.deviceId.toUpperCase()],
        'ble.arm':['ARM','ARMED'],'ble.disconnect':['DISCONNECT','DISCONNECTED']}
      const [cmd,expected]=method==='ble.write' ? ['WRITE '+Buffer.from(args.bytes,'base64').toString('hex'),'WRITTEN'] : entries[method]
      const proc=start()
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(close,method==='ble.connect'?24000:8000)
        pending={expected,finish(ok,value){
          clearTimeout(timer);s.removeEventListener('abort',failureClose);pending=undefined
          if(ok) resolve(value);else reject(failure())
        }}
        s.addEventListener('abort',failureClose,{once:true})
        proc.stdin.write(cmd+'\n',err=>{if(err) childEnded()})
      })
    }}
}
