#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect as connectNet, createServer as createNetServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createPocketHost } from '../lib/host.js'
import { createPocketConsole } from '../lib/console.js'
import { openSystemBrowser } from '../lib/platform.js'
import { isWindowsExePath, validateWindowsPaths } from '../lib/platform-config.js'
import { buildId } from '../lib/release.js'
import { publicDiagnostic, StartupError } from '../lib/startup-diagnostics.js'
import { defaultWindowsHelper } from '../native/windows.mjs'
import { createCodexSidebar } from '../native/codex-sidebar.mjs'
import {
  createMemoryAttachmentStore,
  createPocketMcpServer,
  extractWindowsPathsFromPatchYml,
  serveMcpStdio,
} from '../lib/mcp.js'

const isPosixOrWinAbs = p => Boolean(p && (isAbsolute(p) || /^[a-z]:[\\/]/i.test(p)))
const isPermissionDenied = err => Boolean(err && (err.code === 'EPERM' || err.code === 'EACCES'))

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
  let isolated = false
  let daemonLeaseFile
  const winPartial = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { opts.help = true; continue }
    if (arg === '--open') { opts.openBrowser = true; continue }
    if (arg === '--no-console') { opts.noConsole = true; continue }
    if (arg === '--codex-sidebar') { opts.codexSidebar = true; continue }
    if (arg === '--isolated') { isolated = true; continue }
    if (arg === '--daemon') {
      const next = argv[++i]
      if (!isPosixOrWinAbs(next)) throw new Error('Expected absolute lease file path after --daemon')
      daemonLeaseFile = next
      continue
    }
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
      if (!isPosixOrWinAbs(next)) {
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
  if (isolated) opts.isolated = true
  if (daemonLeaseFile) opts.daemonLeaseFile = daemonLeaseFile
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
  if (env.POCKET_USE_WINDOWS_PATHS_JSON) {
    const raw = JSON.parse(env.POCKET_USE_WINDOWS_PATHS_JSON)
    validateWindowsPaths(raw)
    return raw
  }
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const installerJson = join(localAppData, 'PocketUse', 'windows-paths.json')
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

export function resolveMcpRuntimeDir(env = process.env, home = homedir(), platform = process.platform) {
  if (env.POCKET_USE_RUNTIME_DIR && isPosixOrWinAbs(env.POCKET_USE_RUNTIME_DIR)) {
    return env.POCKET_USE_RUNTIME_DIR
  }
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'PocketUse', 'run')
  }
  return join(env.XDG_STATE_HOME || join(home, '.local', 'share'), 'pocket-use', 'run')
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

function writeAtomicPrivateJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  try { chmodSync(dirname(filePath), 0o700) } catch {}
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const payload = JSON.stringify(value) + '\n'
  writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, filePath)
}

function hasOtherLiveConsoleOwner(stateFile) {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    return Boolean(raw && typeof raw.url === 'string' && raw.pid !== process.pid && isProcessAlive(raw.pid))
  } catch {
    return false
  }
}

