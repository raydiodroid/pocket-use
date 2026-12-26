import {Socket} from 'node:net'
import {randomBytes} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {access,stat} from 'node:fs/promises'
import {constants} from 'node:fs'
import {StringDecoder} from 'node:string_decoder'
import {StartupError,startupFailure} from '../lib/startup-diagnostics.js'
import {untilAbort} from '../lib/transaction.js'

export const isAppleBridge = process.platform === 'darwin' || process.platform === 'ios'

export function linkedOpenPocketBinding(loader = process._linkedBinding) {
  if (typeof loader !== 'function') return null
  try {
    const binding = loader.call(process, 'openpocket_native')
    return binding && typeof binding.openDiscoverBinding === 'function' && typeof binding.openDeviceBinding === 'function'
      ? binding : null
  } catch { return null }
}

export function hasEmbeddedIosBridge(loader = process._linkedBinding) {
  return linkedOpenPocketBinding(loader) !== null
}

function lines(input,output,release) {
  let closing=false
  return {
    send(text) {
      if(closing || output.destroyed || output.writableLength>4194304 || Buffer.byteLength(text)>2097152)throw Error('Closed native bridge')
      output.write(text+'\n')
    },
    receive(fn,closed) {
      let tail='', buffered=0
      const decoder=new StringDecoder('utf8')
      function chunk(data) {
        if(closing)return
        tail+=decoder.write(data);buffered+=data.length
        let lf
        while((lf=tail.indexOf('\n'))>=0){
          const line=tail.slice(0,lf);tail=tail.slice(lf+1)
          if(Buffer.byteLength(line)>2097152){closed();return}
          fn(line);if(closing)return
          buffered=Buffer.byteLength(tail)
        }
        if(buffered>2097152)closed()
      }
      input.on('data',chunk);input.on('end',closed);input.on('close',closed);input.on('error',closed)
      output.on('error',closed)
      return ()=>{input.off('data',chunk);input.off('end',closed);input.off('close',closed);input.off('error',closed);output.off('error',closed)}
    },
    close(){if(closing)return;closing=true;input.destroy();if(input!==output)output.destroy();release?.()}
  }
}
export function embedded(fd) {
  if(!Number.isSafeInteger(fd)||fd<3)throw Error('Expected a private embedded file descriptor')
  const stream=new Socket({fd,readable:true,writable:true})
  return lines(stream,stream)
}
export async function checkExecutable(executable) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) throw Error('Select an absolute executable path')
  try {
    if (!(await stat(executable)).isFile()) throw Error()
    await access(executable,constants.X_OK)
  } catch { throw Error('Configured native executable unavailable') }
}
async function launch(executable,args,signal) {
  const {spawn}=await import('node:child_process')
  if(!['win32','darwin'].includes(process.platform)||typeof executable!=='string'||!isAbsolute(executable))throw Error('Select the native OS broker executable')
  await checkExecutable(executable)
  signal?.throwIfAborted()
  const token=randomBytes(32).toString('hex')
  const child=spawn(executable,args,{shell:false,windowsHide:true,stdio:['pipe','pipe','ignore','pipe']})
  child.on('error',()=>child.stdout.destroy());child.stdio[3].on('error',()=>{});child.stdio[3].end(token+'\n')
  return {wire:lines(child.stdout,child.stdin,()=>child.kill()),token}
}


export async function desktop(executable, selection) {
  const args=['--openpocket-private-ipc',selection.deviceId,selection.localAddress]
  if(selection.publisher || selection.maximumDelayMs!==undefined)args.push(selection.publisher??'-')
  if(selection.maximumDelayMs!==undefined)args.push(String(selection.maximumDelayMs))
  return launch(executable,args)
}

function validCandidateRow(row) {
  if(!row || typeof row.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(row.id) ||
     typeof row.name !== 'string' || !row.name || row.name.length>256 ||
     !(row.rssi === null || Number.isInteger(row.rssi) && row.rssi >= -127 && row.rssi <= 20)) return null
  return {id:row.id,name:row.name,rssi:row.rssi}
}

const webcamBleMode = '--openpocket-webcam-ble-v1'
const macHelper = path => process.platform === 'darwin' && typeof path === 'string' &&
  path.startsWith('/') && !path.startsWith('//') && !/[\x00-\x1f\x7f]/.test(path)

