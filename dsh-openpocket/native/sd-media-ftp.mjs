// One short-lived, anonymous, passive connection per request. No discovery,
// filesystem, URL parser, arbitrary FTP verb or caller-controlled peer/port.
import {createConnection, isIPv4} from 'node:net'

const hardLimit = 25 * 1024 * 1024
const listingLimit = 1024 * 1024
const allowed = new Set(['USER','PASS','TYPE','EPSV','PASV','PWD','CWD','MLSD','LIST','SIZE','RETR','QUIT'])
const unsupported = new Set([500,501,502,504,522])
const fail = () => { throw Error('Camera media server unavailable or invalid response') }
const oversized = () => { throw Error('Camera media byte limit exceeded') }
const directory = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const filename = /^[a-z0-9][a-z0-9_-]{0,95}\.(?:jpe?g|dng|mp4)$/i

function privateV4(ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return false
  const [a,b,,last] = ip.split('.').map(Number)
  if (!last || last === 255) return false
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168
}
function validPath(path, file) {
  if (typeof path !== 'string' || path.length > 256 || /[^\x21-\x7e]|\.\./.test(path)) return false
  const parts = path.split('/')
  if (parts.shift() !== '' || parts.shift() !== 'DCIM') return false
  if (file && !filename.test(parts.pop() ?? '')) return false
  return parts.length <= 2 && parts.every(part=>directory.test(part))
}
function command(verb, argument) {
  if (!allowed.has(verb)) fail()
  const valid = verb === 'USER' ? argument === 'anonymous' :
    verb === 'PASS' ? argument === 'anonymous@' :
    verb === 'TYPE' ? argument === 'I' :
    verb === 'CWD' ? validPath(argument,false) :
    verb === 'SIZE' || verb === 'RETR' ? validPath(argument,true) : argument === undefined
  if (!valid) fail()
  return verb + (argument === undefined ? '' : ' ' + argument) + '\r\n'
}

function stamp(parts) {
  const [y,m,d,h,min,s] = parts.map(Number)
  const date = new Date(Date.UTC(y,m-1,d,h,min,s))
  if (y < 1970 || y > 2100 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m-1 ||
      date.getUTCDate() !== d || h > 23 || min > 59 || s > 59) return
  return date.toISOString()
}
function parseRow(line, machine, now) {
  if (line.length > 1024 || /[\x00-\x1f\x7f]/.test(line)) return
  let name, folder, size, modifiedAt
  if (machine) {
    const space = line.indexOf(' ')
    if (space <= 0) return
    const facts = new Map()
    for (const pair of line.slice(0,space).split(';')) {
      if (!pair) continue
      const [key,value] = pair.split('=')
      if (!value || facts.has(key.toLowerCase())) return
      facts.set(key.toLowerCase(),value)
    }
    const type = facts.get('type')?.toLowerCase()
    if (type !== 'dir' && type !== 'file') return
    folder = type === 'dir'
    size = facts.get('size')
    name = line.slice(space+1)
    const time = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.\d+)?$/.exec(facts.get('modify') ?? '')
    if (time) modifiedAt = stamp(time.slice(1))
  } else {
    const entry = /^([d-])[rwxstST-]{9}\+?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([a-z]{3})\s+(\d{1,2})\s+(\d{4}|\d{1,2}:\d\d)\s+(\S+)$/i.exec(line)
    if (!entry) return
    folder = entry[1] === 'd'
    size = entry[2]
    name = entry[6]
    const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(entry[3].toLowerCase()) + 1
    if (/^\d{4}$/.test(entry[5])) modifiedAt = stamp([entry[5],month,entry[4],0,0,0])
    else {
      const [hour,minute] = entry[5].split(':')
      const year = now.getUTCFullYear()
      modifiedAt = stamp([year,month,entry[4],hour,minute,0])
      if (modifiedAt && Date.parse(modifiedAt) > now.getTime()+86400000)
        modifiedAt = stamp([year-1,month,entry[4],hour,minute,0])
    }
  }
  if (folder) return directory.test(name) ? {name,folder} : undefined
  if (!filename.test(name)) return
  if (size !== undefined && (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)))) return
  return {name,folder, ...(size !== undefined ? {bytes:Number(size)} : {}), ...(modifiedAt ? {modifiedAt} : {})}
}