function writePrivateConsoleState(stateFile, url, { allowReplaceLive = true } = {}) {
  if (!stateFile || !url) return
  try {
    if (!allowReplaceLive && hasOtherLiveConsoleOwner(stateFile)) return
    writeAtomicPrivateJson(stateFile, { url, pid: process.pid, startedAt: new Date().toISOString() })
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

export async function startPocketUseMcp(options = {}, deps = {}) {
  const createConsole = deps.createConsole ?? createPocketConsole
  const openBrowser = deps.openBrowser ?? openSystemBrowser
  const log = deps.log ?? (line => process.stderr.write(line + '\n'))
  const allowReplaceLive = options.sharedOwner === true
  const embedded = Boolean(options.codexSidebar)
  // Shared by every conversation of one broker. Multi-frame looks can hold several entries each.
  const attachments = createMemoryAttachmentStore(64)
  const platformCfg = {
    ...(options.helperPath ? { helperPath: options.helperPath } : {}),
    ...(options.windowsPaths ? { windowsPaths: options.windowsPaths } : {}),
  }
  const host = createPocketHost({
    attachments,
    emit(type, event) {
      if (type === 'pocket-use/gimbal' && event && typeof event.message === 'string') {
        log('[pocket-use-mcp] gimbal ' + event.message)
      }
    },
  }, {
    ...platformCfg,
    sessionScope: 'shared',
  })
  const stateFiles = new Set()
  let consolePanel
  let stage = 'idle'
  const currentUrl = () => consolePanel?.url || null
  const offConn = host.panel.onConnectionEvent((nextStage, error) => {
    stage = nextStage
    if (nextStage === 'idle' || nextStage === 'error' || nextStage === 'stopping') {
      attachments.clear()
    } else if (currentUrl()) {
      // An instance that transitions into an active scan/connect claims the state file.
      for (const file of stateFiles) writePrivateConsoleState(file, currentUrl(), { allowReplaceLive: true })
    }
    log(error
      ? `[pocket-use-mcp] ${error.stage} ${error.code} ${error.message}`
      : `[pocket-use-mcp] stage=${nextStage}`)
  })
  /** An embedded (Codex) console opens its loopback listener only when a URL client attaches. */
  async function ensureConsoleUrl() {
    if (!consolePanel) return null
    if (!consolePanel.url && typeof consolePanel.ensureListener === 'function') await consolePanel.ensureListener()
    return currentUrl()
  }
  async function registerConsoleStateFile(file, replace = allowReplaceLive) {
    if (!file || !isPosixOrWinAbs(file)) return
    const url = await ensureConsoleUrl()
    if (!url) return
    stateFiles.add(file)
    writePrivateConsoleState(file, url, { allowReplaceLive: replace || (stage !== 'idle' && stage !== 'error') })
  }
  async function openConsoleInBrowser() {
    const url = await ensureConsoleUrl().catch(() => null)
    if (!url) return
    void openBrowser(url, AbortSignal.timeout(5000)).catch(() => {
      log('[pocket-use-mcp] Browser unavailable. Use pocket_console to open the local console.')
    })
  }
  try {
    if (!options.noConsole) {
      consolePanel = await createConsole(host, {
        ...platformCfg,
        sessionId: 'mcp',
        localConsole: true,
        ...(embedded ? { embedded: true } : {}),
        acceptsImages: () => true,
      })
      if (options.consoleStateFile && currentUrl()) {
        await registerConsoleStateFile(options.consoleStateFile, allowReplaceLive)
      }
      if (options.openBrowser && currentUrl()) {
        void openConsoleInBrowser()
      }
    }
    let sidebar
    const ensureSidebar = () => consolePanel ? (sidebar ??= createCodexSidebar(host.panel)) : undefined
    const clientServers = new Set()
    function makeServer({ codex = embedded, scoped = false, sessionId = 'mcp' } = {}) {
      const base = codex ? ensureSidebar() : undefined
      const ownedTokens = scoped && base ? new Set() : null
      const clientSidebar = ownedTokens && base ? {
        ...base,
        open() {
          const grant = base.open()
          ownedTokens.add(grant.token)
          return grant
        },
        close() {
          for (const token of ownedTokens) base.releaseToken?.(token)
          ownedTokens.clear()
        },
      } : base
      const srv = createPocketMcpServer({
        sidebar: clientSidebar,
        session: id => host.session(id),
        attachments,
        // Each conversation is a separate requester, e.g. for releasing its own AI privacy pause.
        sessionId,
        getConsoleInfo: () => ({
          url: currentUrl(),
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
                connected: Boolean(host.session(sessionId)?.status().rtmp === 'streaming'),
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
                message: pub.message + (base ? ' 请打开 PocketUse 侧栏重新配置。'
                  : currentUrl() ? ' 如需连接新设备或切换新 Wi-Fi，请调用 pocket_console 获取控制台链接并在浏览器中重新配置。' : ''),
              }
            }
          },
        },
      })
      clientServers.add(srv)
      return srv
    }
    const server = makeServer()
    let clientSerial = 0
    let closing
    function close() {
      if (closing) return closing
      closing = (async () => {
        for (const srv of clientServers) srv.cancelAll()
        clientServers.clear()
        sidebar?.close()
        attachments.clear()
        offConn?.()
        for (const file of stateFiles) clearPrivateConsoleState(file)
        stateFiles.clear()
        try { await consolePanel?.close() }
        finally { await host.dispose() }
      })()
      return closing
    }
    return {
      server,
      host,
      embedded,
      get consoleUrl() { return currentUrl() },
      attachments,
      ensureConsoleUrl,
      createClientServer: ({ codex = false } = {}) =>
        makeServer({ codex, scoped: true, sessionId: 'mcp-' + (++clientSerial) }),
      releaseClientServer(srv) {
        if (clientServers.delete(srv)) srv.cancelAll()
      },
      registerConsoleStateFile,
      openConsoleInBrowser,
      close,
    }
  } catch (error) {
    offConn?.()
    attachments.clear()
    for (const file of stateFiles) clearPrivateConsoleState(file)
    stateFiles.clear()
    await consolePanel?.close().catch(() => {})
    await host.dispose().catch(() => {})
    throw error
  }
}