// An older helper prints its offline message and exits zero on an unknown flag.
// Check the exact feature response without a device ID or an IPC session.
export async function supportsWebcamBle(executable) {
  if (!macHelper(executable)) return false
  const {execFile} = await import('node:child_process')
  return new Promise(resolve => {
    execFile(executable,[webcamBleMode],{shell:false,timeout:3000,maxBuffer:256,encoding:'utf8'},
      (error,stdout) => resolve(!error && stdout === 'openpocket-webcam-ble-v1\n'))
  })
}

// Pin to the latest operator scan. A selection may interrupt that scan as
// soon as the operator sees a candidate, before the complete list arrives.
let webcamScan
export async function launchWebcamBle(executable,deviceId,signal) {
  signal.throwIfAborted()
  const scan=webcamScan
  if (!macHelper(executable) || scan?.executable!==executable || !scan.ids.has(deviceId))
    throw new StartupError('BLE_CONNECT_FAILED')
  const lease=await launch(executable,[webcamBleMode,deviceId],signal)
  if (signal.aborted || webcamScan!==scan || !scan.ids.has(deviceId)) {
    lease.wire.close()
    throw new StartupError(signal.aborted ? 'START_CANCELLED' : 'BLE_CONNECT_FAILED')
  }
  return lease
}

/** Called only by the operator's Scan action. The unbound lease cannot be promoted to a writer. */
export async function discoverDesktop(executable,signal,onCandidate) {
  signal.throwIfAborted()
  if(process.platform !== 'darwin') throw new StartupError('HELPER_START')
  const scan=webcamScan={executable,ids:new Set()}
  const {connectBridgeWire}=await import('../lib/remote-bridge.js')
  signal.throwIfAborted()
  let lease,port,offEvent
  try {
    lease=await launch(executable,['--openpocket-discover'])
    // Authentication (5 s), warm clock probe (5 s), scan (15 s) and teardown.
    const lifetime=AbortSignal.any([signal,AbortSignal.timeout(27000)])
    port=await connectBridgeWire(lease.wire,lease.token,lifetime)
    if (typeof onCandidate === 'function') {
      offEvent = port.onEvent(e => {
        if (e.name !== 'scanCandidate' || lifetime.aborted) return
        const parsed = validCandidateRow(e.data)
        if (parsed && scan.ids.size<128) {
          scan.ids.add(parsed.id)
          onCandidate(parsed)
        }
      })
    }
    const rows=await port.request('ble.scan',{},lifetime)
    if(!Array.isArray(rows) || rows.length>128)throw new StartupError('BLE_UNAVAILABLE')
    const found=rows.map(row=>{
      const parsed = validCandidateRow(row)
      if (!parsed) throw new StartupError('BLE_UNAVAILABLE')
      return parsed
    })
    scan.ids=new Set(found.map(row=>row.id))
    return found
  } catch (error) {
    if(signal.aborted)throw new StartupError('START_CANCELLED')
    scan.ids.clear()
    if(!port)throw new StartupError('HELPER_START')
    throw startupFailure(error,'BLE_UNAVAILABLE')
  } finally {offEvent?.();port?.close();lease?.wire.close()}
}

export async function discoverEmbedded(signal, onCandidate, loader = process._linkedBinding) {
  signal.throwIfAborted()
  const binding = linkedOpenPocketBinding(loader)
  if (!binding) throw new StartupError('HELPER_START')
  const {connectBridgeWire} = await import('../lib/remote-bridge.js')
  signal.throwIfAborted()
  let wire, port, offEvent
  try {
    const raw = binding.openDiscoverBinding()
    const info = typeof raw === 'string' ? JSON.parse(raw) : null
    if (!info || !Number.isSafeInteger(info.fd) || typeof info.token !== 'string') throw new StartupError('HELPER_START')
    wire = embedded(info.fd)
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(27000)])
    port = await connectBridgeWire(wire, info.token, lifetime)
    if (typeof onCandidate === 'function') {
      offEvent = port.onEvent(e => {
        if (e.name !== 'scanCandidate' || lifetime.aborted) return
        const parsed = validCandidateRow(e.data)
        if (parsed) onCandidate(parsed)
      })
    }
    const rows = await port.request('ble.scan', {}, lifetime)
    if (!Array.isArray(rows) || rows.length > 128) throw new StartupError('BLE_UNAVAILABLE')
    return rows.map(row => {
      const parsed = validCandidateRow(row)
      if (!parsed) throw new StartupError('BLE_UNAVAILABLE')
      return parsed
    })
  } catch (error) {
    if (signal.aborted) throw new StartupError('START_CANCELLED')
    if (!port) throw new StartupError('HELPER_START')
    throw startupFailure(error, 'BLE_UNAVAILABLE')
  } finally {
    offEvent?.()
    port?.close()
    wire?.close()
  }
}

