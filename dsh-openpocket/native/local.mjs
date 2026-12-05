import {Socket} from 'node:net'
import {randomBytes} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {access,stat} from 'node:fs/promises'
import {constants} from 'node:fs'
import {StringDecoder} from 'node:string_decoder'
import {StartupError,startupFailure} from '../lib/startup-diagnostics.js'

export const appleMontage = process.platform === 'darwin'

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
async function launch(executable,args) {
  const {spawn}=await import('node:child_process')
  if(!['win32','darwin'].includes(process.platform)||typeof executable!=='string'||!isAbsolute(executable))throw Error('Select the native OS broker executable')
  await checkExecutable(executable)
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

/** Called only by the operator's Scan action. The unbound lease cannot be promoted to a writer. */
export async function discoverDesktop(executable,signal,onCandidate) {
  signal.throwIfAborted()
  if(process.platform !== 'darwin') throw new StartupError('HELPER_START')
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
        if (parsed) onCandidate(parsed)
      })
    }
    const rows=await port.request('ble.scan',{},lifetime)
    if(!Array.isArray(rows) || rows.length>128)throw new StartupError('BLE_UNAVAILABLE')
    return rows.map(row=>{
      const parsed = validCandidateRow(row)
      if (!parsed) throw new StartupError('BLE_UNAVAILABLE')
      return parsed
    })
  } catch (error) {
    if(signal.aborted)throw new StartupError('START_CANCELLED')
    if(!port)throw new StartupError('HELPER_START')
    throw startupFailure(error,'BLE_UNAVAILABLE')
  } finally {offEvent?.();port?.close();lease?.wire.close()}
}
