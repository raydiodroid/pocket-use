// Dedicated, local, pipe-only capture lease. Loading this module neither probes
// devices nor asks for media permissions. Only an explicit open launches a child.
import {spawn} from 'node:child_process'
import {isWindowsExePath} from '../lib/platform-config.js'
import {validWebcamControl, validWebcamInfo, validWebcamProfile, validWebcamReading} from '../lib/webcam.js'

const errors = new Set(['unavailable','ambiguous','permission','format','audio','disconnected','protocol'])
const maxLine = 2097152, maxPcm = 192000
function failure(reason='protocol') {
  const code = 'WEBCAM_' + (errors.has(reason) ? reason : 'protocol').toUpperCase()
  return Object.assign(new Error(code),{code})
}
function exact(row, keys) {
  return Object.keys(row).length === keys.length && keys.every(k=>Object.hasOwn(row,k))
}
function binary(text, limit) {
  if (typeof text !== 'string' || !text.length || text.length%4 || text.length > Math.ceil(limit/3)*4)
    throw failure()
  const bytes = Buffer.from(text,'base64')
  if (bytes.length > limit || bytes.toString('base64') !== text) throw failure()
  // Do not expose the rest of the buffer pool to media consumers.
  return bytes.length === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes)
}

// Preview JPEGs may be scaled down. Check SOF, dimensions and the first scan
// before letting an image reach a browser, a native decoder or an attachment.
function previewJpeg(text, info) {
  const data = binary(text,1048576)
  if (data[0] !== 255 || data[1] !== 216 || data.at(-2) !== 255 || data.at(-1) !== 217) throw failure()
  let components = 0
  for (let off=2,n=0; off < data.length-4 && n < 256; n++) {
    if (data[off++] !== 255) throw failure()
    while (data[off] === 255) off++
    const marker = data[off++]
    if (off+2 > data.length-2) throw failure()
    const length = (data[off]<<8) | data[off+1]
    if (length < 2 || off+length > data.length-2) throw failure()
    if (marker === 218) {
      const count = data[off+2]
      if (!count || count > components || length !== 6+2*count || off+length >= data.length-2) throw failure()
      return data
    }
    if (marker >= 192 && marker <= 194) {
      if (components || length < 8 || data[off+2] !== 8) throw failure()
      const h = (data[off+3]<<8) | data[off+4], w = (data[off+5]<<8) | data[off+6]
      components = data[off+7]
      if (![1,3].includes(components) || length !== 8+3*components ||
          w < 16 || h < 16 || w > info.width || h > info.height ||
          Math.abs(w*info.height-h*info.width) > 2*Math.max(info.width,info.height)) throw failure()
    } else if (marker !== 196 && marker !== 219 && marker !== 221 &&
               !(marker >= 224 && marker <= 239) && marker !== 254) throw failure()
    off += length
  }
  throw failure()
}

