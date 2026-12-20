#!/usr/bin/env node
/**
 * Cross-platform OpenPocket builder & host installer (macOS / Windows).
 * Zero third-party dependencies — uses Node.js built-ins only.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
      if (!val || !isAbsolute(val)) throw new Error(`Expected absolute path after ${arg}`)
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
    '  --helper <abs-path>   macOS openpocket-mac output path',
    '  --python <abs-path>   Windows Python executable path',
    '  --ffmpeg <abs-path>   Windows FFmpeg executable path',
    '  --ble <abs-path>      Windows OpenPocketBLE.exe path',
    '  -h, --help            Print this help',
  ].join('\n')
}

export function hostConfigPaths(home = homedir(), platform = process.platform, env = process.env) {
  const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  return {
    antigravity: join(home, '.gemini', 'config', 'mcp_config.json'),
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
  if (exists(dirname(paths.antigravity)) || exists(join(home, '.gemini', 'antigravity'))) detected.push('antigravity')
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

export function buildMcpEntry(target, { mcpScript, helperPath, windowsPathsFile, platform = process.platform }) {
  const args = [mcpScript]
  if (platform === 'darwin' && helperPath) {
    args.push('--helper', helperPath)
  } else if (platform === 'win32' && windowsPathsFile) {
    args.push('--windows-paths', windowsPathsFile)
  }
  const entry = { command: 'node', args }
  if (target === 'claude-code' || target === 'gemini') {
    return { type: 'stdio', ...entry }
  }
  return entry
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
  servers[serverName] = entry
  return JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n'
}

export function mergeCodexToml(rawText, serverName, entry) {
  const headerRe = new RegExp(`^\\[mcp_servers\\.(?:${serverName}|"${serverName}")\\]\\s*(?:#.*)?$`)
  const anyHeaderRe = /^\s*\[/
  const block = [
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map(a => JSON.stringify(a)).join(', ')}]`,
  ]
  const source = (rawText ?? '').replace(/\r\n/g, '\n')
  if (!source.trim()) return block.join('\n') + '\n'

  const lines = source.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

  const start = lines.findIndex(line => headerRe.test(line.trim()))
  if (start === -1) {
    const out = [...lines]
    if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('')
    out.push(...block)
    return out.join('\n') + '\n'
  }

  let end = start + 1
  while (end < lines.length && !anyHeaderRe.test(lines[end])) end++
  const trailingBlank = end < lines.length && lines[end - 1]?.trim() === ''
  const replacement = trailingBlank ? [...block, ''] : block
  const out = [...lines.slice(0, start), ...replacement, ...lines.slice(end)]
  return out.join('\n') + '\n'
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.openpocket.${process.pid}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, filePath)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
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
  const base = join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'OpenPocket')
  return {
    base,
    ble: join(base, 'bin', 'OpenPocketBLE.exe'),
    pathsJson: join(base, 'windows-paths.json'),
  }
}

function buildWindowsBle(repoRoot, targetBle) {
  mkdirSync(dirname(targetBle), { recursive: true })
  const source = join(repoRoot, 'bridges', 'windows', 'ble.cpp')
  const tempObj = join(tmpdir(), `openpocket-ble-${process.pid}.obj`)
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
          const tempCmd = join(tmpdir(), `openpocket-build-ble-${process.pid}.cmd`)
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
  const worker = join(repoRoot, 'bridges', 'windows', 'worker.py')
  const python = opts.python || resolveCommandPath(['python', 'python3'], 'win32')
  const ffmpeg = opts.ffmpeg || resolveCommandPath(['ffmpeg'], 'win32')
  let ble = opts.ble
  if (!ble) {
    const repoBle = join(repoRoot, 'OpenPocketBLE.exe')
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
  return { paths, missing, pathsJson: winDefaults.pathsJson }
}

function selectReleaseDir(repoRoot) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'dsh-openpocket', 'package.json'), 'utf8'))
  const baseOut = join(repoRoot, 'outputs', 'release')
  const releaseJson = join(baseOut, 'release.json')
  const releaseJs = join(repoRoot, 'dsh-openpocket', 'lib', 'release.js')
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

export function applyMcpTarget(target, configPath, entry, { dryRun = false } = {}) {
  if (dryRun) {
    return { target, configPath, entry, dryRun: true }
  }
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const next = target === 'codex'
    ? mergeCodexToml(existing, 'openpocket', entry)
    : mergeMcpJson(existing, 'openpocket', entry)
  writeAtomic(configPath, next)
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
  const mcpScript = join(repoRoot, 'dsh-openpocket', 'bin', 'openpocket-mcp.mjs')
  const targets = resolveTargets(opts.targets, () => detectInstalledHosts({ home, platform, env }))
  const paths = hostConfigPaths(home, platform, env)

  // 1. Build ESM bundle
  if (opts.dryRun) {
    log(`[dry-run] build core: node ${join(repoRoot, 'dsh-openpocket', 'build.mjs')}`)
  } else {
    execFileSync(process.execPath, [join(repoRoot, 'dsh-openpocket', 'build.mjs')], {
      cwd: join(repoRoot, 'dsh-openpocket'),
      stdio: 'inherit',
      windowsHide: true,
    })
  }

  // 2. Build platform native bridge
  let windowsBridge
  if (platform === 'darwin' && !opts.skipBridge) {
    const helper = opts.helper || join(home, '.local', 'share', 'openpocket', 'bin', 'openpocket-mac')
    if (opts.dryRun) {
      log(`[dry-run] build macOS bridge: sh bridges/apple/macos/build-mac-helper.sh --build-only -> ${helper}`)
    } else {
      execFileSync('sh', [join(repoRoot, 'bridges', 'apple', 'macos', 'build-mac-helper.sh'), '--build-only'], {
        cwd: repoRoot,
        env: { ...env, OPENPOCKET_HELPER: helper },
        stdio: 'inherit',
      })
    }
  } else if (platform === 'win32') {
    windowsBridge = setupWindowsBridge(repoRoot, opts, home, env)
    if (opts.dryRun) {
      log(`[dry-run] windows bridge paths -> ${windowsBridge.pathsJson}`)
    } else if (windowsBridge.missing.length > 0) {
      log(`Note: missing Windows tools on PATH: ${windowsBridge.missing.join(', ')} (pass --python/--ffmpeg/--ble)`)
    } else {
      log(`Wrote Windows bridge config: ${windowsBridge.pathsJson}`)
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
  const windowsPathsFile = platform === 'win32' && windowsBridge?.missing.length === 0
    ? windowsBridge.pathsJson
    : undefined

  for (const target of targets) {
    if (target === 'dsh') {
      const { version, outDir } = selectReleaseDir(repoRoot)
      const tgz = join(outDir, `dsh-openpocket-${version}.tgz`)
      const pyBin = platform === 'win32' ? (opts.python || 'python') : 'python3'
      if (opts.dryRun) {
        log(`[dry-run] package DSH plugin: ${pyBin} -B scripts/package_openpocket.py ${outDir}`)
        log(`[dry-run] install into DSH (${opts.dshProfile}): dsh plugin --profile ${opts.dshProfile} add ${tgz}`)
        results.push({ target: 'dsh', tgz, dryRun: true })
        continue
      }
      execFileSync(pyBin, ['-B', join(repoRoot, 'scripts', 'package_openpocket.py'), outDir], {
        cwd: repoRoot,
        stdio: 'inherit',
        windowsHide: true,
      })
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
        const p = windowsBridge.paths
        log('Windows DSH plugin config (windowsPaths):')
        log('  windowsPaths:')
        log(`    python: '${(p.python || 'C:/Python312/python.exe').replace(/\\/g, '/')}'`)
        log(`    worker: '${p.worker.replace(/\\/g, '/')}'`)
        log(`    ble: '${p.ble.replace(/\\/g, '/')}'`)
        log(`    ffmpeg: '${(p.ffmpeg || 'C:/Tools/ffmpeg/bin/ffmpeg.exe').replace(/\\/g, '/')}'`)
      }
      results.push({ target: 'dsh', tgz, dryRun: false })
      continue
    }

    const entry = buildMcpEntry(target, {
      mcpScript,
      helperPath: opts.helper,
      windowsPathsFile,
      platform,
    })
    const configPath = paths[target]
    const result = applyMcpTarget(target, configPath, entry, { dryRun: opts.dryRun })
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
