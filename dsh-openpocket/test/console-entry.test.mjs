import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseConsoleCliArgs,
  resolveWindowsPathsConfig,
  runConsole,
} from '../bin/openpocket-console.mjs'
import { resolveWindowsPathsConfig as resolveMcpWindowsPaths } from '../bin/openpocket-mcp.mjs'

const SAMPLE_WIN_PATHS = {
  python: 'C:\\Python312\\python.exe',
  worker: 'C:\\OpenPocket\\bridges\\windows\\worker.py',
  ble: 'C:\\OpenPocket\\OpenPocketBLE.exe',
  ffmpeg: 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe',
}

test('a symlink to the Mac console runs its command-line entry point', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'openpocket-entry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const name = join(directory, 'openpocket-console')
  await symlink(fileURLToPath(new URL('../bin/openpocket-console.mjs', import.meta.url)), name)
  const run = spawnSync(process.execPath, [name, '--invalid-option'], { encoding: 'utf8', timeout: 5000 })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /Usage: node openpocket-console/)
})

test('parseConsoleCliArgs validates macOS and Windows CLI flags cleanly', () => {
  assert.deepEqual(parseConsoleCliArgs(['--help']), {
    helperPath: undefined,
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    help: true,
  })
  assert.deepEqual(parseConsoleCliArgs(['--helper', '/opt/openpocket/openpocket-mac']), {
    helperPath: '/opt/openpocket/openpocket-mac',
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    help: false,
  })
  assert.deepEqual(parseConsoleCliArgs(['--helper', 'C:\\OpenPocket\\bin\\openpocket-win.exe']), {
    helperPath: 'C:\\OpenPocket\\bin\\openpocket-win.exe',
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    help: false,
  })
  assert.throws(() => parseConsoleCliArgs(['--helper', '\\\\server\\share\\openpocket-win.exe']))
  assert.deepEqual(parseConsoleCliArgs(['--windows-paths', 'C:\\Profiles\\alice\\windows-paths.json']), {
    helperPath: undefined,
    windowsPathsFile: 'C:\\Profiles\\alice\\windows-paths.json',
    windowsPaths: undefined,
    help: false,
  })
  assert.deepEqual(parseConsoleCliArgs([
    '--python', SAMPLE_WIN_PATHS.python,
    '--worker', SAMPLE_WIN_PATHS.worker,
    '--ble', SAMPLE_WIN_PATHS.ble,
    '--ffmpeg', SAMPLE_WIN_PATHS.ffmpeg,
  ]), {
    helperPath: undefined,
    windowsPathsFile: undefined,
    windowsPaths: SAMPLE_WIN_PATHS,
    help: false,
  })

  assert.throws(() => parseConsoleCliArgs(['--helper', 'relative/helper']))
  assert.throws(() => parseConsoleCliArgs(['--windows-paths', 'relative/windows-paths.json']))
  assert.throws(() => parseConsoleCliArgs(['--python', SAMPLE_WIN_PATHS.python]))
  assert.throws(() => parseConsoleCliArgs([
    '--windows-paths', '/abs/windows-paths.json',
    '--python', SAMPLE_WIN_PATHS.python,
    '--worker', SAMPLE_WIN_PATHS.worker,
    '--ble', SAMPLE_WIN_PATHS.ble,
    '--ffmpeg', SAMPLE_WIN_PATHS.ffmpeg,
  ]))
  assert.throws(() => parseConsoleCliArgs(['--unknown']))
})

test('resolveWindowsPathsConfig follows priority across flags, env, installer JSON, and DSH patch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'openpocket-win-cfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const explicitJson = join(root, 'explicit.json')
  await writeFile(explicitJson, JSON.stringify(SAMPLE_WIN_PATHS), 'utf8')

  const localAppData = join(root, 'AppData', 'Local')
  const installerPaths = { ...SAMPLE_WIN_PATHS, ble: 'C:\\Installed\\OpenPocketBLE.exe' }
  await mkdir(join(localAppData, 'OpenPocket'), { recursive: true })
  await writeFile(join(localAppData, 'OpenPocket', 'windows-paths.json'), JSON.stringify(installerPaths), 'utf8')

  const dshDir = join(root, '.dsh', 'profiles', 'desktop')
  await mkdir(dshDir, { recursive: true })
  await writeFile(join(dshDir, 'cordis.patch.yml'), [
    'plugins:',
    '  dsh-openpocket:',
    '    windowsPaths:',
    '      python: "C:\\\\DSH\\\\python.exe"',
    '      worker: "C:\\\\DSH\\\\worker.py"',
    '      ble: "C:\\\\DSH\\\\OpenPocketBLE.exe"',
    '      ffmpeg: "C:\\\\DSH\\\\ffmpeg.exe"',
  ].join('\n'), 'utf8')

  // Non-Windows ignores implicit Windows discovery unless explicitly provided.
  assert.equal(resolveWindowsPathsConfig({}, { LOCALAPPDATA: localAppData }, root, 'darwin'), undefined)

  // Explicit --windows-paths JSON works on any platform.
  assert.deepEqual(
    resolveWindowsPathsConfig({ windowsPathsFile: explicitJson }, {}, root, 'darwin'),
    SAMPLE_WIN_PATHS,
  )

  // Env var takes precedence over installer JSON and DSH patch on win32.
  const envPaths = { ...SAMPLE_WIN_PATHS, ffmpeg: 'C:\\Env\\ffmpeg.exe' }
  assert.deepEqual(
    resolveWindowsPathsConfig({}, { OPENPOCKET_WINDOWS_PATHS_JSON: JSON.stringify(envPaths), LOCALAPPDATA: localAppData }, root, 'win32'),
    envPaths,
  )

  // Installer JSON (%LOCALAPPDATA%\OpenPocket\windows-paths.json) is discovered by both console & MCP.
  assert.deepEqual(
    resolveWindowsPathsConfig({}, { LOCALAPPDATA: localAppData }, root, 'win32'),
    installerPaths,
  )
  assert.deepEqual(
    resolveMcpWindowsPaths({}, { LOCALAPPDATA: localAppData }, root, 'win32'),
    installerPaths,
  )

  // Falls back cleanly to DSH cordis.patch.yml when installer JSON is absent.
  await rm(join(localAppData, 'OpenPocket', 'windows-paths.json'))
  assert.deepEqual(
    resolveWindowsPathsConfig({}, { LOCALAPPDATA: localAppData }, root, 'win32'),
    {
      python: 'C:\\DSH\\python.exe',
      worker: 'C:\\DSH\\worker.py',
      ble: 'C:\\DSH\\OpenPocketBLE.exe',
      ffmpeg: 'C:\\DSH\\ffmpeg.exe',
    },
  )
})

test('runConsole forwards windowsPaths into createPocketConsole', async () => {
  let received
  const panel = await runConsole(
    { windowsPaths: SAMPLE_WIN_PATHS },
    async (_host, opts) => {
      received = opts
      return { url: 'http://127.0.0.1:43210/p/test/', async close() {} }
    },
  )
  try {
    assert.equal(panel.url, 'http://127.0.0.1:43210/p/test/')
    assert.deepEqual(received.windowsPaths, SAMPLE_WIN_PATHS)
    assert.equal(received.localConsole, true)
  } finally {
    await panel.close()
  }
})
