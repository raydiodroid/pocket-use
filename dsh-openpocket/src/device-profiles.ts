import type {StreamResolution} from './stream-config.js'

export type DeviceModel = 'pocket3' | 'pocket4' | 'pocket4pro' | 'unknown'
export type DeviceProfile = Readonly<{
  id: DeviceModel
  displayName: string
  verified: boolean
  bleNameTokens: readonly string[]
  videoCodecs: readonly ('h264' | 'hevc')[]
  resolutions: readonly StreamResolution[]
  capabilities: Readonly<{sta: boolean; cameraAp: boolean; gimbal: boolean; activeTrack: boolean}>
}>

// These describe client paths to try. A name is never authority to connect,
// extend a mechanical limit, or bypass service and datalink identity checks.
const resolutions = Object.freeze(['480p','720p','1080p'] as const)
const experimental = Object.freeze(['h264','hevc'] as const)
const controls = Object.freeze({sta:true, cameraAp:true, gimbal:true, activeTrack:true})
function profile(id: DeviceModel, displayName: string, tokens: string[], codecs: DeviceProfile['videoCodecs']): DeviceProfile {
  return Object.freeze({
    id, displayName, verified:id === 'pocket3', bleNameTokens:Object.freeze(tokens),
    videoCodecs:Object.freeze(codecs), resolutions:id === 'unknown' ? Object.freeze([]) : resolutions,
    capabilities:id === 'unknown'
      ? Object.freeze({sta:false, cameraAp:false, gimbal:false, activeTrack:false}) : controls,
  })
}

export const deviceProfiles = Object.freeze({
  pocket3: profile('pocket3','DJI Osmo Pocket 3',['pocket3'],['h264']),
  pocket4: profile('pocket4','DJI Osmo Pocket 4',['pocket4'],experimental),
  pocket4pro: profile('pocket4pro','DJI Osmo Pocket 4 Pro',['pocket4pro'],experimental),
  unknown: profile('unknown','未识别机型',['osmopocket'],[]),
})

export function detectDeviceProfile(name: unknown): DeviceProfile {
  if (typeof name !== 'string' || name.length > 128) return deviceProfiles.unknown
  const compact = name.normalize('NFKC').toLowerCase()
    .replace(/(\d)[^a-z0-9]+(?=\d)/g,'$1#').replace(/[^a-z0-9#]/g,'')
  const matches = (model: DeviceProfile) => model.bleNameTokens.some(token => {
    const index = compact.indexOf(token)
    return index !== -1 && (!/\d$/.test(token) || !/\d/.test(compact[index + token.length] ?? ''))
  })
  if (matches(deviceProfiles.pocket3) && matches(deviceProfiles.pocket4)) return deviceProfiles.unknown
  for (const model of [deviceProfiles.pocket4pro,deviceProfiles.pocket4,deviceProfiles.pocket3]) {
    if (matches(model)) return model
  }
  return deviceProfiles.unknown
}

export function deviceSummary(name: unknown) {
  const {id, displayName, verified} = detectDeviceProfile(name)
  return {id, displayName, verified}
}