function brokerFiles(scriptPath, options) {
  const dir = resolveMcpRuntimeDir()
  // One broker per user and native configuration. Codex and URL-based hosts share the same
  // camera session; the presentation mode is negotiated per connection.
  const key = createHash('sha256').update(JSON.stringify({
    v: 2,
    scriptPath,
    helperPath: options.helperPath ?? null,
    windowsPaths: options.windowsPaths ?? null,
  })).digest('hex').slice(0, 16)
  return {
    leaseFile: join(dir, `mcp-broker-${key}.json`),
    lockFile: join(dir, `mcp-broker-${key}.lock`),
  }
}

function buildDaemonArgv(options, leaseFile) {
  const args = ['--daemon', leaseFile]
  if (options.codexSidebar) args.push('--codex-sidebar')
  if (options.helperPath) args.push('--helper', options.helperPath)
  if (options.windowsPaths) {
    args.push(
      '--python', options.windowsPaths.python,
      '--worker', options.windowsPaths.worker,
      '--ble', options.windowsPaths.ble,
      '--ffmpeg', options.windowsPaths.ffmpeg,
    )
  }
  return args
}

function clearOwnedBrokerLease(leaseFile) {
  if (!leaseFile) return
  try {
    const raw = JSON.parse(readFileSync(leaseFile, 'utf8'))
    if (raw && raw.pid === process.pid) unlinkSync(leaseFile)
  } catch {}
}

function readLiveBrokerLease(leaseFile) {
  let raw
  try {
    raw = JSON.parse(readFileSync(leaseFile, 'utf8'))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.pid) || !Number.isInteger(raw.port) ||
      raw.port <= 0 || raw.port > 65535 || typeof raw.secret !== 'string' || !/^[a-f0-9]{64}$/.test(raw.secret)) {
    return null
  }
  if (!isProcessAlive(raw.pid)) {
    try { unlinkSync(leaseFile) } catch {}
    return null
  }
  return raw
}

function validStateFileRequest(file) {
  return typeof file === 'string' && isPosixOrWinAbs(file) && file.endsWith('.json') && !file.includes('\0')
}

async function defaultListenIpc(onSocket) {
  const ipcServer = createNetServer({ allowHalfOpen: true }, onSocket)
  await new Promise((resolve, reject) => {
    ipcServer.once('error', reject)
    ipcServer.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      ipcServer.off('error', reject)
      resolve()
    })
  })
  const addr = ipcServer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  if (!port) {
    ipcServer.close()
    throw new Error('Failed to bind local MCP broker port')
  }
  return {
    port,
    close: () => new Promise(resolve => ipcServer.close(() => resolve())),
  }
}

