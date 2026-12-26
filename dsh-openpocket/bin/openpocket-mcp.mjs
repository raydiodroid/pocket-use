#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPocketHost } from '../lib/host.js'
import { createPocketConsole } from '../lib/console.js'
import { openSystemBrowser } from '../lib/platform.js'
import { isWindowsExePath, validateWindowsPaths } from '../lib/platform-config.js'
import { publicDiagnostic, StartupError } from '../lib/startup-diagnostics.js'
import { defaultWindowsHelper } from '../native/windows.mjs'
import { createCodexSidebar } from '../native/codex-sidebar.mjs'
import {
  createMemoryAttachmentStore,
  createPocketMcpServer,
  extractWindowsPathsFromPatchYml,
  serveMcpStdio,
} from '../lib/mcp.js'

export function parseMcpCliArgs(argv) {
  const opts = {
    helperPath: undefined,
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    consoleStateFile: undefined,
    openBrowser: false,
    noConsole: false,
    codexSidebar: false,
    help: false,
  }
  const winPartial = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { opts.help = true; continue }
    if (arg === '--open') { opts.openBrowser = true; continue }
    if (arg === '--no-console') { opts.noConsole = true; continue }
    if (arg === '--codex-sidebar') { opts.codexSidebar = true; continue }
    if (arg === '--console-state-file') {
      const next = argv[++i]
      if (!next || !isAbsolute(next)) throw new Error('Expected absolute file path after --console-state-file')
      opts.consoleStateFile = next
      continue
    }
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
      if (!next || (!isAbsolute(next) && !/^[a-z]:[\\/]/i.test(next))) {
        throw new Error('Expected absolute JSON file path after --windows-paths')
      }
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
  if (opts.codexSidebar && (opts.noConsole || opts.openBrowser || opts.consoleStateFile)) {
    throw new Error('--codex-sidebar cannot be combined with --no-console, --open or --console-state-file')
  }
  const partialKeys = Object.keys(winPartial)
  if (partialKeys.length > 0) {
    if (opts.windowsPathsFile) throw new Error('Specify either --windows-paths or individual --python/--worker/--ble/--ffmpeg flags, not both.')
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

function writePrivateConsoleState(stateFile, url) {
  if (!stateFile || !url) return
  try {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 })
    const tmp = `${stateFile}.${process.pid}.tmp`
    const payload = JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString() }) + '\n'
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch {}
    renameSync(tmp, stateFile)
  } catch {
    // Non-fatal: sidecar discovery is optional and must never block MCP startup.
  }
}

function clearPrivateConsoleState(stateFile) {
  if (!stateFile) return
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (raw && raw.pid === process.pid) unlinkSync(stateFile)
  } catch {}
}

