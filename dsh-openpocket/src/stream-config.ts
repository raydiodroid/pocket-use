// Livestream configuration contract and validation. Pure: no device I/O, no state machine.
// Shared by the host, console, workbench and native bridge selection checks.
export type NetworkMode = 'sta' | 'ap'
export type StreamResolution = '480p' | '720p' | '1080p'
export type StreamFps = 25 | 30
export interface StreamConfig {
  receiver: string
  ssid: string
  password: string
  networkMode?: NetworkMode
  resolution: StreamResolution
  bitrateKbps?: number
  fps?: StreamFps
  bitrateAdaptive?: boolean
  copy2Sd?: boolean
  requireNewPair?: boolean
}

const text = new TextEncoder()
// Preserve the original API defaults when a caller omits the target. The
// workbench sends an explicit rate and can recommend a different preset.
const defaultBitrateKbps: Record<StreamResolution, number> = { '480p': 1500, '720p': 2000, '1080p': 4000 }
export function targetBitrateKbps(c: StreamConfig): number {
  return c.bitrateKbps === undefined ? defaultBitrateKbps[c.resolution] : c.bitrateKbps
}

export function validBitrateKbps(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 20000
}

export function validateStreamConfig(c: StreamConfig): void {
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
  if (mode !== 'sta' && mode !== 'ap') throw new Error('Invalid network mode')
  if (mode === 'ap') {
    if (typeof c.ssid !== 'string' || typeof c.password !== 'string' || c.ssid.length > 0 || c.password.length > 0)
      throw new Error('AP mode does not accept Wi-Fi credentials')
    return
  }
  if (typeof c.ssid !== 'string' || !c.ssid.length || text.encode(c.ssid).length > 32 ||
      typeof c.password !== 'string' || text.encode(c.password).length > 255) throw new Error('Invalid Wi-Fi configuration')
}