export async function startPocketUseBroker(options = {}, deps = {}) {
  const log = deps.log ?? (line => process.stderr.write(line + '\n'))
  const listenIpc = deps.listenIpc ?? defaultListenIpc
  const currentBuildId = deps.buildId ?? buildId
  const leaseFile = options.leaseFile
  const lockFile = options.lockFile
  const secret = randomBytes(32).toString('hex')
  const secretBytes = Buffer.from(secret, 'utf8')
  const idleMs = Math.max(50, Number(options.idleMs ?? process.env.POCKET_USE_DAEMON_IDLE_MS) || 15_000)
  const orphanConnectedMs = Math.max(idleMs, Number(options.orphanConnectedMs ?? process.env.POCKET_USE_DAEMON_ORPHAN_MS) || 120_000)
  const viewerWindowMs = Math.max(5000, idleMs)

  const runtime = await startPocketUseMcp({
    helperPath: options.helperPath,
    windowsPaths: options.windowsPaths,
    consoleStateFile: options.consoleStateFile,
    openBrowser: options.openBrowser,
    noConsole: Boolean(options.noConsole),
    codexSidebar: options.codexSidebar,
    sharedOwner: true,
  }, { ...deps, log })

  const activeSockets = new Set()
  let activeClients = 0
  let zeroClientsSince = performance.now()
  let shuttingDown = false
  let doneResolve
  const done = new Promise(resolve => { doneResolve = resolve })

  const isBusy = () => Boolean(runtime.host.activeSessionId?.()) || Boolean(runtime.host.panel.isBusy?.())

  function handleClientSocket(socket) {
    if (shuttingDown) {
      socket.destroy()
      return
    }
    activeSockets.add(socket)
    socket.setNoDelay?.(true)
    socket.on('close', () => { activeSockets.delete(socket) })

    let authed = false
    let helloBuf = Buffer.alloc(0)
    const authTimer = setTimeout(() => {
      if (!authed) socket.destroy()
    }, 5000)
    authTimer.unref?.()

    function onPreAuthData(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      helloBuf = Buffer.concat([helloBuf, buf])
      const nl = helloBuf.indexOf(10)
      if (nl < 0) {
        if (helloBuf.length > 16384) socket.destroy()
        return
      }
      socket.off('data', onPreAuthData)
      clearTimeout(authTimer)
      const lineText = helloBuf.subarray(0, nl).toString('utf8').trim()
      const leftover = helloBuf.subarray(nl + 1)
      helloBuf = Buffer.alloc(0)

      let hello
      try { hello = JSON.parse(lineText) } catch { socket.destroy(); return }
      if (!hello || hello.type !== 'pocket-use-hello' || typeof hello.secret !== 'string' ||
          Buffer.byteLength(hello.secret, 'utf8') !== secretBytes.length ||
          !timingSafeEqual(Buffer.from(hello.secret, 'utf8'), secretBytes)) {
        socket.destroy()
        return
      }
      const codex = hello.codexSidebar === true
      // An idle broker restarts for a new build, or when a URL client finds a Codex-only
      // (embedded) console that lacks the local stream and debug features.
      const restart = hello.buildId !== currentBuildId || (!codex && runtime.embedded)
      if (restart && activeClients === 0 && !isBusy() && !runtime.host.panel.hasActiveViewers?.(viewerWindowMs)) {
        socket.end(JSON.stringify({ type: 'pocket-use-upgrade' }) + '\n')
        void close()
        return
      }
      authed = true
      // Reserve the client before awaiting so the idle timer cannot retire the broker.
      activeClients++
      zeroClientsSince = null
      socket.pause()
      void (async () => {
        try {
          if (!codex) await runtime.ensureConsoleUrl()
          if (validStateFileRequest(hello.consoleStateFile)) {
            await runtime.registerConsoleStateFile(hello.consoleStateFile, true)
          }
          if (hello.openBrowser === true) void runtime.openConsoleInBrowser()
        } catch {
          activeClients = Math.max(0, activeClients - 1)
          if (activeClients === 0) zeroClientsSince = performance.now()
          socket.destroy()
          return
        }
        if (shuttingDown || socket.destroyed) {
          activeClients = Math.max(0, activeClients - 1)
          if (activeClients === 0) zeroClientsSince = performance.now()
          socket.destroy()
          return
        }
        attachClient(socket, leftover, codex)
      })()
    }

    socket.on('data', onPreAuthData)
    socket.on('error', () => { clearTimeout(authTimer) })
  }

  function attachClient(socket, leftover, codex) {
      const clientServer = runtime.createClientServer({ codex })
      const clientInput = new PassThrough()
      let released = false
      const releaseClient = () => {
        if (released) return
        released = true
        runtime.releaseClientServer(clientServer)
        activeClients = Math.max(0, activeClients - 1)
        if (activeClients === 0) zeroClientsSince = performance.now()
      }

      socket.write(JSON.stringify({
        type: 'pocket-use-ready',
        pid: process.pid,
        buildId: currentBuildId,
        consoleUrl: codex ? null : runtime.consoleUrl,
      }) + '\n')

      const stdio = serveMcpStdio(clientServer, clientInput, socket, log)
      if (leftover.length > 0) clientInput.write(leftover)
      socket.on('data', data => { if (!clientInput.destroyed) clientInput.write(data) })
      socket.once('end', () => { if (!clientInput.destroyed) clientInput.end() })
      socket.once('error', () => { clientInput.destroy(); releaseClient() })
      socket.once('close', () => { clientInput.destroy(); stdio.close(); releaseClient() })
      void stdio.done.finally(() => {
        releaseClient()
        if (!socket.destroyed && !socket.writableEnded) socket.end()
      })
      socket.resume()
  }

  let ipcListener
  let closePromise
  function close() {
    if (closePromise) return closePromise
    shuttingDown = true
    clearInterval(idleTimer)
    // Hold the spawn lock until the camera is released, so a successor cannot race for
    // BLE, TCP 1935 or UDP 9004 while this broker is still stopping the stream.
    const holdsLock = lockFile ? tryHoldShutdownLock(lockFile) : false
    clearOwnedBrokerLease(leaseFile)
    closePromise = (async () => {
      if (ipcListener) await ipcListener.close().catch(() => {})
      for (const sock of activeSockets) sock.destroy()
      activeSockets.clear()
      try {
        await runtime.close()
      } finally {
        if (holdsLock) releaseOwnedLock(lockFile)
        doneResolve()
      }
    })()
    return closePromise
  }

  const checkIntervalMs = Math.min(1000, Math.max(25, Math.floor(idleMs / 3)))
  const idleTimer = setInterval(() => {
    if (shuttingDown || activeClients > 0) return
    if (runtime.host.panel.hasActiveViewers?.(viewerWindowMs)) {
      zeroClientsSince = performance.now()
      return
    }
    if (zeroClientsSince === null) {
      zeroClientsSince = performance.now()
      return
    }
    const limit = isBusy() ? orphanConnectedMs : idleMs
    if (performance.now() - zeroClientsSince >= limit) {
      void close()
    }
  }, checkIntervalMs)
  idleTimer.unref?.()

  try {
    ipcListener = await listenIpc(handleClientSocket)
    const lease = {
      pid: process.pid,
      port: ipcListener.port,
      secret,
      buildId: currentBuildId,
      consoleUrl: runtime.consoleUrl,
      startedAt: new Date().toISOString(),
    }
    if (leaseFile) writeAtomicPrivateJson(leaseFile, lease)
    return { runtime, lease, done, close, activeClientCount: () => activeClients }
  } catch (error) {
    clearInterval(idleTimer)
    if (ipcListener) await ipcListener.close().catch(() => {})
    await runtime.close().catch(() => {})
    throw error
  }
}

