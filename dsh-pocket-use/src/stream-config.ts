// Livestream configuration contract and validation. Pure: no device I/O, no state machine.
// Shared by the host, console, workbench and native bridge selection checks.
export type NetworkMode = 'sta' | 'ap' | 'usb_rndis' | 'usb_webcam'
export const AP_PEER = '192.168.2.1'
export const USB_PEER = '192.168.42.2'
export type DirectPeer = typeof AP_PEER | typeof USB_PEER

/** A direct socket must use a host address in the peer's own subnet. */
export function directInterface(address:unknown, peer:unknown):boolean {
  if (typeof address !== 'string' || (peer !== AP_PEER && peer !== USB_PEER) || address === peer) return false
  const prefix = peer.slice(0, peer.lastIndexOf('.') + 1)
  const octet = address.slice(prefix.length)
  return address.startsWith(prefix) && /^[1-9]\d{0,2}$/.test(octet) && Number(octet) <= 254
}
export type StreamResolution = '480p' | '720p' | '1080p'
export type ConnectResolution = StreamResolution | '4k'
export type StreamFps = 25 | 30
export type ConnectFps = 24 | 25 | 30
export interface StreamConfig {
  receiver: string
  ssid: string
  password: string
  networkMode?: NetworkMode
  resolution: ConnectResolution
  bitrateKbps?: number
  fps?: ConnectFps
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  requireNewPair?: boolean
}

const text = new TextEncoder()
// Preserve the original API defaults when a caller omits the target. The
// workbench sends an explicit rate and can recommend a different preset.
const defaultBitrateKbps: Record<StreamResolution, number> = { '480p': 1500, '720p': 2000, '1080p': 4000 }
export function targetBitrateKbps(c: StreamConfig): number {
  if (c.bitrateKbps !== undefined) return c.bitrateKbps
  return c.resolution === '4k' ? defaultBitrateKbps['1080p'] : defaultBitrateKbps[c.resolution]
}

export function validBitrateKbps(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 20000
}

export function validateStreamConfig(c: StreamConfig): void {
  if (c.networkMode === 'usb_webcam') {
    if (c.receiver !== '' || c.ssid !== '' || c.password !== '' || c.requireNewPair ||
        c.bitrateKbps !== undefined || c.copy2Sd || c.bitrateAdaptive ||
        (c.resolution !== '720p' && c.resolution !== '1080p' && c.resolution !== '4k') ||
        (c.fps !== undefined && c.fps !== 24 && c.fps !== 25 && c.fps !== 30) ||
        (c.resolution === '720p' && c.fps === 24)) throw Error('Invalid webcam configuration')
    return
  }
  const address = typeof c.receiver === 'string' ? c.receiver.split('.') : []
  if (address.length !== 4 || address.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255))
    throw new Error('Expected a private receiver IPv4')
  const [a, n] = address.map(Number)
  if (!(a === 10 || a === 172 && n >= 16 && n <= 31 || a === 192 && n === 168))
    throw new Error('Expected a private receiver IPv4')
  const fps = c.fps ?? 25
  if (!['480p', '720p', '1080p'].includes(c.resolution) || !validBitrateKbps(targetBitrateKbps(c)) ||
      (fps !== 25 && fps !== 30) ||
      (c.bitrateAdaptive !== undefined && typeof c.bitrateAdaptive !== 'boolean') ||
      (c.copy2Sd !== undefined && typeof c.copy2Sd !== 'boolean'))
    throw new Error('Unsupported livestream preset')
  const mode = c.networkMode ?? 'sta'
  if (mode === 'usb_rndis') {
    if (!directInterface(c.receiver, USB_PEER) || c.ssid !== '' || c.password !== '' ||
        c.requireNewPair || c.copy2Sd || c.bitrateAdaptive) throw new Error('Invalid USB direct configuration')
    return
  }
  if (mode !== 'sta' && mode !== 'ap') throw new Error('Invalid network mode')
  if (mode === 'ap') {
    if (typeof c.ssid !== 'string' || typeof c.password !== 'string' || c.ssid.length > 0 || c.password.length > 0)
      throw new Error('AP mode does not accept Wi-Fi credentials')
    return
  }
  if (typeof c.ssid !== 'string' || !c.ssid.length || text.encode(c.ssid).length > 32 ||
      typeof c.password !== 'string' || text.encode(c.password).length > 255) throw new Error('Invalid Wi-Fi configuration')
}