export async function startOpenPocketMcp(options = {}, deps = {}) {
  const createConsole = deps.createConsole ?? createPocketConsole
  const openBrowser = deps.openBrowser ?? openSystemBrowser
  const log = deps.log ?? (line => process.stderr.write(line + '\n'))
  const attachments = createMemoryAttachmentStore(16)
  const platformCfg = {
    ...(options.helperPath ? { helperPath: options.helperPath } : {}),
    ...(options.windowsPaths ? { windowsPaths: options.windowsPaths } : {}),
  }
  const host = createPocketHost({
    attachments,
    emit(type, event) {
      if (type === 'openpocket/gimbal' && event && typeof event.message === 'string') {
        log('[openpocket-mcp] gimbal ' + event.message)
      }
    },
  }, {
    ...platformCfg,
    sessionScope: 'shared',
  })
  let stage = 'idle'
  const offConn = host.panel.onConnectionEvent((nextStage, error) => {
    stage = nextStage
    if (nextStage === 'idle' || nextStage === 'error' || nextStage === 'stopping') {
      attachments.clear()
    }
    log(error
      ? `[openpocket-mcp] ${error.stage} ${error.code} ${error.message}`
      : `[openpocket-mcp] stage=${nextStage}`)
  })
  let consolePanel
  try {
    if (!options.noConsole) {
      consolePanel = await createConsole(host, {
        ...platformCfg,
        sessionId: 'mcp',
        localConsole: true,
        ...(options.codexSidebar ? { embedded: true } : {}),
        acceptsImages: () => true,
      })
      if (options.consoleStateFile && consolePanel.url) {
        writePrivateConsoleState(options.consoleStateFile, consolePanel.url)
      }
      if (options.openBrowser && consolePanel.url) {
        void openBrowser(consolePanel.url, AbortSignal.timeout(5000)).catch(() => {
          log('[openpocket-mcp] Browser unavailable. Use pocket_console to open the local console.')
        })
      }
    }
    const sidebar = options.codexSidebar && consolePanel ? createCodexSidebar(host.panel) : undefined
    const server = createPocketMcpServer({
      sidebar,
      session: id => host.session(id),
      attachments,
      sessionId: 'mcp',
      getConsoleInfo: () => ({
        url: consolePanel?.url ?? null,
        stage,
        sessionScope: host.getSessionScope(),
      }),
      hooks: {
        connectionStatus: () => host.panel.connectionStatus(),
        diagnostics: opts => host.readDiagnostics(opts),
        async reconnect(_agentId, signal) {
          signal.throwIfAborted()
          try {
            if (!consolePanel) throw new StartupError('RECONNECT_UNAVAILABLE')
            await host.panel.triggerReconnect('agent', signal)
            return {
              connected: Boolean(host.session('mcp')?.status().rtmp === 'streaming'),
              stage: 'connected',
              message: '已通过受控 STA 模式重连上次保存的 Pocket 3（未切换本机网络），可以开始查看画面或操控云台。',
            }
          } catch (error) {
            if (signal.aborted) throw error
            const pub = publicDiagnostic(error, 'START_FAILED')
            return {
              connected: false,
              stage: pub.stage,
              code: pub.code,
              message: pub.message + (sidebar ? ' 请打开 OpenPocket 侧栏重新配置。'
                : consolePanel?.url ? ' 如需连接新设备或切换新 Wi-Fi，请调用 pocket_console 获取控制台链接并在浏览器中重新配置。' : ''),
            }
          }
        },
      },
    })
    let closing
    function close() {
      if (closing) return closing
      closing = (async () => {
        server.cancelAll()
        attachments.clear()
        offConn?.()
        clearPrivateConsoleState(options.consoleStateFile)
        try { await consolePanel?.close() }
        finally { await host.dispose() }
      })()
      return closing
    }
    return { server, host, consoleUrl: consolePanel?.url || null, attachments, close }
  } catch (error) {
    offConn?.()
    attachments.clear()
    await consolePanel?.close().catch(() => {})
    await host.dispose().catch(() => {})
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
    parsed = parseMcpCliArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`[openpocket-mcp] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
  if (parsed?.help) {
    process.stderr.write([
      'Usage: openpocket-mcp [options]',
      '  --helper /abs/path          Native helper path override (macOS openpocket-mac or Windows openpocket-win.exe)',
      '  --windows-paths /abs/file   Legacy Windows JSON with { python, worker, ble, ffmpeg }',
      '  --python/--worker/--ble/--ffmpeg  Explicit legacy Windows executable/script paths',
      '  --console-state-file /abs/file  Write 0600 JSON with live console URL for UI sidecars',
      '  --open                      Open the local browser console on macOS',
      '  --codex-sidebar             Embed OpenPocket in the Codex thread panel without an HTTP listener',
      '  --no-console                Start MCP stdio without local browser console',
    ].join('\n') + '\n')
  } else if (parsed) {
    try {
      const windowsPaths = resolveWindowsPathsConfig(parsed)
      const hasNativeWinHelper = process.platform === 'win32' && (
        (isWindowsExePath(parsed.helperPath) && existsSync(parsed.helperPath)) ||
        existsSync(defaultWindowsHelper())
      )
      if (process.platform === 'win32' && !parsed.noConsole && !windowsPaths && !hasNativeWinHelper) {
        process.stderr.write('[openpocket-mcp] No OpenPocket Windows bridge found. Run `node scripts/install.mjs` or pass --helper / --windows-paths.\n')
      }
      const runtime = await startOpenPocketMcp({
        helperPath: parsed.helperPath,
        windowsPaths,
        consoleStateFile: parsed.consoleStateFile,
        openBrowser: parsed.openBrowser,
        noConsole: parsed.noConsole,
        codexSidebar: parsed.codexSidebar,
      })
      const stdio = serveMcpStdio(runtime.server, process.stdin, process.stdout, line => process.stderr.write(line + '\n'))
      const shutdown = () => {
        stdio.close()
        void runtime.close().catch(() => { process.exitCode = 1 })
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
      await stdio.done
      try { await runtime.close() }
      catch { process.exitCode = 1 }
      // Node's process.stdout can keep a pending pipe write alive even after
      // destroy(). Only abandon it after the drain deadline and device cleanup.
      if (process.stdout.writableLength) process.exit(process.exitCode ?? 0)
    } catch (error) {
      process.stderr.write(`[openpocket-mcp] startup failed: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  }
}