async function runBrokerDaemon(leaseFile, options) {
  const broker = await startPocketUseBroker({ ...options, leaseFile, lockFile: leaseFile.replace(/\.json$/, '.lock') })
  const onSignal = () => { void broker.close() }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    await broker.done
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

export function tryConnectBrokerSocket(lease, options = {}, connectFn = connectNet, clientBuildId = buildId) {
  return new Promise((resolve, reject) => {
    const socket = connectFn({ host: '127.0.0.1', port: lease.port, allowHalfOpen: true })
    socket.setNoDelay?.(true)
    let buf = Buffer.alloc(0)
    let settled = false
    const timer = setTimeout(() => {
      fail(new Error('Broker handshake timeout'))
    }, 3000)
    timer.unref?.()

    function fail(err) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(err)
    }

    function onData(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      buf = Buffer.concat([buf, data])
      const nl = buf.indexOf(10)
      if (nl < 0) {
        if (buf.length > 16384) fail(new Error('Oversized broker handshake'))
        return
      }
      socket.off('data', onData)
      socket.off('error', fail)
      socket.off('close', onEarlyClose)
      clearTimeout(timer)
      const lineText = buf.subarray(0, nl).toString('utf8').trim()
      const leftover = buf.subarray(nl + 1)
      let reply
      try { reply = JSON.parse(lineText) } catch { fail(new Error('Invalid broker handshake')); return }
      if (reply?.type === 'pocket-use-upgrade') {
        settled = true
        socket.destroy()
        resolve({ upgrade: true })
        return
      }
      if (reply?.type !== 'pocket-use-ready') {
        fail(new Error('Unexpected broker handshake response'))
        return
      }
      settled = true
      resolve({ socket, leftover })
    }

    function onEarlyClose() {
      fail(new Error('Broker closed before ready'))
    }

    socket.once('error', fail)
    socket.once('close', onEarlyClose)
    socket.on('data', onData)
    socket.once('connect', () => {
      socket.write(JSON.stringify({
        type: 'pocket-use-hello',
        secret: lease.secret,
        buildId: clientBuildId,
        requestUpgradeIfIdle: lease.buildId !== clientBuildId,
        ...(options.codexSidebar ? { codexSidebar: true } : {}),
        ...(options.consoleStateFile ? { consoleStateFile: options.consoleStateFile } : {}),
        ...(options.openBrowser ? { openBrowser: true } : {}),
      }) + '\n')
    })
  })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const SPAWN_LOCK_STALE_MS = 10_000
// Stopping a live stream can need several BLE retries (~7 s), bounded by the 75 s stop deadline.
const SHUTDOWN_LOCK_STALE_MS = 90_000

function readLock(lockFile) {
  try { return JSON.parse(readFileSync(lockFile, 'utf8')) } catch { return null }
}

function tryHoldShutdownLock(lockFile) {
  try {
    mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 })
    const fd = openSync(lockFile, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), shutdown: true }) + '\n', 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch {
    // A client is spawning a successor right now; it waits for this lease to disappear.
    return false
  }
}