export async function openWebcam(helper, profile, signal, spawnImpl=spawn) {
  signal.throwIfAborted()
  const options = {...profile}
  if (!validWebcamProfile(options)) throw failure('format')
  const {resolution, fps, audio} = options
  if (typeof helper !== 'string' || (process.platform === 'win32' ? !isWindowsExePath(helper) :
      !helper.startsWith('/') || helper.startsWith('//') || /[\x00-\x1f\x7f]/.test(helper))) throw failure('unavailable')
  let child
  try {
    // Older v1 readers require exactly seven ready fields. Opt into the
    // extension for this child only, keeping the argv accepted by old helpers.
    child = spawnImpl(helper,['--pocket-use-webcam-v1',resolution,String(fps),audio?'audio':'silent'],
      {stdio:['pipe','pipe','ignore'],shell:false,windowsHide:true,
        env:{...process.env,POCKET_USE_WEBCAM_READBACK:'1'}})
  } catch { throw failure('unavailable') }
  // A spawn failure can leave either pipe undefined before the asynchronous
  // error event. No capture state is usable without both private pipes.
  if (!child.stdin || !child.stdout) {
    child.on('error',()=>{})
    child.stdin?.destroy()
    child.stdout?.destroy()
    try { child.kill('SIGKILL') } catch { /* No process was created. */ }
    throw failure('unavailable')
  }

  const ready = Promise.withResolvers(), stopped = Promise.withResolvers()
  const frames = new Set(), chunks = new Set(), listeners = new Set(), pending = new Map()
  let info, closed=false, stopping=false, exited=false, cause, tail=''
  let serial=0, generation=0, paused=false, transition, lastPts=-1
  let latest, scheduled, queuedBytes=0
  const pcmQueue=[]
  let audioTimer, videoTimer=setTimeout(()=>finish('unavailable'),30000)
  const live = () => !closed && !stopping && !paused && !transition
  function clearMedia() {
    clearTimeout(videoTimer)
    clearTimeout(audioTimer)
    clearImmediate(scheduled)
    scheduled = latest = undefined
    pcmQueue.length = queuedBytes = 0
  }
  function armVideo() {
    clearTimeout(videoTimer)
    videoTimer = setTimeout(()=>finish('disconnected'),6000)
  }
  function armAudio() {
    clearTimeout(audioTimer)
    if (audio) audioTimer = setTimeout(()=>finish('audio'),6000)
  }
  function flush() {
    scheduled = undefined
    const frame = latest
    latest = undefined
    try {
      if (frame) for (const fn of frames) {
        if (!live()) return
        fn(frame)
      }
      while (live() && pcmQueue.length) {
        const chunk = pcmQueue.shift()
        queuedBytes -= chunk.pcm.length
        for (const fn of chunks) {
          if (!live()) return
          fn(chunk)
        }
      }
    } catch { finish('protocol') }
  }
  function subscribe(set,fn) {
    if (!closed && !stopping) set.add(fn)
    return ()=>set.delete(fn)
  }
  const abort = () => finish('disconnected')
  function finish(reason) {
    if (closed) return
    closed = true
    tail = ''
    clearMedia()
    signal.removeEventListener('abort',abort)
    if (!stopping) cause = failure(reason)
    if (!info) ready.reject(cause)
    for (const rpc of pending.values()) {
      rpc.detach()
      rpc.reject(cause ?? failure('disconnected'))
    }
    pending.clear()
    child.stdin.destroy()
    child.stdout.destroy()
    if (!exited) {
      try { child.kill('SIGKILL') } catch { /* May already have exited. */ }
    }
    stopped.resolve()
    if (cause) for (const fn of listeners) {
      try { fn(cause) } catch { /* Other owners still need the notification. */ }
    }
    frames.clear(); chunks.clear(); listeners.clear()
  }
  function command(op,args={},caller) {
    if (pending.size >= 8 || serial >= 2147483646 || child.stdin.writableLength > 4096) {
      finish('protocol')
      return Promise.reject(cause)
    }
    const id = ++serial, task = Promise.withResolvers()
    // The caller may reuse the capture lifetime signal for a control. Detach
    // only the command's listener after its receipt.
    const cancel = () => abort()
    const timeout = setTimeout(abort,op === 'resume' ? 8000 : 2000)
    const detach = () => {
      clearTimeout(timeout)
      caller?.removeEventListener('abort',cancel)
    }
    pending.set(id,{...task,op,detach})
    if (op === 'pause' || op === 'resume') transition = task.promise
    caller?.addEventListener('abort',cancel,{once:true})
    try {
      child.stdin.write(JSON.stringify({id,op,...args})+'\n',error=>{ if (error) abort() })
    } catch { abort() }
    return task.promise
  }
  function reply(msg) {
    const rpc = pending.get(msg.id)
    const toggle = rpc?.op==='pause' || rpc?.op==='resume'
    if (!rpc || msg.id !== pending.keys().next().value ||
        typeof msg.ok !== 'boolean' || msg.generation !== generation + Number(msg.ok && toggle))
      throw failure()
    let value
    if (msg.ok && rpc.op==='read') {
      const {id,ok,generation:stamp,...reading}=msg
      if (!validWebcamReading(reading,info)) throw failure()
      value=Object.freeze(reading)
    } else if (!exact(msg,['id','generation','ok']) || (!msg.ok && toggle)) throw failure()
    pending.delete(msg.id)
    rpc.detach()
    generation = msg.generation
    if (transition === rpc.promise) {
      transition = undefined
      if (live()) { armVideo(); armAudio() }
    }
    if (msg.ok) rpc.resolve(value)
    else rpc.reject(failure('unavailable'))
  }
  function packet(line) {
    const msg = JSON.parse(line)
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw failure()
    // Every supported packet is flat and has no colons in its string values.
    // JSON.parse alone would silently accept duplicate fields.
    const fields = Object.keys(msg).length
    if (fields > 8 || line.split(':',fields+2).length !== fields+1) throw failure()
    if (msg.event === 'error' && exact(msg,['event','code'])) return finish(msg.code)
    if (exited) return finish('unavailable')
    if (!info) {
      const {event,protocol,...description} = msg
      if (event !== 'ready' || protocol !== 1 || !validWebcamInfo(description)) throw failure()
      if (description.audio !== audio) return finish('audio')
      const expectedShortEdge = resolution === '4k' ? 2160 : parseInt(resolution, 10)
      if (description.fps !== fps || Math.min(description.width,description.height) !== expectedShortEdge)
        return finish('format')
      Object.freeze(description.controls)
      info = Object.freeze(description)
      armVideo(); armAudio()
      ready.resolve()
      return
    }
    if (Object.hasOwn(msg,'id')) return reply(msg)
    if (msg.generation !== generation || !['frame','camera'].includes(msg.event)) throw failure()
    // A privacy request takes effect synchronously, before its acknowledgement.
    // Neither queued nor in-flight samples may cross a privacy transition.
    if (!live()) return
    if (msg.event === 'frame') {
      if (!exact(msg,['event','generation','ptsMs','jpeg','lumaGrid']) || !Number.isFinite(msg.ptsMs) ||
          msg.ptsMs < 0 || msg.ptsMs <= lastPts || msg.ptsMs > Number.MAX_SAFE_INTEGER) throw failure()
      const lumaGrid = binary(msg.lumaGrid,144)
      if (lumaGrid.length !== 144) throw failure()
      latest = {jpeg:previewJpeg(msg.jpeg,info),ptsMs:msg.ptsMs,lumaGrid}
      lastPts = msg.ptsMs
      armVideo()
    } else {
      if (!audio || !exact(msg,['event','generation','sampleRateHz','channels','pcm']) ||
          msg.sampleRateHz !== 48000 || ![1,2].includes(msg.channels)) throw failure()
      const pcm = binary(msg.pcm,maxPcm)
      if (pcm.length % (2*msg.channels)) throw failure()
      while (pcmQueue.length >= 32 || queuedBytes+pcm.length > maxPcm) queuedBytes -= pcmQueue.shift().pcm.length
      pcmQueue.push({pcm,sampleRateHz:48000,channels:msg.channels})
      queuedBytes += pcm.length
      armAudio()
    }
    scheduled ??= setImmediate(flush)
  }
  // Only ASCII JSON fields and base64 are valid on this wire. Counting bytes
  // across reads bounds unterminated lines without rescanning a partial frame.
  child.stdout.on('data',data=>{
    if (closed || stopping) return
    try {
      const text = data.toString('latin1')
      let offset=0, end
      while ((end=text.indexOf('\n',offset)) >= 0) {
        if (tail.length+end-offset > maxLine) throw failure()
        packet(tail+text.slice(offset,end))
        if (closed || stopping) return
        tail=''
        offset=end+1
      }
      if (tail.length+text.length-offset > maxLine) throw failure()
      tail+=text.slice(offset)
    } catch { finish('protocol') }
  })
  const failed = () => finish(info ? 'disconnected' : 'unavailable')
  child.stdin.on('error',failed)
  child.stdout.on('error',failed)
  child.stdout.once('close',()=>{ if (!stopping) failed() })
  child.stdout.once('end',()=>{ if (!stopping) failed() })
  child.on('error',failed)
  child.once('exit',()=>{
    exited = true
    if (info || closed) return failed()
    // Node may emit exit before it drains the startup error on stdout. Give
    // the last line a bounded chance to report a specific failure.
    clearTimeout(videoTimer)
    videoTimer = setTimeout(failed,250)
  })
  child.once('close',()=>{ exited = true; failed() })
  signal.addEventListener('abort',abort,{once:true})
  if (signal.aborted) abort()
  await ready.promise
  if (closed) throw cause
  return Object.freeze({
    info,
    onFrame:fn=>subscribe(frames,fn),
    onCameraPcm:fn=>subscribe(chunks,fn),
    onClose(fn) {
      if (cause) fn(cause)
      return subscribe(listeners,fn)
    },
    async setPrivacyPaused(value) {
      if (closed || stopping || typeof value !== 'boolean') throw failure()
      if (value === paused) return transition
      paused = value
      clearMedia()
      return command(value?'pause':'resume')
    },
    async readControl(caller) {
      caller.throwIfAborted()
      if (!live() || pending.size || !info.readback) throw failure('unavailable')
      return command('read',{},caller)
    },
    async setControl(commandValue,caller) {
      const args = {...commandValue}
      caller.throwIfAborted()
      if (!live() || pending.size || !validWebcamControl(args) || !info.controls.includes(args.axis))
        throw failure('unavailable')
      return command('set',args,caller)
    },
    stop() {
      if (closed || stopping) return stopped.promise
      stopping = true
      clearMedia()
      // Never flush uncertain control writes on a cancelled session.
      if (pending.size) finish('disconnected')
      else {
        videoTimer = setTimeout(abort,1500)
        try { child.stdin.end(JSON.stringify({id:++serial,op:'stop'})+'\n') } catch { abort() }
      }
      return stopped.promise
    },
  })
}
