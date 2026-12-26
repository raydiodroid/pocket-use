#!/usr/bin/env node
/**
 * Stage and optionally pack multi-platform npm packages:
 *   - Platform binary subpackages (@<scope>/<prefix>-darwin-arm64, darwin-x64, win32-x64)
 *   - Main plugin package (dsh-pocket-use or --main-name override) with matching optionalDependencies
 *
 * Keeps dsh-pocket-use/package.json untouched (private: true in git) until ready to publish.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BINARY_PACKAGE_PREFIX,
  BINARY_PACKAGE_SCOPE,
  PLATFORM_BINARY_TARGETS,
} from '../dsh-pocket-use/native/binary-resolver.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const REPO_ROOT = resolve(__dirname, '..')
const PLUGIN_DIR = join(REPO_ROOT, 'dsh-pocket-use')

export function parseReleaseArgs(argv) {
  const opts = {
    outDir: join(REPO_ROOT, 'dist', 'npm'),
    binariesDir: undefined,
    mainName: undefined,
    scope: BINARY_PACKAGE_SCOPE,
    prefix: BINARY_PACKAGE_PREFIX,
    pack: false,
    allowMissingBinaries: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { opts.help = true; continue }
    if (arg === '--pack') { opts.pack = true; continue }
    if (arg === '--allow-missing-binaries') { opts.allowMissingBinaries = true; continue }
    if (arg === '--out' || arg === '--binaries') {
      const dir = argv[++i]
      if (!dir || dir.startsWith('-')) throw new Error(`Expected a directory after ${arg}`)
      if (arg === '--out') opts.outDir = resolve(dir)
      else opts.binariesDir = resolve(dir)
      continue
    }
    if (arg === '--main-name') { opts.mainName = argv[++i] || ''; continue }
    if (arg === '--scope') { opts.scope = argv[++i] || ''; continue }
    if (arg === '--prefix') { opts.prefix = argv[++i] || ''; continue }
    throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

function validateBinaryMagic(filePath, targetKey) {
  const bytes = readFileSync(filePath)
  if (bytes.length < 4) throw new Error(`Binary too small: ${filePath}`)
  if (targetKey.startsWith('win32-')) {
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
      throw new Error(`Expected PE executable (MZ header) for ${targetKey}: ${filePath}`)
    }
  } else if (targetKey.startsWith('darwin-')) {
    const magic = bytes.readUInt32BE(0)
    const validMachO = new Set([0xcffaedfe, 0xcefaedfe, 0xfeedfacf, 0xfeedface, 0xcafebabe, 0xbebafeca])
    if (!validMachO.has(magic)) {
      throw new Error(`Expected Mach-O executable for ${targetKey}: ${filePath}`)
    }
  }
  return bytes
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function stageNpmRelease(opts) {
  if (existsSync(opts.outDir) && readdirSync(opts.outDir).length) {
    throw new Error('Use a new or empty output directory for npm staging')
  }
  // Always rebuild ESM first so lib/ matches src/ and lib/release.js fingerprint is current.
  execFileSync(process.execPath, [join(PLUGIN_DIR, 'build.mjs')], {
    cwd: PLUGIN_DIR,
    stdio: 'inherit',
    windowsHide: true,
  })

  const sourceManifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  const version = sourceManifest.version
  const mainName = opts.mainName || sourceManifest.name
  const repoUrl = 'git+https://github.com/raydiodroid/pocket-use.git'
  const homepageUrl = 'https://github.com/raydiodroid/pocket-use#readme'
  const bugsUrl = 'https://github.com/raydiodroid/pocket-use/issues'

  mkdirSync(opts.outDir, { recursive: true })

  const optionalDependencies = {}
  const stagedPackages = []

  // 1. Stage each platform binary subpackage.
  for (const [targetKey, info] of Object.entries(PLATFORM_BINARY_TARGETS)) {
    const pkgName = opts.scope
      ? `${opts.scope}/${opts.prefix}-${targetKey}`
      : `${opts.prefix}-${targetKey}`
    optionalDependencies[pkgName] = version

    const binSource = opts.binariesDir
      ? join(opts.binariesDir, targetKey, info.binaryName)
      : undefined
    const hasBinary = Boolean(binSource && existsSync(binSource))
    if (!hasBinary && !opts.allowMissingBinaries) {
      throw new Error(`Missing prebuilt binary for ${targetKey}: ${binSource ?? '(pass --binaries <dir>)'}`)
    }

    const pkgDir = join(opts.outDir, `pkg-${targetKey}`)
    mkdirSync(join(pkgDir, 'bin'), { recursive: true })
    copyFileSync(join(REPO_ROOT, 'LICENSE'), join(pkgDir, 'LICENSE'))

    const files = ['LICENSE']
    if (hasBinary) {
      validateBinaryMagic(binSource, targetKey)
      const destBin = join(pkgDir, 'bin', info.binaryName)
      copyFileSync(binSource, destBin)
      if (!targetKey.startsWith('win32-')) chmodSync(destBin, 0o755)
      files.push(`bin/${info.binaryName}`)
    }

    const binManifest = {
      name: pkgName,
      version,
      description: `Prebuilt native PocketUse hardware bridge for ${targetKey}`,
      license: sourceManifest.license,
      homepage: homepageUrl,
      bugs: { url: bugsUrl },
      repository: { type: 'git', url: repoUrl },
      os: [info.os],
      cpu: [info.cpu],
      files,
      publishConfig: { access: 'public' },
    }
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(binManifest, null, 2) + '\n', 'utf8')
    stagedPackages.push({ kind: 'binary', targetKey, name: pkgName, dir: pkgDir, hasBinary })
  }

  // 2. Stage the main plugin / MCP package.
  const mainDir = join(opts.outDir, 'pkg-main')
  mkdirSync(mainDir, { recursive: true })
  for (const rel of sourceManifest.files) {
    if (rel === 'package.json') continue
    const src = join(PLUGIN_DIR, rel)
    const dst = join(mainDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    if (rel.startsWith('bin/')) chmodSync(dst, 0o755)
  }

  const mainManifest = {
    ...sourceManifest,
    name: mainName,
    description: 'Wireless Pocket gimbal camera (such as Osmo Pocket 3) vision, audio, ActiveTrack 6.0, and 3-axis gimbal plugin for DeepSeek Harness (DSH) and MCP hosts',
    keywords: [
      'deepseek',
      'deepseek-harness',
      'dsh',
      'dsh-plugin',
      'mcp',
      'pocket-3',
      'osmo-pocket-3',
      'gimbal',
      'camera',
      'embodied-ai',
    ],
    homepage: homepageUrl,
    bugs: { url: bugsUrl },
    repository: { type: 'git', url: repoUrl, directory: 'dsh-pocket-use' },
    engines: { node: '>=22.13.0' },
    peerDependencies: { '@deepseek-ai/cordis': '*' },
    peerDependenciesMeta: { '@deepseek-ai/cordis': { optional: true } },
    optionalDependencies,
    publishConfig: { access: 'public' },
  }
  delete mainManifest.private
  if (mainManifest.scripts) {
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
      delete mainManifest.scripts[hook]
    }
  }

  writeFileSync(join(mainDir, 'package.json'), JSON.stringify(mainManifest, null, 2) + '\n', 'utf8')
  stagedPackages.push({ kind: 'main', targetKey: 'main', name: mainName, dir: mainDir, hasBinary: true })

  // 3. Optionally pack all staged packages offline and emit SHA256SUMS.
  const tarballs = []
  if (opts.pack) {
    const tgzOut = join(opts.outDir, 'tarballs')
    const cacheDir = join(opts.outDir, '.npm-cache')
    const emptyNpmrc = join(opts.outDir, '.empty.npmrc')
    mkdirSync(tgzOut, { recursive: true })
    writeFileSync(emptyNpmrc, '', 'utf8')
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    for (const pkg of stagedPackages) {
      if (pkg.kind === 'binary' && !pkg.hasBinary) continue
      const out = execFileSync(npmCmd, [
        'pack', '--offline', '--ignore-scripts', '--json',
        '--cache', cacheDir,
        '--userconfig', emptyNpmrc,
        '--pack-destination', tgzOut,
      ], { cwd: pkg.dir, encoding: 'utf8', windowsHide: true })
      const meta = JSON.parse(out)[0]
      tarballs.push({
        name: pkg.name,
        filename: meta.filename,
        path: join(tgzOut, meta.filename),
        sha256: sha256File(join(tgzOut, meta.filename)),
      })
    }
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(emptyNpmrc, { force: true })
    const sums = tarballs
      .slice()
      .sort((a, b) => a.filename.localeCompare(b.filename))
      .map(t => `${t.sha256}  ${t.filename}\n`)
      .join('')
    writeFileSync(join(tgzOut, 'SHA256SUMS'), sums, 'utf8')
  }

  return { version, mainName, outDir: opts.outDir, stagedPackages, tarballs }
}

function isEntryPoint() {
  if (!process.argv[1]) return false
  return pathToFileURL(resolve(process.argv[1])).href === import.meta.url
}

if (isEntryPoint()) {
  try {
    const opts = parseReleaseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write([
        'Usage: node scripts/prepare_npm_release.mjs [options]',
        '  --binaries <dir>          Directory with darwin-arm64/, darwin-x64/, win32-x64/ binaries',
        '  --out <dir>               New or empty staging directory (default: dist/npm)',
        '  --main-name <name>        Main npm package name override (default: dsh-pocket-use)',
        '  --scope <@scope>          Platform subpackage npm scope (default: @raydiodroid)',
        '  --prefix <prefix>         Platform subpackage prefix (default: pocket-use)',
        '  --pack                    Pack staged packages offline into <out>/tarballs + SHA256SUMS',
        '  --allow-missing-binaries  Allow staging without compiled binaries (dry-run / CI testing)',
      ].join('\n') + '\n')
    } else {
      const res = stageNpmRelease(opts)
      process.stdout.write(`Staged ${res.stagedPackages.length} npm package(s) (v${res.version}) -> ${res.outDir}\n`)
      for (const t of res.tarballs) {
        process.stdout.write(`  ${t.sha256}  ${t.filename}\n`)
      }
    }
  } catch (err) {
    process.stderr.write(`[prepare_npm_release] ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