function releaseOwnedLock(lockFile) {
  const holder = readLock(lockFile)
  if (holder?.pid === process.pid) {
    try { unlinkSync(lockFile) } catch {}
  }
}

/** Returns 'acquired', 'busy' (another client is spawning) or 'shutdown' (a broker is releasing the camera). */
function tryAcquireSpawnLock(lockFile) {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 })
  try { chmodSync(dirname(lockFile), 0o700) } catch {}
  try {
    const fd = openSync(lockFile, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8')
    } finally {
      closeSync(fd)
    }
    return 'acquired'
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err
    const raw = readLock(lockFile)
    if (raw) {
      const age = Date.now() - (Number(raw.at) || 0)
      const limit = raw.shutdown === true ? SHUTDOWN_LOCK_STALE_MS : SPAWN_LOCK_STALE_MS
      if (!isProcessAlive(raw.pid) || age > limit) {
        try { unlinkSync(lockFile) } catch {}
        return 'busy'
      }
      return raw.shutdown === true ? 'shutdown' : 'busy'
    }
    try {
      const st = statSync(lockFile)
      if (Date.now() - st.mtimeMs > SPAWN_LOCK_STALE_MS) unlinkSync(lockFile)
    } catch {}
    return 'busy'
  }
}

async function connectOrSpawnBroker(scriptPath, options) {
  const { leaseFile, lockFile } = brokerFiles(scriptPath, options)
  const started = performance.now()
  let deadline = started + 10_000
  while (performance.now() < deadline) {
    const lease = readLiveBrokerLease(leaseFile)
    if (lease) {
      try {
        const connected = await tryConnectBrokerSocket(lease, options)
        if (connected.upgrade) {
          await sleep(40)
          continue
        }
        return connected
      } catch (err) {
        if (isPermissionDenied(err)) throw err
        // Stale or shutting-down daemon; remove only if file has not already rotated.
        try {
          const cur = JSON.parse(readFileSync(leaseFile, 'utf8'))
          if (cur && cur.pid === lease.pid && cur.port === lease.port) unlinkSync(leaseFile)
        } catch {}
      }
    }

    const lock = tryAcquireSpawnLock(lockFile)
    if (lock === 'acquired') {
      let spawnedPid = 0
      try {
        const recheck = readLiveBrokerLease(leaseFile)
        if (!recheck) {
          const child = spawn(process.execPath, [scriptPath, ...buildDaemonArgv(options, leaseFile)], {
            detached: true,
            stdio: 'ignore',
            env: process.env,
            windowsHide: true,
          })
          spawnedPid = child.pid ?? 0
          child.unref()
        }
        const spawnWait = Math.min(deadline, performance.now() + 6000)
        while (performance.now() < spawnWait) {
          const nextLease = readLiveBrokerLease(leaseFile)
          if (nextLease) {
            try {
              const connected = await tryConnectBrokerSocket(nextLease, options)
              if (!connected.upgrade) return connected
            } catch (err) {
              if (isPermissionDenied(err)) {
                if (spawnedPid > 0) {
                  try { process.kill(spawnedPid, 'SIGTERM') } catch {}
                }
                throw err
              }
            }
          }
          await sleep(30)
        }
      } finally {
        try {
          const holder = JSON.parse(readFileSync(lockFile, 'utf8'))
          if (holder?.pid === process.pid) unlinkSync(lockFile)
        } catch {}
      }
    } else {
      // Wait for a predecessor that is still releasing the camera, within the host's startup budget.
      if (lock === 'shutdown') deadline = Math.max(deadline, Math.min(started + 45_000, performance.now() + 1000))
      await sleep(40)
    }
  }
  throw new Error('Timed out connecting to shared PocketUse MCP broker')
}

