import {homedir,networkInterfaces} from 'node:os'
import {join} from 'node:path'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {access,appendFile,mkdir,readFile,rename,stat,unlink,writeFile} from 'node:fs/promises'
import {constants,unlinkSync} from 'node:fs'
import {pickerNetworks, validWifiSsid} from '../lib/wifi-networks.js'
export {createSavedWifiStore, defaultSavedWifiDir} from './saved-wifi-store.mjs'
import {StartupError} from '../lib/startup-diagnostics.js'
import {untilAbort} from '../lib/transaction.js'

const startedAt = new Date().toISOString()

export function defaultHelper() {
  return join(homedir(),'.local','share','openpocket','bin','openpocket-mac')
}

export async function runtimeInfo(helperPath = defaultHelper()) {
  let version = '0.0.1'
  let buildTag = 'dev'
  let helperReady = false
  let helperMtime = null
  try {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    if (typeof manifest?.version === 'string') version = manifest.version
  } catch { /* fallback version */ }
  try {
    const info = await stat(new URL('../lib/index.js', import.meta.url))
    buildTag = info.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z')
  } catch { /* fallback buildTag */ }
  try {
    const info = await stat(helperPath)
    if (info.isFile()) {
      await access(helperPath, constants.X_OK)
      helperReady = true
      helperMtime = info.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z')
    }
  } catch { helperReady = false }
  return { version, buildTag, pid: process.pid, startedAt, helperReady, helperMtime }
}

/** Best-effort sanitized JSONL sink under ~/.local/share/openpocket/logs (0700/0600, max 512 KB). */
export function createDiagnosticFileSink(logDir = join(homedir(), '.local', 'share', 'openpocket', 'logs')) {
  const file = join(logDir, 'openpocket-diag.jsonl')
  const rotated = join(logDir, 'openpocket-diag.prev.jsonl')
  let chain = Promise.resolve()
  let ready = false
  let pending = ''
  let timer = null
  let writesSinceRotateCheck = 0
  const flush = () => {
    timer = null
    if (!pending) return
    const batch = pending
    pending = ''
    chain = chain.then(async () => {
      if (!ready) {
        await mkdir(logDir, { recursive: true, mode: 0o700 })
        ready = true
      }
      if (writesSinceRotateCheck === 0 || writesSinceRotateCheck >= 32) {
        writesSinceRotateCheck = 0
        try {
          const info = await stat(file)
          if (info.size > 524288) await rename(file, rotated)
        } catch { /* file does not exist yet */ }
      }
      writesSinceRotateCheck++
      await appendFile(file, batch, { encoding: 'utf8', mode: 0o600 })
    }).catch(() => { /* Diagnostic file I/O must never affect device operation. */ })
  }
  return entry => {
    if (!entry) return
    pending += JSON.stringify(entry) + '\n'
    if (entry.level === 'error' || pending.length >= 4096) {
      if (timer) { clearTimeout(timer); timer = null }
      flush()
    } else if (!timer) {
      timer = setTimeout(flush, 25)
    }
  }
}

const LOOPBACK_PANEL_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/p\/[a-f0-9]{64}\/$/

/** Explicit opt-in 0600 loopback debug lease file under ~/.local/share/openpocket/debug-session.json. */
export function createDebugLeaseStore(baseDir = join(homedir(), '.local', 'share', 'openpocket')) {
  const filePath = join(baseDir, 'debug-session.json')
  let chain = Promise.resolve()
  let active = false
  let exitHookBound = false
  const cleanupSync = () => {
    if (!active) return
    active = false
    try { unlinkSync(filePath) } catch { /* ignore */ }
  }
  function bindExitHook() {
    if (exitHookBound) return
    exitHookBound = true
    process.once('exit', cleanupSync)
  }
  function unbindExitHook() {
    if (!exitHookBound) return
    exitHookBound = false
    process.removeListener('exit', cleanupSync)
  }
  return {
    filePath,
    write({ url, sessionId, enabledAt, expiresAt }) {
      const match = typeof url === 'string' ? LOOPBACK_PANEL_URL.exec(url) : null
      if (!match) return Promise.reject(new Error('Invalid loopback console URL'))
      const port = Number(match[1])
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return Promise.reject(new Error('Invalid loopback console port'))
      }
      const origin = `http://127.0.0.1:${port}`
      const payload = JSON.stringify({
        v: 1,
        url,
        origin,
        pid: process.pid,
        sessionId: typeof sessionId === 'string' ? sessionId.slice(0, 128) : '',
        enabledAt,
        expiresAt,
        note: 'Explicit opt-in loopback debug lease; revoked on toggle off, TTL expiry, or panel close.',
      }, null, 2) + '\n'
      const next = chain.then(async () => {
        await mkdir(baseDir, { recursive: true, mode: 0o700 })
        const tmp = join(baseDir, `.debug-session.${process.pid}.${Date.now()}.tmp`)
        await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, filePath)
        active = true
        bindExitHook()
      })
      chain = next.catch(() => {})
      return next
    },
    clear() {
      const next = chain.then(async () => {
        active = false
        unbindExitHook()
        try { await unlink(filePath) } catch (err) {
          if (err?.code !== 'ENOENT') throw err
        }
      })
      chain = next.catch(() => {})
      return next
    },
  }
}

