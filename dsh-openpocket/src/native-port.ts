// Native bridge port contract: the method/event vocabulary shared by the TypeScript core,
// the Swift and C++ bridges, plus its binary field codec.
// Method names here are wire protocol; never rename them.
import {directInterface, USB_PEER, validateStreamConfig} from './stream-config.js'

export const nativeMethods = [
  'ble.scan','ble.connect','ble.arm','ble.write','ble.disconnect',
  'rtmp.listen','rtmp.stop','sta.open','sta.send','sta.close','ap.open','ap.close',
  'audio.begin','audio.chunk','audio.end','audio.stop','mic.open','mic.close','display.update','display.montage','display.crop','stop',
] as const
export type NativeMethod = typeof nativeMethods[number]
export type Fields = Record<string, unknown>
export interface NativeEvent { name: string; data: Fields; epoch: string; atMs: number }
export interface NativePort {
  readonly epoch: string
  readonly supportsCrop?: boolean
  /** Local receiver check only. Never forwarded as a wire method. */
  verifyPublisher?(signal: AbortSignal): Promise<void>
  /** Conservative upper bound in the native monotonic domain. */
  now(): number
  /** Lower clock bound for correlated BLE replies during startup. Motion always uses now(). */
  controlNow?(): number
  request(method: NativeMethod, args: Fields, signal: AbortSignal): Promise<unknown>
  onEvent(callback: (event: NativeEvent) => void): () => void
  onClose(callback: () => void): () => void
  close(): void
}
export interface BridgeSelection {enable: true; deviceId: string; localAddress: string}
export function checkSelection(s: BridgeSelection) {
  if (s?.enable !== true || typeof s.deviceId !== 'string' || !s.deviceId.trim() || s.deviceId.length > 160)
    throw new Error('Select a device and explicitly enable this bridge.')
  if (s.deviceId === 'usb_rndis' && !directInterface(s.localAddress, USB_PEER))
    throw new Error('Select a wired camera interface.')
  validateStreamConfig({receiver:s.localAddress, resolution:'480p', ssid:'validation',password:''})
}
export function packBytes(bytes: Uint8Array) {
  let out = ''
  for (let i=0;i<bytes.length;i+=8192) out += String.fromCharCode(...bytes.subarray(i,i+8192))
  return btoa(out)
}
export function unpackBytes(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit/3)*4 || !value.length) throw Error('Invalid binary field')
  const decoded = atob(value)
  if (decoded.length > limit) throw Error('Oversize binary field')
  // A per-byte mapping callback is expensive for every full-resolution JPEG.
  const result = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) result[i] = decoded.charCodeAt(i)
  return result
}
