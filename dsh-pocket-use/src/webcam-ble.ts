import {packBytes,unpackBytes} from './native-port.js'
import type {NativePort} from './native-port.js'
import {StartupError} from './startup-diagnostics.js'

type Notification = (channel:'FFF4'|'FFF5',bytes:Uint8Array)=>void
export interface WebcamBleSource {
  onNotification(fn:Notification):()=>void
  onClose(fn:()=>void):()=>void
  close():Promise<void>
}

export async function subscribeWebcamBle(port:NativePort,deviceId:string,signal:AbortSignal):Promise<WebcamBleSource> {
  const notifications=new Set<Notification>(), listeners=new Set<()=>void>()
  let closed=false, lost=false, closing:Promise<void>|undefined
  function disconnect() {
    if (closed) return
    closed=lost=true
    notifications.clear()
    port.close()
    for (const fn of listeners) {
      try { fn() } catch { /* One consumer cannot prevent cleanup for another. */ }
    }
    listeners.clear()
  }
  port.onClose(disconnect)
  port.onEvent(({epoch,name,data,atMs})=>{
    if (closed || epoch!==port.epoch) return
    if (name==='lifecycle' && data.type==='link' && data.link==='ble' && data.connected===false)
      return disconnect()
    if (name!=='notification') return
    // Use the native clock bounds so queued samples cannot revive stale readings.
    if (!Number.isFinite(atMs) || atMs>port.now()+1 || (port.controlNow?.() ?? port.now())-atMs>750) return
    const channel=data.channel
    if ((channel!=='FFF4' && channel!=='FFF5') || Object.keys(data).length!==2) return disconnect()
    let bytes:Uint8Array
    try {
      bytes=unpackBytes(data.bytes,4096)
      if (!bytes.length || packBytes(bytes)!==data.bytes) return disconnect()
    } catch { return disconnect() }
    for (const fn of notifications) {
      try { fn(channel,bytes.slice()) } catch { /* Isolate observers. */ }
    }
  })
  if (await port.request('ble.connect',{id:deviceId},signal)!==true || closed || signal.aborted)
    throw new StartupError('BLE_CONNECT_FAILED')
  return Object.freeze({
    onNotification(fn:Notification) {
      if (!closed) notifications.add(fn)
      return ()=>{notifications.delete(fn)}
    },
    onClose(fn:()=>void) {
      if (lost) fn()
      else if (!closed) listeners.add(fn)
      return ()=>{listeners.delete(fn)}
    },
    close() {
      if (closed) return closing ?? Promise.resolve()
      closed=true
      notifications.clear()
      listeners.clear()
      closing=port.request('ble.disconnect',{},AbortSignal.timeout(1000))
        .then(()=>{},()=>{}).finally(()=>port.close())
      return closing
    },
  })
}