export function privateInterfaces(interfaces=networkInterfaces()) {
  const rows=[]
  for (const [name,addresses] of Object.entries(interfaces)) {
    for (const item of addresses ?? []) {
      if (item.internal || !['IPv4',4].includes(item.family)) continue
      const bytes=item.address.split('.').map(Number)
      if (bytes.length!==4 || !bytes.every(x=>Number.isInteger(x)&&x>=0&&x<=255)) continue
      const [a,b]=bytes
      if (a===10 || a===192 && b===168 || a===172 && b>=16 && b<=31) rows.push({name,address:item.address})
    }
  }
  const rank=row=>/^(utun|tun|tap|wg|vbox|vmnet)/i.test(row.name) ? 3 :
    row.address.startsWith('172.20.10.') || row.address.startsWith('192.168.2.') ? 0 : /^(en|bridge)/.test(row.name) ? 1 : 2
  return rows.sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name)||a.address.localeCompare(b.address))
}

const command = promisify(execFile)
const maxOutput = 65536

async function readWifi(args) {
  const executable=args[0]==='getsummary' ? '/usr/sbin/ipconfig' : '/usr/sbin/networksetup'
  const {stdout} = await command(executable, args, {
    timeout: 2500, maxBuffer: maxOutput, encoding: 'buffer', env: {LC_ALL: 'C', LANG: 'C'},
  })
  return new TextDecoder('utf-8', {fatal:true}).decode(stdout)
}

let cachedWifiPicker = null
/** Inspect the interface and project only the security class from ipconfig's summary. */
export async function wifiPicker({platform = process.platform, run = readWifi} = {}) {
  const unavailable={networks:[],security:'unknown',currentHidden:false}
  if (platform !== 'darwin') return unavailable
  const useCache = run === readWifi
  if (useCache && cachedWifiPicker && Date.now() - cachedWifiPicker.at < 10000) {
    return cachedWifiPicker.value
  }
  async function read(args) {
    try {
      const output = await run(args)
      return typeof output === 'string' && Buffer.byteLength(output) <= maxOutput ? output.replace(/\r\n/g, '\n') : ''
    } catch { return '' }
  }
  const ports = await read(['-listallhardwareports'])
  const device = /^Hardware Port: (?:Wi-Fi|AirPort)\nDevice: (en\d{1,5})$/mi.exec(ports)?.[1]
  if (!device) return unavailable
  const [current, preferred, summary] = await Promise.all([
    read(['-getairportnetwork',device]), read(['-listpreferredwirelessnetworks',device]), read(['getsummary',device]),
  ])
  const rows = []
  const match = /^Current (?:Wi-Fi|AirPort) Network: ([^\r\n]+)\n?$/i.exec(current)
  if (match) rows.push({ssid:match[1], current:true, saved:true})
  const [header,...lines] = preferred.split('\n')
  if (header === 'Preferred networks on ' + device + ':') {
    for (const line of lines) {
      // networksetup indents entries. Strip its indent only so legitimate spaces in a name survive.
      const entry = /^(?:\t| {4})(.*)$/u.exec(line)
      if (entry) rows.push({ssid:entry[1], current:false, saved:true})
    }
  }
  const networks=pickerNetworks(rows)
  const mode=/^[ \t]*Security[ \t]*:[ \t]*([^\r\n]+)$/im.exec(summary)?.[1] ?? ''
  const security=/WPA3/i.test(mode) ? 'wpa3' : /WPA2/i.test(mode) ? 'wpa2' : 'unknown'
  const result = {networks,security,currentHidden:!networks.some(row=>row.current)}
  if (useCache) cachedWifiPicker = { at: Date.now(), value: result }
  return result
}

export async function wifiNetworks(options) {
  return (await wifiPicker(options)).networks
}

/** Resolve one explicitly selected AirPort password for the current connection. */
export async function wifiPassword(ssid, signal, {platform = process.platform, run = command, onOutcome} = {}) {
  if (signal?.aborted) throw new StartupError('START_CANCELLED')
  if (platform !== 'darwin' || !validWifiSsid(ssid) || !signal) throw new StartupError('WIFI_KEYCHAIN_UNAVAILABLE')

  let exitCode
  let timedOut = false
  async function read() {
    let output
    try {
      output = await run('/usr/bin/security', ['find-generic-password', '-D', 'AirPort network password', '-a', ssid, '-w'],
        {shell:false, signal, timeout:60000, maxBuffer:1024, encoding:'buffer'})
      signal.throwIfAborted()
      const bytes = output.stdout
      if (!(bytes instanceof Uint8Array)) throw new Error()
      let end = bytes.length
      if (bytes[end-1] === 0x0a) {
        end--
        if (bytes[end-1] === 0x0d) end--
      }
      if (end < 1 || end > 255) throw new Error()
      return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes.subarray(0, end))
    } catch (error) {
      // execFile attaches its captured buffers to failures too, including timeouts.
      output ??= error
      if (typeof error?.code === 'number' && Number.isInteger(error.code)) exitCode = error.code
      if (error?.code === 'ETIMEDOUT' || error?.killed === true) timedOut = true
      throw error
    } finally {
      for (const bytes of [output?.stdout, output?.stderr]) {
        if (bytes instanceof Uint8Array) bytes.fill(0)
      }
    }
  }

  try {
    const value = await untilAbort(read(), signal)
    try { onOutcome?.({ok:true}) } catch {}
    return value
  } catch {
    const cancelled = signal.aborted
    try { onOutcome?.({ok:false, cancelled, ...(exitCode !== undefined ? {exitCode} : {}), ...(timedOut ? {timedOut:true} : {})}) } catch {}
    throw new StartupError(cancelled ? 'START_CANCELLED' : 'WIFI_KEYCHAIN_UNAVAILABLE')
  }
}

