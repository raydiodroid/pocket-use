// Centralized native bridge binary discovery for both npm optionalDependencies and local installs.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Single source of truth for prebuilt platform binary package names.
export const BINARY_PACKAGE_SCOPE = '@raydiodroid'
export const BINARY_PACKAGE_PREFIX = 'openpocket'

export const PLATFORM_BINARY_TARGETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    packageName: `${BINARY_PACKAGE_SCOPE}/${BINARY_PACKAGE_PREFIX}-darwin-arm64`,
    os: 'darwin',
    cpu: 'arm64',
    binaryName: 'openpocket-mac',
    relativePath: join('bin', 'openpocket-mac'),
  }),
  'darwin-x64': Object.freeze({
    packageName: `${BINARY_PACKAGE_SCOPE}/${BINARY_PACKAGE_PREFIX}-darwin-x64`,
    os: 'darwin',
    cpu: 'x64',
    binaryName: 'openpocket-mac',
    relativePath: join('bin', 'openpocket-mac'),
  }),
  'win32-x64': Object.freeze({
    packageName: `${BINARY_PACKAGE_SCOPE}/${BINARY_PACKAGE_PREFIX}-win32-x64`,
    os: 'win32',
    cpu: 'x64',
    binaryName: 'openpocket-win.exe',
    relativePath: join('bin', 'openpocket-win.exe'),
  }),
})

function defaultIsFile(candidate) {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

export function platformTarget(platform = process.platform, arch = process.arch) {
  return PLATFORM_BINARY_TARGETS[`${platform}-${arch}`] ?? null
}

/**
 * Look up a prebuilt native helper installed via npm optionalDependencies
 * (supports hoisted, nested, and pnpm node_modules layouts without static external imports).
 */
export function resolveBundledBinary({
  platform = process.platform,
  arch = process.arch,
  startDir = dirname(fileURLToPath(import.meta.url)),
  isFile = defaultIsFile,
} = {}) {
  const target = platformTarget(platform, arch)
  if (!target) return null
  const pkgParts = target.packageName.split('/')
  const seen = new Set()
  let dir = resolve(startDir)
  for (let depth = 0; depth < 12; depth++) {
    const candidates = [
      join(dir, 'node_modules', ...pkgParts, 'bin', target.binaryName),
      join(dir, ...pkgParts, 'bin', target.binaryName),
    ]
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue
      seen.add(candidate)
      if (isFile(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export function defaultUserHelperPath(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return join(localAppData, 'OpenPocket', 'bin', 'openpocket-win.exe')
  }
  return join(home, '.local', 'share', 'openpocket', 'bin', 'openpocket-mac')
}

export function resolveDefaultHelper({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  startDir,
  isFile = defaultIsFile,
} = {}) {
  const bundled = resolveBundledBinary({ platform, arch, startDir, isFile })
  if (bundled) return bundled
  return defaultUserHelperPath(platform, env, home)
}
