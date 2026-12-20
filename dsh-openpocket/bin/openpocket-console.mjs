#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPocketHost } from '../lib/host.js'
import { createPocketConsole } from '../lib/console.js'
import { isWindowsExePath, validateWindowsPaths } from '../lib/platform-config.js'
import { extractWindowsPathsFromPatchYml } from '../lib/mcp.js'
import { defaultWindowsHelper } from '../native/windows.mjs'

const USAGE = [
  'Usage: node openpocket-console.mjs [options]',
  '  --helper /abs/path                Native helper path override (macOS openpocket-mac or Windows openpocket-win.exe)',
  '  --windows-paths /abs/file.json    Legacy Windows JSON with { python, worker, ble, ffmpeg }',
  '  --python/--worker/--ble/--ffmpeg  Explicit legacy Windows executable/script paths',
  '  -h, --help                        Show usage',
].join('\n')

function isAbsoluteCliPath(value) {
  return Boolean(value) && (isAbsolute(value) || /^[a-z]:[\\/]/i.test(value))
}

export function parseConsoleCliArgs(argv) {
  const opts = {
    helperPath: undefined,
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    help: false,
  }
  const winPartial = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { opts.help = true; continue }
    if (arg === '--helper') {
      const next = argv[++i]
      if (!next || (!next.startsWith('/') && !isWindowsExePath(next))) {
        throw new Error('Expected absolute POSIX path or local Windows .exe path after --helper')
      }
      opts.helperPath = next
      continue
    }
    if (arg === '--windows-paths') {
      const next = argv[++i]
      if (!isAbsoluteCliPath(next)) throw new Error('Expected absolute JSON file path after --windows-paths')
      opts.windowsPathsFile = next
      continue
    }
    if (arg === '--python' || arg === '--worker' || arg === '--ble' || arg === '--ffmpeg') {
      const next = argv[++i]
      if (!next) throw new Error(`Expected path after ${arg}`)
      winPartial[arg.slice(2)] = next
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  if (Object.keys(winPartial).length > 0) {
    if (opts.windowsPathsFile) {
      throw new Error('Specify either --windows-paths or individual --python/--worker/--ble/--ffmpeg flags, not both.')
    }
    validateWindowsPaths(winPartial)
    opts.windowsPaths = winPartial
  }
  return opts
}

export function resolveWindowsPathsConfig(parsed, env = process.env, home = homedir(), platform = process.platform) {
  if (parsed.windowsPaths) return parsed.windowsPaths
  if (parsed.windowsPathsFile) {
    const raw = JSON.parse(readFileSync(parsed.windowsPathsFile, 'utf8'))
    validateWindowsPaths(raw)
    return raw
  }
  if (platform !== 'win32') return undefined
  if (env.OPENPOCKET_WINDOWS_PATHS_JSON) {
    const raw = JSON.parse(env.OPENPOCKET_WINDOWS_PATHS_JSON)
    validateWindowsPaths(raw)
    return raw
  }
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const installerJson = join(localAppData, 'OpenPocket', 'windows-paths.json')
  try {
    const raw = JSON.parse(readFileSync(installerJson, 'utf8'))
    validateWindowsPaths(raw)
    return raw
  } catch {
    // Fall through to DSH profile patch if installer config is absent or invalid.
  }
  const defaultPatch = join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
  try {
    return extractWindowsPathsFromPatchYml(readFileSync(defaultPatch, 'utf8')) ?? undefined
  } catch {
    return undefined
  }
}

export async function runConsole(options = {}, create = createPocketConsole, writeDiagnostic) {
  const platformCfg = {
    ...(options.helperPath ? { helperPath: options.helperPath } : {}),
    ...(options.windowsPaths ? { windowsPaths: options.windowsPaths } : {}),
  }
  const host = createPocketHost({
    emit(type, event) {
      if (type === 'openpocket/gimbal') writeDiagnostic?.('[OpenPocket] gimbal ' + event.message)
    },
  }, platformCfg)
  const off = writeDiagnostic && host.panel.onConnectionEvent((stage, error) => {
    const line = error ? '[OpenPocket] ' + error.stage + ' ' + error.code + ' ' + error.message : '[OpenPocket] ' + stage
    writeDiagnostic(line)
  })
  try {
    const consolePanel = await create(host, { sessionId: 'local-console', localConsole: true, ...options })
    return {
      url: consolePanel.url,
      async close() {
        try { await consolePanel.close() }
        finally { off?.(); await host.dispose() }
      },
    }
  } catch (error) {
    off?.()
    await host.dispose()
    throw error
  }
}

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url }
  catch { return false }
}

if (isEntryPoint()) {
  let parsed
  try {
    parsed = parseConsoleCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[openpocket-console] ${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    process.exitCode = 2
  }
  if (parsed?.help) {
    console.error(USAGE)
  } else if (parsed) {
    try {
      const windowsPaths = resolveWindowsPathsConfig(parsed)
      const hasNativeWinHelper = process.platform === 'win32' && (
        (isWindowsExePath(parsed.helperPath) && existsSync(parsed.helperPath)) ||
        existsSync(defaultWindowsHelper())
      )
      if (process.platform === 'win32' && !windowsPaths && !hasNativeWinHelper) {
        console.error('[openpocket-console] No Windows bridge found. Run `node scripts/install.mjs` or pass --helper / --windows-paths.')
      }
      const panel = await runConsole(
        { helperPath: parsed.helperPath, windowsPaths },
        createPocketConsole,
        line => console.error(line),
      )
      console.log('OpenPocket 本机控制台 ' + panel.url)
      const close = () => { void panel.close().catch(() => { process.exitCode = 1 }) }
      process.once('SIGINT', close)
      process.once('SIGTERM', close)
    } catch (error) {
      console.error('本机控制台启动失败，请检查配置或本地回环监听权限。' + (error instanceof Error && error.message ? ' (' + error.message + ')' : ''))
      process.exitCode = 1
    }
  }
}