async function runHelperJson(helperPath, flag, payload, signal, timeoutMs) {
  if (signal?.aborted) throw new StartupError('START_CANCELLED')
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(helperPath, [flag], { shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
      let out = ''
      let settled = false
      const done = (err, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve(value)
      }
      const onAbort = () => { try { child.kill() } catch {} done(new StartupError('START_CANCELLED')) }
      const timer = setTimeout(() => { try { child.kill() } catch {} done(new Error('timeout')) }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', chunk => { if (out.length < 4096) out += chunk.toString('utf8') })
      child.on('error', err => done(err))
      child.on('close', () => {
        try { done(null, JSON.parse(out.trim().split('\n').at(-1) || '{}')) }
        catch { done(new Error('invalid-json')) }
      })
      child.stdin.on('error', () => {})
      child.stdin.end(body)
    })
  } finally { body.fill(0) }
}

/** Explicitly authorized Mac Wi-Fi switch to Pocket 3 AP; waits for 192.168.2.x DHCP. */
export async function joinCameraWifi(helperPath, ssid, password, signal, { platform = process.platform, onOutcome } = {}) {
  if (signal?.aborted) throw new StartupError('START_CANCELLED')
  if (platform !== 'darwin' || !validWifiSsid(ssid) || typeof password !== 'string') {
    throw new StartupError('MAC_WIFI_SWITCH_FAILED')
  }
  let res
  try {
    res = await untilAbort(runHelperJson(helperPath, '--openpocket-wifi-join', { ssid, password }, signal, 45000), signal)
  } catch (error) {
    if (signal.aborted) throw new StartupError('START_CANCELLED')
    try { onOutcome?.({ ok: false, code: 'MAC_WIFI_SWITCH_FAILED' }) } catch {}
    throw new StartupError('MAC_WIFI_SWITCH_FAILED')
  }
  const safeMeta = {
    ok: res?.ok === true,
    ...(typeof res?.interface === 'string' ? { interface: res.interface } : {}),
    ...(typeof res?.method === 'string' ? { method: res.method } : {}),
    ...(typeof res?.joinMs === 'number' ? { joinMs: res.joinMs } : {}),
    ...(typeof res?.dhcpMs === 'number' ? { dhcpMs: res.dhcpMs } : {}),
    ...(typeof res?.addedPreferred === 'boolean' ? { addedPreferred: res.addedPreferred } : {}),
    ...(typeof res?.code === 'string' ? { code: res.code } : {}),
  }
  try { onOutcome?.(safeMeta) } catch {}
  if (res?.ok === true && typeof res.localAddress === 'string' && /^192\.168\.2\.\d{1,3}$/.test(res.localAddress)) {
    return {
      localAddress: res.localAddress,
      interface: typeof res.interface === 'string' ? res.interface : 'en0',
      method: typeof res.method === 'string' ? res.method : 'unknown',
      joinMs: typeof res.joinMs === 'number' ? res.joinMs : 0,
      dhcpMs: typeof res.dhcpMs === 'number' ? res.dhcpMs : 0,
      addedPreferred: res.addedPreferred === true,
    }
  }
  throw new StartupError(res?.code === 'MAC_WIFI_DHCP_TIMEOUT' ? 'MAC_WIFI_DHCP_TIMEOUT' : 'MAC_WIFI_SWITCH_FAILED')
}

/** Restore Mac Wi-Fi after leaving Pocket 3 AP (best-effort, never throws). */
export async function restoreMacWifi(helperPath, { removeSsid = '', restoreSsid = '' } = {}, signal, { platform = process.platform } = {}) {
  if (platform !== 'darwin') return { ok: false, method: 'unsupported', ms: 0 }
  try {
    const res = await runHelperJson(helperPath, '--openpocket-wifi-restore', { removeSsid, restoreSsid }, signal, 20000)
    return {
      ok: res?.ok === true,
      method: typeof res?.method === 'string' ? res.method : 'unknown',
      ms: typeof res?.ms === 'number' ? res.ms : 0,
    }
  } catch {
    return { ok: false, method: 'error', ms: 0 }
  }
}