export function embeddedNativeReceiver(port, selected) {
  let publishedPeer = null
  let published = false
  let pendingSta
  function revoke() {
    publishedPeer = null
    published = false
    pendingSta?.abort()
  }
  async function authorizePeer(signal, openSta) {
    signal.throwIfAborted()
    if (!published || !publishedPeer || pendingSta || typeof selected.confirmPublisher !== 'function') {
      throw new Error('Selected RTMP publisher unavailable')
    }
    const peer = publishedPeer
    pendingSta = new AbortController()
    const permission = AbortSignal.any([signal, pendingSta.signal])
    try {
      const allowed = await untilAbort(Promise.resolve(selected.confirmPublisher(peer, permission)), permission)
      permission.throwIfAborted()
      if (allowed !== true || !published || publishedPeer !== peer) {
        throw new Error('Selected RTMP publisher rejected')
      }
      if (openSta) return await port.request('sta.open', { peer }, permission)
    } finally { pendingSta = undefined }
  }
  const offClose = port.onClose?.(revoke)
  const listeners = new Set()
  const offEvents = port.onEvent?.(event => {
    if (event.epoch === port.epoch && event.name === 'lifecycle') {
      if (event.data?.type === 'rtmpPhase') {
        if (event.data.phase === 'published') {
          published = true
          if (typeof event.data.peer === 'string') publishedPeer = event.data.peer
        } else if (event.data.phase === 'tcp' && typeof event.data.peer === 'string') {
          revoke()
          publishedPeer = event.data.peer
        } else if (event.data.phase === 'failed') {
          revoke()
        }
      } else if (event.data?.type === 'link' && event.data.link === 'rtmp' && event.data.connected === false) {
        revoke()
      }
    }
    for (const receive of listeners) receive(event)
  })
  return {
    ...port,
    // A preselected address is enforced in the native TCP listener.
    ...(selected.publisher === undefined ? { verifyPublisher: signal => authorizePeer(signal, false) } : {}),
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    close() { revoke(); offClose?.(); offEvents?.(); listeners.clear(); port.close() },
    async request(method, args, signal) {
      signal.throwIfAborted()
      if (method === 'stop' || method === 'rtmp.stop') revoke()
      if (method === 'sta.close') pendingSta?.abort()
      if (method === 'rtmp.pipeOpenSta' || method === 'sta.open' && args && Object.keys(args).length > 0) {
        throw new Error('Selected RTMP publisher rejected')
      }
      if (method === 'sta.open' && selected.publisher === undefined) {
        return authorizePeer(signal, true)
      }
      return port.request(method, args, signal)
    },
  }
}

export async function launchEmbedded(selection, signal, loader = process._linkedBinding) {
  signal.throwIfAborted()
  const binding = linkedOpenPocketBinding(loader)
  if (!binding) throw new StartupError('HELPER_START')
  const {checkSelection, createDesktopBridge} = await import('../lib/desktop-bridge.js')
  const {connectAppleBridgeWire} = await import('../lib/remote-bridge.js')
  checkSelection(selection)
  if (selection.publisher) checkSelection({...selection, localAddress: selection.publisher})
  if (selection.maximumDelayMs !== undefined && !(Number.isFinite(selection.maximumDelayMs) && selection.maximumDelayMs > 0 && selection.maximumDelayMs <= 60000)) {
    throw new Error('Invalid calibrated media delay')
  }
  const raw = binding.openDeviceBinding(JSON.stringify({
    deviceId: selection.deviceId,
    localAddress: selection.localAddress,
    ...(selection.publisher ? { publisher: selection.publisher } : {}),
    ...(selection.maximumDelayMs !== undefined ? { maximumDelayMs: selection.maximumDelayMs } : {}),
  }))
  const info = typeof raw === 'string' ? JSON.parse(raw) : null
  if (!info || !Number.isSafeInteger(info.fd) || typeof info.token !== 'string') throw new StartupError('HELPER_START')
  const wire = embedded(info.fd)
  const port = await connectAppleBridgeWire(wire, info.token, signal)
  try {
    const media = embeddedNativeReceiver(port, selection)
    return createDesktopBridge(media, selection, true, selection.trace)
  } catch (error) {
    port.close()
    wire.close()
    throw error
  }
}
