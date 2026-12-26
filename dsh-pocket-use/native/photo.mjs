// The dedicated pipe keeps original photographs out of the real-time JSON channel.
import {execFile} from 'node:child_process'

export function normalizePhoto(helper,bytes,signal,run=execFile) {
  return decode(helper,['--pocket-use-photo'],bytes,signal,run)
}

export function cropWebcam(helper,bytes,{x,y,width,height},signal,run=execFile) {
  if (bytes?.length>1048576 || ![x,y,width,height].every(Number.isFinite) || x<0 || y<0 ||
      width<0.05 || height<0.05 || x+width>1 || y+height>1) throw Error('Invalid webcam region')
  return decode(helper,['--crop',String(x),String(y),String(width),String(height)],bytes,signal,run)
}

function decode(helper,args,bytes,signal,run) {
  signal.throwIfAborted()
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > 25*1024*1024)
    throw Error('Invalid camera photo size')
  return new Promise((resolve,reject)=>{
    const fail = () => reject(Error('Camera image decoder unavailable'))
    const child = run(helper,args,{
      signal,shell:false,windowsHide:true,encoding:'buffer',timeout:12000,maxBuffer:1048576,
    },(error,data)=>{
      if (error || signal.aborted || !data || data.length > 1048576 || data[0] !== 255 || data[1] !== 216 ||
          data.at(-2) !== 255 || data.at(-1) !== 217) return fail()
      resolve(new Uint8Array(data))
    })
    child.stdin.on('error',fail)
    child.stdin.end(bytes)
  })
}