function passivePort(reply, ip) {
  let port
  if (reply.code === 229) {
    const match = /\(\|\|\|([1-9]\d{0,4})\|\)\.?$/.exec(reply.text)
    if (!match) fail()
    port = Number(match[1])
  } else {
    const match = /\(((?:\d{1,3},){5}\d{1,3})\)\.?$/.exec(reply.text)
    if (reply.code !== 227 || !match) fail()
    const parts = match[1].split(',')
    if (parts.slice(0,4).join('.') !== ip || parts.some(x=>Number(x)>255)) fail()
    port = Number(parts[4])*256 + Number(parts[5])
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail()
  return port
}

export function createSdMediaFtp({cameraIp, confirmed, localAddress, maxBytes=hardLimit, timeoutMs=15000}, connect=createConnection) {
  if (confirmed !== true || !privateV4(cameraIp) ||
      (localAddress !== undefined && (!privateV4(localAddress) || localAddress === cameraIp)))
    throw Error('Confirmed private camera address required')
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > hardLimit ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000) throw Error('Invalid media limits')

  async function session(caller, operation) {
    const timer = new AbortController()
    const signal = caller ? AbortSignal.any([caller,timer.signal]) : timer.signal
    signal.throwIfAborted()
    const deadline = setTimeout(()=>timer.abort(Error('Camera media timeout')),timeoutMs)
    const sockets = new Set()
    const close = () => { for (const socket of sockets) socket.destroy() }
    signal.addEventListener('abort',close,{once:true})
    async function dial(port) {
      signal.throwIfAborted()
      const socket = connect({host:cameraIp,port,family:4,localAddress,signal})
      sockets.add(socket)
      socket.once('close',()=>sockets.delete(socket))
      socket.on('error',()=>{})
      await new Promise((resolve,reject)=>{
        const failed=()=>{ cleanup(); reject(Error('Camera media connection failed')) }
        const ready=()=>{ cleanup(); resolve() }
        function cleanup() {
          socket.off('error',failed);socket.off('close',failed);socket.off('connect',ready)
        }
        socket.once('error',failed);socket.once('close',failed);socket.once('connect',ready)
      })
      signal.throwIfAborted()
      if (socket.remoteAddress !== cameraIp || localAddress && socket.localAddress !== localAddress) fail()
      return socket
    }
    try {
      const control = await dial(21)
      const reader = control[Symbol.asyncIterator]()
      let buffer = ''
      async function line() {
        while (!buffer.includes('\n')) {
          signal.throwIfAborted()
          const {value,done} = await reader.next()
          if (done || buffer.length + value.length > 16384) fail()
          buffer += value.toString('latin1')
        }
        const end = buffer.indexOf('\n')
        const text = buffer.slice(0,end).replace(/\r$/,'')
        buffer = buffer.slice(end+1)
        if (text.length > 2048 || /[\x00-\x1f\x7f]/.test(text)) fail()
        return text
      }
      async function response() {
        let text = await line()
        const header = /^([1-5]\d\d)([ -])/.exec(text)
        if (!header) fail()
        if (header[2] === '-') {
          for (let n=0; n<32; n++) {
            text = await line()
            if (text.startsWith(header[1]+' ')) break
            if (n===31) fail()
          }
        }
        return {code:Number(header[1]),text}
      }
      async function send(verb,arg) {
        signal.throwIfAborted()
        control.write(command(verb,arg),'ascii')
        return response()
      }
      if ((await response()).code !== 220) fail()
      let login = await send('USER','anonymous')
      if (login.code === 331) login = await send('PASS','anonymous@')
      if (login.code !== 230 || (await send('TYPE','I')).code !== 200) fail()

      async function transfer(verb,arg,limit) {
        let reply = await send('EPSV')
        if (unsupported.has(reply.code)) reply = await send('PASV')
        const socket = await dial(passivePort(reply,cameraIp))
        try {
          const first = await send(verb,arg)
          if (verb === 'MLSD' && unsupported.has(first.code)) return null
          if (first.code !== 125 && first.code !== 150) fail()
          const chunks = []
          let total = 0
          for await (const chunk of socket) {
            signal.throwIfAborted()
            total += chunk.length
            if (total > limit) oversized()
            chunks.push(chunk)
          }
          signal.throwIfAborted()
          const complete = await response()
          if (complete.code !== 226 && complete.code !== 250) fail()
          return Buffer.concat(chunks,total)
        } finally { socket.destroy() }
      }
      const result = await operation(send,transfer)
      signal.throwIfAborted()
      if ((await send('QUIT')).code !== 221) fail()
      return result
    } catch (error) {
      signal.throwIfAborted()
      if (error?.message === 'Camera media byte limit exceeded') oversized()
      fail()
    } finally {
      clearTimeout(deadline)
      signal.removeEventListener('abort',close)
      close()
    }
  }

  return Object.freeze({
    list(signal, photosOnly=false) {
      return session(signal,async (send,transfer)=>{
        const pending = ['/DCIM'], seen = new Set(), files = []
        const now = new Date()
        let remaining = 4 * listingLimit, machine = true
        while (pending.length && seen.size < 32) {
          const path = pending.shift()
          if (seen.has(path)) continue
          seen.add(path)
          if ((await send('CWD',path)).code !== 250) fail()
          const limit = Math.min(remaining, listingLimit)
          const data = machine ? await transfer('MLSD',undefined,limit) : null
          if (!data) machine = false
          const listing = data ?? await transfer('LIST',undefined,limit)
          remaining -= listing.length
          const folders = []
          for (const line of listing.toString('utf8').split(/\r?\n/)) {
            const row = parseRow(line,machine,now)
            if (!row) continue
            const full = path+'/'+row.name
            if (!validPath(full,!row.folder)) continue
            if (row.folder) { folders.push(full); continue }
            const extension = row.name.split('.').pop().toLowerCase()
            if (photosOnly && extension === 'mp4') continue
            files.push({path:full,extension, ...(row.bytes !== undefined ? {bytes:row.bytes} : {}),
              ...(row.modifiedAt ? {modifiedAt:row.modifiedAt} : {})})
          }
          pending.push(...folders.sort().reverse().slice(0,32))
          files.sort((a,b)=>(b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '') || b.path.localeCompare(a.path))
          if (files.length > 30) files.length = 30
        }
        return files
      })
    },
    async fetch(path,signal) {
      if (!validPath(path,true)) throw Error('Invalid DCIM media path')
      return session(signal,async (send,transfer)=>{
        const reply = await send('SIZE',path)
        let expected
        if (reply.code === 213) {
          if (!/^213 \d+$/.test(reply.text)) fail()
          expected = Number(reply.text.slice(4))
          if (expected > maxBytes) oversized()
          if (!expected) fail()
        } else if (!unsupported.has(reply.code)) fail()
        const data = await transfer('RETR',path,Math.min(expected ?? maxBytes,maxBytes))
        if (!data.length || expected !== undefined && expected !== data.length) fail()
        return data
      })
    },
  })
}
