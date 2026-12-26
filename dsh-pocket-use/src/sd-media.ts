import {untilAbort} from './transaction.js'
import type {CropRegion} from './bridge.js'
import type {Observation} from './types.js'

export type MediaInput =
  | {action:'list'; limit?:number}
  | {action:'fetch_latest_photo'}
  | {action:'fetch_file'; file_id:string; path?:never}
  | {action:'fetch_file'; path:string; file_id?:never}

type Format = 'jpg' | 'jpeg' | 'dng' | 'mp4'
type MediaRow = {path:string; extension:Format; bytes?:number; modifiedAt?:string}
type Listed = Omit<MediaRow,'path'> & {file_id:string}
export type MediaResult =
  | {action:'list'; files:Listed[]}
  | {action:'fetch_file'|'fetch_latest_photo'; source:'microSD'; attachment:Observation['attachment']; originalBytes:number}

export interface SdMediaReader {
  list(signal:AbortSignal, photosOnly?:boolean): Promise<readonly MediaRow[]>
  fetch(path:string, signal:AbortSignal): Promise<Uint8Array>
}

type ImageOperation = {
  signal:AbortSignal
  check():void
  attach(jpeg:Uint8Array):Promise<Observation['attachment']>
}

class MediaRequestError extends Error {}
const maxBytes = 25 * 1024 * 1024
const jpegBudget = 1024 * 1024
const pathPattern = /^\/DCIM\/(?:[a-z0-9][a-z0-9_-]{0,63}\/){0,2}[a-z0-9][a-z0-9_-]{0,95}\.(jpe?g|dng|mp4)$/i
function extension(path: unknown): Format | undefined {
  if (typeof path !== 'string' || path.length > 256 || /[^\x21-\x7e]/.test(path)) return
  return pathPattern.exec(path)?.[1].toLowerCase() as Format | undefined
}
export function mediaInput(args: Record<string,unknown>): MediaInput {
  const {action, file_id, path, limit} = args
  const keys = Object.keys(args)
  if (action === 'list' && keys.every(k=>k === 'action' || k === 'limit')) {
    if (limit === undefined) return {action}
    if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 30) return {action,limit}
  }
  if (action === 'fetch_latest_photo' && keys.length === 1) return {action}
  if (action === 'fetch_file' && keys.length === 2) {
    if (typeof file_id === 'string' && /^[a-f0-9-]{36}$/.test(file_id)) return {action,file_id}
    if (typeof path === 'string' && extension(path) && extension(path) !== 'mp4') return {action,path}
  }
  throw Error('请选择 list（1–30 条）、fetch_latest_photo，或使用清单中的 file_id / DCIM 原图路径调用 fetch_file。')
}

function jpegFits(bytes:Uint8Array) {
  if (bytes.length > jpegBudget || bytes[0] !== 255 || bytes[1] !== 216 ||
      bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return false
  let dimensions = false
  for (let i = 2; i < bytes.length - 3;) {
    if (bytes[i++] !== 255) return false
    while (bytes[i] === 255) i++
    const marker = bytes[i++]
    if (i + 2 > bytes.length) return false
    const size = (bytes[i] << 8) | bytes[i+1]
    if (size < 2 || i + size > bytes.length) return false
    if (marker === 0xda) return dimensions && i + size < bytes.length - 2
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (size < 8 || dimensions) return false
      const h = bytes[i+3] * 256 + bytes[i+4], w = bytes[i+5] * 256 + bytes[i+6]
      if (!h || !w || Math.max(w,h) > 2048) return false
      dimensions = true
    }
    i += size
  }
  return false
}

/** Scoped to one verified live generation. Never put server paths or raw replies in tool results. */
export function mediaAccess(options: {
  reader():SdMediaReader | undefined
  begin(signal:AbortSignal):ImageOperation
  normalize?(bytes:Uint8Array,signal:AbortSignal):Promise<Uint8Array>
  crop?(bytes:Uint8Array,region:CropRegion,signal:AbortSignal):Promise<Uint8Array>
}) {
  const selected = new Map<string,string>()
  let active: AbortController | undefined
  async function fetchMedia(input:MediaInput, caller:AbortSignal):Promise<MediaResult> {
    const request = mediaInput(input)
    const operation = new AbortController()
    const {signal, check, attach} = options.begin(AbortSignal.any([caller,operation.signal,AbortSignal.timeout(45000)]))
    check()
    if (active) throw Error('正在读取相机媒体，请稍候。')
    active = operation
    try {
      const reader = options.reader()
      if (!reader) throw new MediaRequestError('当前会话没有已验证的相机媒体连接。')
      check()
      let path: string | undefined
      if (request.action === 'fetch_file') {
        path = request.path ?? selected.get(request.file_id)
        if (!path || !extension(path) || extension(path) === 'mp4') throw new MediaRequestError('请从本次会话的最新清单选择一张照片。')
      } else {
        const rows = await untilAbort(reader.list(signal,request.action === 'fetch_latest_photo'),signal)
        check()
        const safe = rows.filter(row=>extension(row.path) && extension(row.path) === row.extension)
        if (request.action === 'list') {
          selected.clear()
          const files = safe.slice(0,request.limit ?? 30).map(row=>{
            const file_id = crypto.randomUUID()
            selected.set(file_id,row.path)
            return {file_id,extension:row.extension,
              ...(Number.isSafeInteger(row.bytes) && row.bytes! >= 0 ? {bytes:row.bytes} : {}),
              ...(typeof row.modifiedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(row.modifiedAt)
                ? {modifiedAt:row.modifiedAt} : {})}
          })
          return {action:'list',files}
        }
        path = safe.find(row=>row.extension !== 'mp4')?.path
        if (!path) throw new MediaRequestError('相机目录中没有可读取的照片。')
      }
      const data = await untilAbort(reader.fetch(path,signal),signal)
      check()
      if (!(data instanceof Uint8Array) || data.length < 4 || data.length > maxBytes) throw new MediaRequestError('原图大小超出限制。')
      const raw = extension(path) === 'dng'
      const tiff = data[0] === 73 && data[1] === 73 && data[2] === 42 && data[3] === 0 ||
        data[0] === 77 && data[1] === 77 && data[2] === 0 && data[3] === 42
      if (raw ? !tiff : data[0] !== 255 || data[1] !== 216) throw new MediaRequestError('原图格式不匹配。')
      // The native photo path strips source metadata and keeps large pictures off the live IPC channel.
      let jpeg = data
      if (options.normalize) jpeg = await untilAbort(options.normalize(data,signal),signal)
      else if (!jpegFits(data) && options.crop && !raw)
        jpeg = await untilAbort(options.crop(data,{x:0,y:0,width:1,height:1},signal),signal)
      check()
      if (!jpegFits(jpeg)) throw new MediaRequestError('无法在图片附件预算内解码照片，请选用 JPEG 原图。')
      const attachment = await attach(jpeg)
      check()
      return {action:request.action,source:'microSD',originalBytes:data.byteLength,attachment}
    } catch (error) {
      check()
      if (error instanceof MediaRequestError) throw error
      throw Error('相机只读媒体访问失败，请检查相机文件服务、原图格式及 25 MiB 上限。')
    } finally { active = undefined }
  }
  // Neither a file identifier nor an in-flight transfer survives loss of the verified peer.
  return {fetchMedia,clear(){selected.clear(); active?.abort()}}
}