export async function pumpStreamsToBroker(input, output, socket, leftover = Buffer.alloc(0), bindProcessSignals = false) {
  return new Promise(resolve => {
    let finished = false
    let pendingWrites = 0
    let socketEnded = false

    function maybeDone() {
      if (!finished && socketEnded && pendingWrites === 0) {
        finished = true
        cleanup()
        resolve()
      }
    }

    function writeToOut(chunk) {
      if (finished || output.destroyed || output.writableEnded) {
        socket.destroy()
        socketEnded = true
        maybeDone()
        return
      }
      pendingWrites++
      const ok = output.write(chunk, err => {
        pendingWrites = Math.max(0, pendingWrites - 1)
        if (err) {
          socket.destroy()
          socketEnded = true
        }
        maybeDone()
      })
      if (!ok) {
        socket.pause()
        output.once('drain', onOutDrain)
      }
    }

    function onOutDrain() {
      if (!socket.destroyed) socket.resume()
    }

    function onSocketData(chunk) {
      writeToOut(chunk)
    }

    function onSocketEnd() {
      socketEnded = true
      maybeDone()
    }

    function onInData(chunk) {
      if (socket.destroyed || socket.writableEnded) return
      if (!socket.write(chunk)) {
        input.pause()
        socket.once('drain', onSocketDrain)
      }
    }

    function onSocketDrain() {
      if (!input.destroyed) input.resume()
    }

    function onInEnd() {
      if (!socket.destroyed && !socket.writableEnded) socket.end()
    }

    function onSignal() {
      if (!socket.destroyed) socket.destroy()
      socketEnded = true
      maybeDone()
    }

    function cleanup() {
      input.off('data', onInData)
      input.off('end', onInEnd)
      input.off('close', onInEnd)
      input.off('error', onInEnd)
      input.pause?.()
      output.off('drain', onOutDrain)
      output.off('error', onSignal)
      output.off('close', onSignal)
      socket.off('data', onSocketData)
      socket.off('drain', onSocketDrain)
      socket.off('end', onSocketEnd)
      socket.off('close', onSocketEnd)
      socket.off('error', onSocketEnd)
      if (bindProcessSignals) {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
    }

    if (leftover.length > 0) writeToOut(leftover)
    socket.on('data', onSocketData)
    socket.once('end', onSocketEnd)
    socket.once('close', onSocketEnd)
    socket.once('error', onSocketEnd)
    output.once('error', onSignal)
    output.once('close', onSignal)
    input.on('data', onInData)
    input.once('end', onInEnd)
    input.once('close', onInEnd)
    input.once('error', onInEnd)
    if (bindProcessSignals) {
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
    }
  })
}

async function runInProcessMcp(options) {
  const runtime = await startPocketUseMcp(options)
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
    process.stderr.write(`[pocket-use-mcp] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
  if (parsed?.help) {
    process.stderr.write([
      'Usage: pocket-use-mcp [options]',
      '  --helper /abs/path          Native helper path override (macOS pocket-use-mac or Windows pocket-use-win.exe)',
      '  --windows-paths /abs/file   Legacy Windows JSON with { python, worker, ble, ffmpeg }',
      '  --python/--worker/--ble/--ffmpeg  Explicit legacy Windows executable/script paths',
      '  --console-state-file /abs/file  Write 0600 JSON with live console URL for UI sidecars',
      '  --open                      Open the local browser console on macOS',
      '  --codex-sidebar             Embed PocketUse in the Codex thread panel without an HTTP listener',
      '  --no-console                Start MCP stdio without local browser console',
      '  --isolated                  Run dedicated in-process instance without sharing a local MCP broker',
    ].join('\n') + '\n')
  } else if (parsed) {
    try {
      const windowsPaths = resolveWindowsPathsConfig(parsed)
      const hasNativeWinHelper = process.platform === 'win32' && (
        (isWindowsExePath(parsed.helperPath) && existsSync(parsed.helperPath)) ||
        existsSync(defaultWindowsHelper())
      )
      if (process.platform === 'win32' && !parsed.noConsole && !windowsPaths && !hasNativeWinHelper) {
        process.stderr.write('[pocket-use-mcp] No PocketUse Windows bridge found. Run `node scripts/install.mjs` or pass --helper / --windows-paths.\n')
      }
      const runtimeOpts = {
        helperPath: parsed.helperPath,
        windowsPaths,
        consoleStateFile: parsed.consoleStateFile,
        openBrowser: parsed.openBrowser,
        noConsole: parsed.noConsole,
        codexSidebar: parsed.codexSidebar,
      }
      const scriptPath = fileURLToPath(import.meta.url)
      if (parsed.daemonLeaseFile) {
        await runBrokerDaemon(parsed.daemonLeaseFile, runtimeOpts)
      } else if (parsed.noConsole || parsed.isolated || process.env.POCKET_USE_MCP_ISOLATED === '1') {
        await runInProcessMcp(runtimeOpts)
      } else {
        let brokerConn
        try {
          brokerConn = await connectOrSpawnBroker(scriptPath, runtimeOpts)
        } catch (brokerError) {
          if (!parsed.codexSidebar && !isPermissionDenied(brokerError)) throw brokerError
          process.stderr.write(`[pocket-use-mcp] shared broker unavailable (${brokerError instanceof Error ? brokerError.message : String(brokerError)}), falling back to in-process mode\n`)
        }
        if (brokerConn) {
          await pumpStreamsToBroker(process.stdin, process.stdout, brokerConn.socket, brokerConn.leftover, true)
        } else {
          await runInProcessMcp(runtimeOpts)
        }
      }
      // Node's process.stdout can keep a pending pipe write alive even after
      // destroy(). Only abandon it after the drain deadline and device cleanup.
      if (process.stdout.writableLength) process.exit(process.exitCode ?? 0)
    } catch (error) {
      process.stderr.write(`[pocket-use-mcp] startup failed: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  }
}
