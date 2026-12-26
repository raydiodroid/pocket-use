#!/usr/bin/env node
/**
 * Cross-platform PocketUse builder & host installer (macOS / Windows).
 * Zero third-party dependencies — uses Node.js built-ins only.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
export const REPO_ROOT = resolve(__dirname, '..')

export const ALL_TARGETS = [
  'dsh',
  'antigravity',
  'codex',
  'claude-code',
  'claude-desktop',
  'cursor',
  'gemini',
]

const VALID_TARGETS = new Set(['auto', 'all', 'build', ...ALL_TARGETS])

export function parseArgs(argv) {
  const opts = {
    targets: ['build'],
    dryRun: false,
    skipBridge: false,
    dshProfile: 'desktop',
    helper: undefined,
    python: undefined,
    ffmpeg: undefined,
    ble: undefined,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { opts.help = true; continue }
    if (arg === '--dry-run') { opts.dryRun = true; continue }
    if (arg === '--skip-bridge') { opts.skipBridge = true; continue }
    if (arg === '--target' || arg === '-t') {
      const val = argv[++i]
      if (!val) throw new Error('Expected value after --target')
      const parsed = val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      if (parsed.length === 0) throw new Error('Empty --target list')
      for (const item of parsed) {
        if (!VALID_TARGETS.has(item)) {
          throw new Error(`Unknown target "${item}". Expected one of: ${[...VALID_TARGETS].join(', ')}`)
        }
      }
      opts.targets = parsed
      continue
    }
    if (arg === '--dsh-profile') {
      const val = argv[++i]
      if (!val || !/^[a-zA-Z0-9._-]+$/.test(val)) throw new Error('Invalid --dsh-profile value')
      opts.dshProfile = val
      continue
    }
    if (arg === '--helper' || arg === '--python' || arg === '--ffmpeg' || arg === '--ble') {
      const val = argv[++i]
      if (!val || (!isAbsolute(val) && !/^[a-z]:[\\/]/i.test(val))) {
        throw new Error(`Expected absolute path after ${arg}`)
      }
      opts[arg.slice(2)] = val
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

export function usageText() {
  return [
    'Usage: node scripts/install.mjs [options]',
    '',
    'Options:',
    '  -t, --target <list>   build | auto | all | dsh | antigravity | codex |',
    '                        claude-code | claude-desktop | cursor | gemini',
    '                        (comma-separated, default: build)',
    '  --dry-run             Show planned actions without writing files or building',
    '  --skip-bridge         Skip compiling the native hardware bridge',
    '  --dsh-profile <name>  DSH profile for `dsh plugin add` (default: desktop)',
    '  --helper <abs-path>   Native helper output path (macOS pocket-use-mac / Windows pocket-use-win.exe)',
    '  --python <abs-path>   Legacy Windows Python executable path (enables legacy 4-path mode)',
    '  --ffmpeg <abs-path>   Legacy Windows FFmpeg executable path (enables legacy 4-path mode)',
    '  --ble <abs-path>      Legacy Windows PocketUseBLE.exe path (enables legacy 4-path mode)',
    '  -h, --help            Print this help',
  ].join('\n')
}

export function hostConfigPaths(home = homedir(), platform = process.platform, env = process.env) {
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  return {
    antigravity: join(home, '.gemini', 'config', 'plugins', 'pocket-use', 'mcp_config.json'),
    antigravityLegacyMcp: join(home, '.gemini', 'config', 'mcp_config.json'),
    antigravityConsoleState: platform === 'win32'
      ? join(localAppData, 'PocketUse', 'antigravity-console.json')
      : join(home, '.local', 'share', 'pocket-use', 'antigravity-console.json'),
    codex: join(home, '.codex', 'config.toml'),
    'claude-code': join(home, '.claude.json'),
    'claude-desktop': platform === 'win32'
      ? join(appData, 'Claude', 'claude_desktop_config.json')
      : join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    cursor: join(home, '.cursor', 'mcp.json'),
    gemini: join(home, '.gemini', 'settings.json'),
    dshDir: join(home, '.dsh'),
    dshApp: platform === 'win32'
      ? join(localAppData, 'Programs', 'DeepSeek Harness')
      : '/Applications/DeepSeek Harness.app',
  }
}

export function detectInstalledHosts(opts = {}) {
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const exists = opts.exists ?? existsSync
  const hasCli = opts.hasCli ?? commandExists
  const paths = hostConfigPaths(home, platform, env)
  const detected = []

  if (exists(paths.dshDir) || exists(paths.dshApp) || hasCli('dsh')) detected.push('dsh')
  if (exists(join(home, '.gemini', 'config')) || exists(join(home, '.gemini', 'antigravity'))) detected.push('antigravity')
  if (exists(dirname(paths.codex)) || hasCli('codex')) detected.push('codex')
  if (exists(paths['claude-code']) || exists(join(home, '.claude')) || hasCli('claude')) detected.push('claude-code')
  if (exists(dirname(paths['claude-desktop']))) detected.push('claude-desktop')
  if (exists(dirname(paths.cursor))) detected.push('cursor')
  if (exists(paths.gemini) || hasCli('gemini')) detected.push('gemini')

  return detected
}

export function resolveTargets(requested, detect = detectInstalledHosts) {
  const out = new Set()
  for (const item of requested) {
    if (item === 'build') continue
    if (item === 'all') {
      for (const t of ALL_TARGETS) out.add(t)
    } else if (item === 'auto') {
      for (const t of detect()) out.add(t)
    } else {
      out.add(item)
    }
  }
  return [...out]
}

export function buildMcpEntry(target, { mcpScript, helperPath, windowsPathsFile, consoleStateFile, platform = process.platform, nodeBin }) {
  const args = [mcpScript]
  if (platform === 'darwin' && helperPath) {
    args.push('--helper', helperPath)
  } else if (platform === 'win32') {
    if (helperPath) args.push('--helper', helperPath)
    else if (windowsPathsFile) args.push('--windows-paths', windowsPathsFile)
  }
  if (consoleStateFile) {
    args.push('--console-state-file', consoleStateFile)
  }
  // Desktop hosts may launch without the shell's PATH.
  if (target === 'codex') args.push('--codex-sidebar')
  const entry = { command: nodeBin ?? (target === 'codex' ? process.execPath : 'node'), args }
  if (target === 'claude-code' || target === 'gemini') {
    return { type: 'stdio', ...entry }
  }
  return entry
}

export function buildAntigravityPluginManifest(version = '0.1.0') {
  return JSON.stringify({
    name: 'pocket-use',
    displayName: 'PocketUse',
    version,
    description: 'Wireless Pocket camera vision, audio, ActiveTrack 6.0, and 3-axis gimbal perception & control MCP plugin with side-pane console.',
    repository: 'https://github.com/raydiodroid/pocket-use',
    suggestedPrompts: [
      'Open the PocketUse console and connect my Pocket 3',
      'Look through Pocket 3 and describe what is in front of the camera',
      'Turn Pocket 3 to face me and enable ActiveTrack subject tracking',
    ],
  }, null, 2) + '\n'
}

export function buildAntigravitySidecarFiles({ consoleStateFile }) {
  const sidecarJson = JSON.stringify({
    command: 'node',
    args: ['main.mjs'],
    env: {
      POCKET_USE_CONSOLE_STATE_FILE: consoleStateFile,
    },
    restart_policy: 'always',
    display_name: 'PocketUse',
    description: 'Live Pocket 3 viewfinder, ActiveTrack 6.0, 360° gimbal control, and privacy pause console.',
    has_web_ui: true,
    ui_config: {
      display_name: 'PocketUse',
      views: [
        {
          path: '/',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
          title: 'PocketUse',
        },
      ],
    },
  }, null, 2) + '\n'

  const packageJson = JSON.stringify({
    name: 'pocket_use_console',
    version: '0.1.0',
    type: 'module',
    description: 'PocketUse side-pane console bridge for Antigravity',
  }, null, 2) + '\n'

  const mainMjs = `import { readFileSync } from 'node:fs'
import { SidecarApp, Response } from 'sidecar_sdk'

const STATE_FILE = process.env.POCKET_USE_CONSOLE_STATE_FILE || ''

function validConsoleUrl(u) {
  if (typeof u !== 'string') return false
  try {
    const p = new URL(u)
    return p.protocol === 'http:' && p.hostname === '127.0.0.1' && Boolean(p.port) &&
      !p.search && !p.hash && /^\\/p\\/[a-f0-9]{16,128}\\/$/.test(p.pathname)
  } catch { return false }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (err) { return err && err.code === 'EPERM' }
}

function liveConsoleUrl() {
  if (!STATE_FILE) return null
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    if (!raw || !validConsoleUrl(raw.url)) return null
    if (!isAlive(raw.pid)) return null
    return raw.url
  } catch {
    return null
  }
}

const WAIT_HTML = \`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="2">
  <title>PocketUse</title>
  <script src="/preload.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; background: #141416; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #38bdf8; box-shadow: 0 0 12px #38bdf8; }
    h2 { font-size: 15px; font-weight: 600; color: #f8fafc; }
    p { font-size: 12.5px; color: #94a3b8; max-width: 300px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="dot"></div>
  <h2>PocketUse 控制台准备中</h2>
  <p>正在等待 PocketUse MCP 服务启动。如尚未激活，请在对话中调用 pocket_status 或 pocket_console。</p>
</body>
</html>\`

// External same-origin script (/sidecar-shim.js) — zero inline scripts so strict script-src 'self' CSP passes.
const SHIM_JS = \`(() => {
  const nativeFetch = window.fetch.bind(window)
  let inSidecarFetch = false
  function isDirect(init) {
    const h = init && init.headers
    if (!h) return false
    if (h instanceof Headers) return h.has('x-pocket-use-direct') || h.has('x-sidecar-token') || h.has('authorization')
    for (const k of Object.keys(h)) {
      const lk = k.toLowerCase()
      if (lk === 'x-pocket-use-direct' || lk === 'x-sidecar-token' || lk === 'authorization') return true
    }
    return false
  }
  function sidecarFetch(url, init) {
    const method = (init && init.method ? String(init.method) : 'GET').toUpperCase()
    const normalized = url.startsWith('/') ? url : '/' + url
    const sf = !inSidecarFetch && !isDirect(init) && window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch.bind(window.sidecar)
      : null
    if (!sf) return nativeFetch(normalized, init)
    const headers = {}
    if (init && init.headers) {
      const src = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers
      for (const [k, v] of Object.entries(src)) headers[k] = v
    }
    headers['X-Pocket-Use-Direct'] = '1'
    const cleanInit = { method, headers }
    if (init && init.body !== undefined) cleanInit.body = init.body
    if (init && init.cache) cleanInit.cache = init.cache
    inSidecarFetch = true
    let promise
    try {
      promise = sf(normalized, cleanInit)
    } finally {
      inSidecarFetch = false
    }
    if (method === 'GET') {
      return Promise.resolve(promise).catch(() => nativeFetch(normalized, init))
    }
    return promise
  }
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '')
    if (!inSidecarFetch && !isDirect(init) && (url.startsWith('api/') || url.startsWith('/api/'))) {
      return sidecarFetch(url, init)
    }
    return nativeFetch(input, init)
  }
  const NativeES = window.EventSource
  class PollingEventSource {
    constructor(url) {
      if (url !== 'api/events' && url !== '/api/events') return new NativeES(url)
      this._listeners = new Map()
      this._closed = false
      this._lastSig = ''
      this.onerror = null
      this._poll()
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set())
      this._listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn) }
    close() { this._closed = true; clearTimeout(this._timer) }
    async _poll() {
      if (this._closed) return
      let nextDelay = 450
      try {
        const res = await sidecarFetch('/api/state', {
          method: 'GET',
          cache: 'no-store',
          headers: { 'X-Sidecar-Background-Poll': '1' },
        })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const text = await res.text()
        let parsed
        try { parsed = JSON.parse(text) } catch {}
        if (parsed) {
          const sig = parsed.epoch + ':' + parsed.revision + ':' + parsed.previewVersion + ':' + parsed.previewGeneration
          if (sig !== this._lastSig) {
            this._lastSig = sig
            const ev = new MessageEvent('view', { data: text })
            for (const fn of this._listeners.get('view') || []) {
              try { fn(ev) } catch {}
            }
          }
          // USB Webcam and camera-AP sessions report rtmp=stopped while still delivering preview frames.
          if (parsed.hasPreview && parsed.view?.previewVisible !== false && !parsed.view?.privacyPaused && !document.hidden) {
            nextDelay = 100
          }
        }
      } catch {
        if (this._lastSig && typeof this.onerror === 'function') {
          try { this.onerror(new Event('error')) } catch {}
        }
        this._lastSig = ''
        nextDelay = 1200
      }
      if (!this._closed) this._timer = setTimeout(() => this._poll(), nextDelay)
    }
  }
  window.EventSource = PollingEventSource
})()
\`

const FORWARD_HEADERS = [
  'x-pocket-use-preview-version',
  'x-pocket-use-preview-epoch',
  'x-pocket-use-preview-generation',
  'x-pocket-use-wifi-security',
  'x-pocket-use-wifi-current-hidden',
  'x-pocket-use-keychain-available',
  'x-pocket-use-auto-wifi-available',
]

const recentHits = []
function noteHit(method, route, status) {
  recentHits.push({ at: new Date().toISOString(), method, route, status })
  if (recentHits.length > 30) recentHits.shift()
}

async function proxyUpstream(method, relPath, queryObj, bodyObj) {
  const base = liveConsoleUrl()
  if (!base) {
    noteHit(method, relPath, 503)
    return new Response(JSON.stringify({ message: 'PocketUse MCP console unavailable.' }), { status: 503, contentType: 'application/json' })
  }
  const target = new URL(relPath, base)
  if (method === 'GET' && queryObj && typeof queryObj === 'object') {
    for (const [k, v] of Object.entries(queryObj)) {
      if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v))
    }
  }
  const headers = {
    Origin: target.origin,
    'Sec-Fetch-Site': 'same-origin',
  }
  let body
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json'
    headers['X-Pocket-Use-Action'] = '1'
    const clean = bodyObj && typeof bodyObj === 'object' ? { ...bodyObj } : {}
    delete clean.conversationId
    body = JSON.stringify(clean)
  }
  try {
    const res = await fetch(target.href, { method, headers, body, signal: AbortSignal.timeout(240000) })
    const outHeaders = { 'Cache-Control': 'no-store' }
    for (const h of FORWARD_HEADERS) {
      const val = res.headers.get(h)
      if (val !== null) outHeaders[h] = val
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream'
    const buf = Buffer.from(await res.arrayBuffer())
    noteHit(method, relPath, res.status)
    return new Response(buf, { status: res.status, contentType, headers: outHeaders })
  } catch {
    noteHit(method, relPath, 503)
    return new Response(JSON.stringify({ message: 'Upstream PocketUse console unreachable.' }), { status: 503, contentType: 'application/json' })
  }
}

const app = new SidecarApp()

app.page('/', async () => {
  const base = liveConsoleUrl()
  if (!base) { noteHit('GET', '/', 503); return WAIT_HTML }
  try {
    const res = await fetch(base, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) { noteHit('GET', '/', res.status); return WAIT_HTML }
    let html = await res.text()
    html = html
      .replace('href="panel.css"', 'href="/panel.css"')
      .replace('<script type="module" src="panel.mjs"></script>', '<script defer src="/panel.mjs"></script>')
    const tags = '<script src="/preload.js"></script>\\n  <script src="/sidecar-shim.js"></script>'
    noteHit('GET', '/', 200)
    return html.includes('<head>')
      ? html.replace('<head>', '<head>\\n  ' + tags)
      : tags + html
  } catch {
    noteHit('GET', '/', 503)
    return WAIT_HTML
  }
})

app.api('/sidecar-shim.js', () => {
  noteHit('GET', 'sidecar-shim.js', 200)
  return new Response(SHIM_JS, { contentType: 'text/javascript; charset=utf-8', headers: { 'Cache-Control': 'no-store' } })
}, 'GET')
app.api('/api/sidecar-debug', () => ({ ready: Boolean(liveConsoleUrl()), hits: recentHits }), 'GET')

for (const [route, rel] of [
  ['/panel.css', 'panel.css'],
  ['/panel.mjs', 'panel.mjs'],
  ['/api/state', 'api/state'],
  ['/api/preview', 'api/preview'],
  ['/api/card', 'api/card'],
  ['/api/expression', 'api/expression'],
  ['/api/interfaces', 'api/interfaces'],
  ['/api/wifi-networks', 'api/wifi-networks'],
  ['/api/diagnostics', 'api/diagnostics'],
  ['/api/local-stream', 'api/local-stream'],
  ['/api/debug-access', 'api/debug-access'],
  ['/api/saved-wifi', 'api/saved-wifi'],
]) {
  app.api(route, (data) => proxyUpstream('GET', rel, data, null), 'GET')
}

// Signal panel.mjs to use per-frame GET /api/preview?v=... cleanly instead of long-lived multipart stream.
app.api('/api/preview-stream', () => new Response('Use /api/preview', { status: 501, contentType: 'text/plain' }), 'GET')

for (const [route, rel] of [
  ['/api/action', 'api/action'],
  ['/api/scan', 'api/scan'],
  ['/api/connect', 'api/connect'],
  ['/api/reconnect', 'api/reconnect'],
  ['/api/auto-recover', 'api/auto-recover'],
  ['/api/stop', 'api/stop'],
  ['/api/device-control', 'api/device-control'],
  ['/api/local-stream', 'api/local-stream'],
  ['/api/debug-access', 'api/debug-access'],
  ['/api/saved-wifi', 'api/saved-wifi'],
  ['/api/diagnostics/clear', 'api/diagnostics/clear'],
]) {
  app.api(route, (data) => proxyUpstream('POST', rel, null, data), 'POST')
}

app.run()
`
  return { sidecarJson, packageJson, mainMjs }
}

export function mergeMcpJson(rawText, serverName, entry) {
  let doc = {}
  if (rawText && rawText.trim().length > 0) {
    doc = JSON.parse(rawText)
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('Existing MCP config root must be a JSON object')
    }
  }
  const servers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
    ? { ...doc.mcpServers }
    : {}
  if (serverName === 'pocket-use') delete servers.openpocket
  servers[serverName] = entry
  return JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n'
}

// Walk complete statements so multiline arguments and table-like text in a
// prompt cannot misdirect an edit. Leave all unmanaged TOML bytes untouched.
function* tomlStatements(source) {
  let start = 0, end = 0, equals = -1, depth = 0, quote = ''
  for (let i = 0; i <= source.length; i++) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\' && quote[0] === '"') i++
      else if (source.startsWith(quote, i)) {
        i += quote.length - 1
        if (quote.length === 3) while (source[i + 1] === ch) i++
        quote = ''
        end = i + 1
      }
      continue
    }
    if (ch === '#') {
      const newline = source.indexOf('\n', i)
      i = newline < 0 ? source.length : newline
    }
    if (i === source.length || source[i] === '\n') {
      if (depth) continue
      if (end > start) {
        const key = source.slice(start, equals < 0 ? end : equals).trim()
        const path = [...key.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g)].map(([part]) =>
          part.startsWith('"') ? JSON.parse(part) : part.startsWith("'") ? part.slice(1, -1) : part)
        yield { key, path, start, equals, end, next: Math.min(i + 1, source.length) }
      }
      start = i + 1
      equals = -1
    } else if (ch === '"' || ch === "'") {
      quote = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
      i += quote.length - 1
    } else if (!/\s/.test(ch)) {
      if (ch === '[' || ch === '{') depth++
      if (ch === ']' || ch === '}') depth--
      if (ch === '=' && equals < 0) equals = i
      end = i + 1
    }
  }
  if (quote || depth) throw new Error('Incomplete Codex TOML config. Check the file before registering PocketUse.')
}

function migrateLegacyCodexToml(source, serverName, legacyName = 'openpocket') {
  if (serverName !== 'pocket-use' || !source) return source
  const stmts = [...tomlStatements(source)]
  let section = []
  let hasTarget = false
  let legacyHeaders = 0
  let legacySubtables = 0
  let legacySafe = true
  const headerEdits = []
  const legacySpans = []
  for (const stmt of stmts) {
    if (stmt.equals < 0) {
      section = stmt.path
      if (section[0] === 'mcp_servers' && section[1] === serverName) hasTarget = true
      if (section[0] === 'mcp_servers' && section[1] === legacyName) {
        if (stmt.key.startsWith('[[')) { legacySafe = false; break }
        if (section.length === 2) legacyHeaders++
        else legacySubtables++
        const slice = source.slice(stmt.start, stmt.end)
        const parts = [...slice.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g)]
        if (parts.length < 2) { legacySafe = false; break }
        const seg = parts[1]
        const rawSeg = seg[0]
        const replacement = rawSeg.startsWith('"') ? JSON.stringify(serverName)
          : rawSeg.startsWith("'") ? `'${serverName}'`
          : serverName
        headerEdits.push({ start: stmt.start + seg.index, end: stmt.start + seg.index + rawSeg.length, text: replacement })
        legacySpans.push({ start: stmt.start, next: stmt.next })
      }
      continue
    }
    const full = [...section, ...stmt.path]
    if (full[0] === 'mcp_servers' && full[1] === serverName) hasTarget = true
    if (full[0] === 'mcp_servers' && full[1] === legacyName) {
      if (section.length < 2) { legacySafe = false; break }
      if (full.length === 3 && (full[2] === 'url' || full[2] === 'bearer_token_env_var')) {
        legacySafe = false
        break
      }
      legacySpans.push({ start: stmt.start, next: stmt.next })
    }
  }
  if (!legacySafe || legacyHeaders !== 1) return source
  if (!hasTarget) {
    let out = source
    for (const edit of headerEdits.reverse()) {
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
    }
    return out
  }
  if (legacySubtables === 0) {
    let out = source
    for (const span of legacySpans.reverse()) {
      out = out.slice(0, span.start) + out.slice(span.next)
    }
    return out
  }
  return source
}

export function mergeCodexToml(rawText, serverName, entry) {
  const source = migrateLegacyCodexToml(rawText ?? '', serverName)
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const values = new Map([
    ['command', JSON.stringify(entry.command)],
    ['args', '[' + entry.args.map(a => JSON.stringify(a)).join(', ') + ']'],
  ])
  let section = [], insertAt
  const edits = []
  for (const { key, path, equals, end, next } of tomlStatements(source)) {
    if (equals < 0) {
      section = path
      if (section.length === 2 && section[0] === 'mcp_servers' && section[1] === serverName) {
        if (insertAt !== undefined || key.startsWith('[[')) throw new Error('Ambiguous Codex MCP server registration.')
        insertAt = next
      }
      continue
    }
    const full = [...section, ...path]
    if (full[0] !== 'mcp_servers' || (full.length > 1 && full[1] !== serverName)) continue
    if (section.length < 2) throw new Error(`Use a separate [mcp_servers.${serverName}] table before running the installer.`)
    if (full.length !== 3) continue
    const field = full[2]
    if (field === 'url' || field === 'bearer_token_env_var') throw new Error('Refusing to overwrite a remote Codex MCP server.')
    if (field !== 'command' && field !== 'args') continue
    if (!values.has(field)) throw new Error('Duplicate Codex MCP launch setting.')
    const valueStart = equals + 1 + source.slice(equals + 1, end).search(/\S/)
    if (valueStart <= equals) throw new Error('Empty Codex MCP launch setting.')
    edits.push({ start: valueStart, end, text: values.get(field) })
    values.delete(field)
  }
  let result = source
  for (const { start, end, text } of edits.reverse()) result = result.slice(0, start) + text + result.slice(end)
  const missing = [...values].map(([name, value]) => name + ' = ' + value + newline).join('')
  if (insertAt === undefined) {
    if (result && !result.endsWith('\n')) result += newline
    if (result && !/\n\r?\n$/.test(result)) result += newline
    return result + '[mcp_servers.' + serverName + ']' + newline + missing
  }
  if (!missing) return result
  const prefix = result.slice(0, insertAt)
  return prefix + (prefix.endsWith('\n') ? '' : newline) + missing + result.slice(insertAt)
}

function writeAtomic(filePath, content, mode) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.pocket-use.${process.pid}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode, flag: 'wx' })
    if (mode !== undefined && process.platform !== 'win32') chmodSync(tmp, mode)
    renameSync(tmp, filePath)
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmp) } catch {}
    }
    throw err
  }
}

export function commandExists(name, platform = process.platform) {
  const probe = platform === 'win32' ? 'where' : 'which'
  const res = spawnSync(probe, [name], { stdio: 'ignore', windowsHide: true })
  return res.status === 0
}

function resolveCommandPath(candidates, platform = process.platform) {
  const probe = platform === 'win32' ? 'where' : 'which'
  for (const name of candidates) {
    const res = spawnSync(probe, [name], { encoding: 'utf8', windowsHide: true })
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
      if (first) return first
    }
  }
  return undefined
}

function defaultWindowsPaths(home = homedir(), env = process.env) {
  const base = join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'PocketUse')
  return {
    base,
    nativeHelper: join(base, 'bin', 'pocket-use-win.exe'),
    ble: join(base, 'bin', 'PocketUseBLE.exe'),
    pathsJson: join(base, 'windows-paths.json'),
  }
}

function buildWindowsUnifiedHelper(repoRoot, targetExe) {
  mkdirSync(dirname(targetExe), { recursive: true })
  const buildCmd = join(repoRoot, 'bridges', 'windows', 'build-win-helper.cmd')
  if (!existsSync(buildCmd)) {
    throw new Error(`Missing Windows native build script: ${buildCmd}`)
  }
  execFileSync('cmd.exe', ['/d', '/c', buildCmd, targetExe], {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: true,
  })
  return targetExe
}

function buildWindowsBle(repoRoot, targetBle) {
  mkdirSync(dirname(targetBle), { recursive: true })
  const source = join(repoRoot, 'bridges', 'windows', 'ble.cpp')
  const tempObj = join(tmpdir(), `pocket-use-ble-${process.pid}.obj`)
  const clArgs = ['/nologo', '/std:c++17', '/EHsc', '/utf-8', '/W4', source, `/Fo:${tempObj}`, `/Fe:${targetBle}`, 'windowsapp.lib']
  try {
    if (commandExists('cl', 'win32')) {
      execFileSync('cl', clArgs, { cwd: repoRoot, stdio: 'inherit', windowsHide: true })
      return targetBle
    }
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
    if (existsSync(vswhere)) {
      const installPath = execFileSync(vswhere, [
        '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-property', 'installationPath',
      ], { encoding: 'utf8', windowsHide: true }).trim()
      if (installPath) {
        const vcvars = join(installPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
        if (existsSync(vcvars)) {
          const tempCmd = join(tmpdir(), `pocket-use-build-ble-${process.pid}.cmd`)
          const script = [
            '@echo off',
            `call "${vcvars}" >nul || exit /b 1`,
            `cl /nologo /std:c++17 /EHsc /utf-8 /W4 "${source}" "/Fo:${tempObj}" "/Fe:${targetBle}" windowsapp.lib`,
          ].join('\r\n') + '\r\n'
          try {
            writeFileSync(tempCmd, script, 'utf8')
            execFileSync('cmd.exe', ['/d', '/c', tempCmd], { cwd: repoRoot, stdio: 'inherit', windowsHide: true })
            return targetBle
          } finally {
            try { unlinkSync(tempCmd) } catch {}
          }
        }
      }
    }
  } finally {
    try { unlinkSync(tempObj) } catch {}
  }
  throw new Error('Could not find cl.exe or Visual Studio C++ x64 Build Tools to compile bridges/windows/ble.cpp. Run from a VS x64 Native Tools prompt or pass --ble <path>.')
}

function setupWindowsBridge(repoRoot, opts, home = homedir(), env = process.env) {
  const winDefaults = defaultWindowsPaths(home, env)
  const useLegacy = Boolean(opts.python || opts.ffmpeg || opts.ble)
  if (!useLegacy) {
    const helper = opts.helper || winDefaults.nativeHelper
    if (!opts.dryRun && !opts.skipBridge) {
      buildWindowsUnifiedHelper(repoRoot, helper)
    }
    return { mode: 'unified', helper, missing: [] }
  }

  const worker = join(repoRoot, 'bridges', 'windows', 'worker.py')
  const python = opts.python || resolveCommandPath(['python', 'python3'], 'win32')
  const ffmpeg = opts.ffmpeg || resolveCommandPath(['ffmpeg'], 'win32')
  let ble = opts.ble
  if (!ble) {
    const repoBle = join(repoRoot, 'PocketUseBLE.exe')
    if (existsSync(winDefaults.ble)) ble = winDefaults.ble
    else if (existsSync(repoBle)) ble = repoBle
    else ble = winDefaults.ble
  }

  if (!opts.dryRun && !opts.skipBridge && !existsSync(ble)) {
    buildWindowsBle(repoRoot, ble)
  }

  const paths = { python, worker, ble, ffmpeg }
  const missing = Object.entries(paths).filter(([, v]) => !v).map(([k]) => k)
  if (!opts.dryRun && missing.length === 0) {
    writeAtomic(winDefaults.pathsJson, JSON.stringify(paths, null, 2) + '\n')
  }
  return { mode: 'legacy', paths, missing, pathsJson: winDefaults.pathsJson }
}

function selectReleaseDir(repoRoot) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'dsh-pocket-use', 'package.json'), 'utf8'))
  const baseOut = join(repoRoot, 'outputs', 'release')
  const releaseJson = join(baseOut, 'release.json')
  const releaseJs = join(repoRoot, 'dsh-pocket-use', 'lib', 'release.js')
  const match = existsSync(releaseJs)
    ? readFileSync(releaseJs, 'utf8').match(/buildId\s*=\s*"([a-f0-9]{20})"/)
    : null
  const buildId = match?.[1]
  if (existsSync(releaseJson) && buildId) {
    try {
      const existing = JSON.parse(readFileSync(releaseJson, 'utf8'))
      if (existing.buildId && existing.buildId !== buildId) {
        return { version: pkg.version, outDir: join(repoRoot, 'outputs', `release-${buildId.slice(0, 8)}`) }
      }
    } catch {
      return { version: pkg.version, outDir: join(repoRoot, 'outputs', `release-${buildId.slice(0, 8)}`) }
    }
  }
  return { version: pkg.version, outDir: baseOut }
}

export function applyMcpTarget(target, configPath, entry, { dryRun = false, version = '0.1.0', legacyAntigravityMcp, consoleStateFile } = {}) {
  if (dryRun) {
    return { target, configPath, entry, dryRun: true }
  }
  const file = lstatSync(configPath, { throwIfNoEntry: false })
  if (target === 'codex' && file && !file.isFile()) {
    throw new Error('Refusing to replace a symlink or special file for Codex config.')
  }
  const existing = file ? readFileSync(configPath, 'utf8') : ''
  const next = target === 'codex'
    ? mergeCodexToml(existing, 'pocket-use', entry)
    : mergeMcpJson(existing, 'pocket-use', entry)
  if (target === 'antigravity') {
    const pluginDir = dirname(configPath)
    writeAtomic(join(pluginDir, 'plugin.json'), buildAntigravityPluginManifest(version))
    if (consoleStateFile) {
      const sidecarDir = join(pluginDir, 'sidecars', 'console')
      const files = buildAntigravitySidecarFiles({ nodeBin: entry.command, consoleStateFile })
      writeAtomic(join(sidecarDir, 'sidecar.json'), files.sidecarJson)
      writeAtomic(join(sidecarDir, 'package.json'), files.packageJson)
      writeAtomic(join(sidecarDir, 'main.mjs'), files.mainMjs)
    }
    const legacyPluginDir = join(dirname(pluginDir), 'openpocket')
    if (legacyPluginDir !== pluginDir) {
      const legacyStat = lstatSync(legacyPluginDir, { throwIfNoEntry: false })
      if (legacyStat?.isDirectory() && (
        existsSync(join(legacyPluginDir, 'plugin.json')) ||
        existsSync(join(legacyPluginDir, 'mcp_config.json'))
      )) {
        rmSync(legacyPluginDir, { recursive: true, force: true })
      }
    }
    if (legacyAntigravityMcp && existsSync(legacyAntigravityMcp)) {
      try {
        const raw = readFileSync(legacyAntigravityMcp, 'utf8')
        if (raw.trim()) {
          const parsed = JSON.parse(raw)
          if (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers) &&
              (Object.hasOwn(parsed.mcpServers, 'openpocket') || Object.hasOwn(parsed.mcpServers, 'pocket-use'))) {
            const rest = { ...parsed.mcpServers }
            delete rest.openpocket
            delete rest['pocket-use']
            const nextLegacy = Object.keys(rest).length > 0
              ? { ...parsed, mcpServers: rest }
              : Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'mcpServers'))
            writeAtomic(legacyAntigravityMcp, JSON.stringify(nextLegacy, null, 2) + '\n')
          }
        }
      } catch {
        // Leave malformed user config untouched.
      }
    }
  }
  if (existing !== next) writeAtomic(configPath, next, target === 'codex' ? (file?.mode ?? 0o600) & 0o777 : undefined)
  return { target, configPath, entry, dryRun: false }
}

export function runInstall(argv, deps = {}) {
  const opts = parseArgs(argv)
  const log = deps.log ?? (line => process.stdout.write(line + '\n'))
  if (opts.help) {
    log(usageText())
    return { help: true }
  }

  const repoRoot = deps.repoRoot ?? REPO_ROOT
  const platform = deps.platform ?? process.platform
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  const mcpScript = join(repoRoot, 'dsh-pocket-use', 'bin', 'pocket-use-mcp.mjs')
  const targets = resolveTargets(opts.targets, () => detectInstalledHosts({ home, platform, env }))
  const paths = hostConfigPaths(home, platform, env)

  // 1. Build ESM bundle
  if (opts.dryRun) {
    log(`[dry-run] build core: node ${join(repoRoot, 'dsh-pocket-use', 'build.mjs')}`)
  } else {
    execFileSync(process.execPath, [join(repoRoot, 'dsh-pocket-use', 'build.mjs')], {
      cwd: join(repoRoot, 'dsh-pocket-use'),
      stdio: 'inherit',
      windowsHide: true,
    })
  }

  // 2. Build platform native bridge
  let windowsBridge
  if (platform === 'darwin' && !opts.skipBridge) {
    const helper = opts.helper || join(home, '.local', 'share', 'pocket-use', 'bin', 'pocket-use-mac')
    if (opts.dryRun) {
      log(`[dry-run] build macOS bridge: sh bridges/apple/macos/build-mac-helper.sh --build-only -> ${helper}`)
    } else {
      execFileSync('sh', [join(repoRoot, 'bridges', 'apple', 'macos', 'build-mac-helper.sh'), '--build-only'], {
        cwd: repoRoot,
        env: { ...env, POCKET_USE_HELPER: helper },
        stdio: 'inherit',
      })
    }
  } else if (platform === 'win32') {
    windowsBridge = setupWindowsBridge(repoRoot, opts, home, env)
    if (windowsBridge.mode === 'unified') {
      if (opts.dryRun) {
        log(`[dry-run] build Windows native bridge: bridges/windows/build-win-helper.cmd -> ${windowsBridge.helper}`)
      } else if (!opts.skipBridge) {
        log(`Built Windows native helper: ${windowsBridge.helper}`)
      }
    } else if (opts.dryRun) {
      log(`[dry-run] windows legacy bridge paths -> ${windowsBridge.pathsJson}`)
    } else if (windowsBridge.missing.length > 0) {
      log(`Note: missing Windows tools on PATH: ${windowsBridge.missing.join(', ')} (pass --python/--ffmpeg/--ble)`)
    } else {
      log(`Wrote Windows legacy bridge config: ${windowsBridge.pathsJson}`)
    }
  }

  if (targets.length === 0) {
    if (opts.targets.includes('auto')) {
      log('No supported AI host installations detected. Specify --target explicitly (e.g. --target antigravity).')
    } else {
      log('Core and native bridge ready. Pass --target <host> (or --target auto) to register with an AI host.')
    }
    return { targets: [], results: [] }
  }

  // 3. Register each requested target
  const results = []
  const windowsPathsFile = platform === 'win32' && windowsBridge?.mode === 'legacy' && windowsBridge?.missing.length === 0
    ? windowsBridge.pathsJson
    : undefined

  for (const target of targets) {
    if (target === 'dsh') {
      const { version, outDir } = selectReleaseDir(repoRoot)
      const tgz = join(outDir, `dsh-pocket-use-${version}.tgz`)
      const pyBin = platform === 'win32'
        ? (opts.python || resolveCommandPath(['python', 'python3'], 'win32'))
        : 'python3'
      if (opts.dryRun) {
        if (pyBin) {
          log(`[dry-run] package DSH plugin: ${pyBin} -B scripts/package_pocket_use.py ${outDir}`)
        } else {
          log(`[dry-run] package DSH plugin: npm pack --pack-destination ${outDir}`)
        }
        log(`[dry-run] install into DSH (${opts.dshProfile}): dsh plugin --profile ${opts.dshProfile} add ${tgz}`)
        results.push({ target: 'dsh', tgz, dryRun: true })
        continue
      }
      if (pyBin) {
        execFileSync(pyBin, ['-B', join(repoRoot, 'scripts', 'package_pocket_use.py'), outDir], {
          cwd: repoRoot,
          stdio: 'inherit',
          windowsHide: true,
        })
      } else {
        mkdirSync(outDir, { recursive: true })
        execFileSync(platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--pack-destination', outDir], {
          cwd: join(repoRoot, 'dsh-pocket-use'),
          stdio: 'inherit',
          windowsHide: true,
        })
      }
      const dshBin = resolveCommandPath(platform === 'win32' ? ['dsh.exe', 'dsh.cmd', 'dsh'] : ['dsh'], platform)
      if (dshBin) {
        if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(dshBin)) {
          execFileSync('cmd.exe', ['/d', '/s', '/c', `""${dshBin}" plugin --profile ${opts.dshProfile} add "${tgz}""`], {
            cwd: repoRoot,
            stdio: 'inherit',
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        } else {
          execFileSync(dshBin, ['plugin', '--profile', opts.dshProfile, 'add', tgz], {
            cwd: repoRoot,
            stdio: 'inherit',
            windowsHide: true,
          })
        }
        log(`Installed DSH plugin (${opts.dshProfile}): ${tgz}`)
      } else {
        log(`Built DSH plugin archive: ${tgz}`)
        log(`Import in DSH Desktop: Settings -> Plugins -> Add Plugin -> Install Third-Party Plugin -> ${tgz}`)
        log(`Or via CLI: dsh plugin --profile ${opts.dshProfile} add ${tgz}`)
      }
      if (platform === 'win32' && windowsBridge) {
        if (windowsBridge.mode === 'unified') {
          log(`Windows native helper ready (auto-discovered by DSH/MCP): ${windowsBridge.helper}`)
        } else {
          const p = windowsBridge.paths
          log('Windows DSH plugin config (legacy windowsPaths):')
          log('  windowsPaths:')
          log(`    python: '${(p.python || 'C:/Python312/python.exe').replace(/\\/g, '/')}'`)
          log(`    worker: '${p.worker.replace(/\\/g, '/')}'`)
          log(`    ble: '${p.ble.replace(/\\/g, '/')}'`)
          log(`    ffmpeg: '${(p.ffmpeg || 'C:/Tools/ffmpeg/bin/ffmpeg.exe').replace(/\\/g, '/')}'`)
        }
      }
      results.push({ target: 'dsh', tgz, dryRun: false })
      continue
    }

    const pkgVersion = JSON.parse(readFileSync(join(repoRoot, 'dsh-pocket-use', 'package.json'), 'utf8')).version
    const nodeBin = platform === 'darwin' && (target === 'antigravity' || target === 'claude-desktop')
      ? (resolveCommandPath(['node'], platform) || process.execPath)
      : undefined
    const consoleStateFile = target === 'antigravity' ? paths.antigravityConsoleState : undefined
    const entry = buildMcpEntry(target, {
      mcpScript,
      helperPath: opts.helper,
      windowsPathsFile,
      consoleStateFile,
      platform,
      nodeBin,
    })
    const configPath = paths[target]
    const result = applyMcpTarget(target, configPath, entry, {
      dryRun: opts.dryRun,
      version: pkgVersion,
      legacyAntigravityMcp: target === 'antigravity' ? paths.antigravityLegacyMcp : undefined,
      consoleStateFile,
    })
    log(`${opts.dryRun ? '[dry-run] ' : ''}registered ${target} -> ${configPath}`)
    results.push(result)
  }

  return { targets, results }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runInstall(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`install error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}
