/** Keep the installed plugin configuration stable; only adapters interpret these settings. */
export interface PlatformConfig {
  helperPath?: string
  windowsPaths?: WindowsPaths
}
export const platformFields = ['helperPath','windowsPaths'] as const

export interface WindowsPaths {
  python: string
  worker: string
  ble: string
  ffmpeg: string
}

/** Explicit local Windows executable path (drive letter only; no UNC, device paths, ADS or PATH lookup). */
export function isWindowsExePath(path: unknown): path is string {
  return typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) &&
    !path.slice(3).split(/[\\/]/).some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part)) &&
    /\.exe$/i.test(path)
}

export function validateWindowsPaths(raw: unknown): asserts raw is WindowsPaths {
  const keys = ['python','worker','ble','ffmpeg'] as const
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
    Object.keys(raw).some(k => !(keys as readonly string[]).includes(k))) throw Error('Invalid local bridge settings.')
  for (const key of keys) {
    const path = (raw as Record<string,unknown>)[key]
    // Only explicit local drive paths. No UNC shares, device paths, streams or PATH lookups.
    if (!Object.hasOwn(raw as object,key) || typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path) ||
        path.slice(3).split(/[\\/]/).some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part)) ||
        !(key === 'worker' ? /[\\/]worker\.py$/i : /\.exe$/i).test(path)) {
      throw Error('Expected absolute local Windows executable paths and a worker.py path.')
    }
  }
}
export function validatePlatformConfig(config:PlatformConfig) {
  if (config.windowsPaths !== undefined) validateWindowsPaths(config.windowsPaths)
  if (config.helperPath !== undefined && (typeof config.helperPath !== 'string' || config.helperPath.includes('\0') ||
      (!config.helperPath.startsWith('/') && !isWindowsExePath(config.helperPath)))) {
    throw Error('Expected an absolute Mac helper path or local Windows .exe helper path.')
  }
}

export function platformConfig(config:PlatformConfig):PlatformConfig {
  return {helperPath:config.helperPath, windowsPaths:config.windowsPaths && {...config.windowsPaths}}
}
