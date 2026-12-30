"""Offline tests for the cross-platform scripts/install.mjs installer."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
INSTALLER = ROOT / 'scripts' / 'install.mjs'


@unittest.skipUnless(shutil.which('node'), 'requires Node.js')
class InstallerTests(unittest.TestCase):
    def run_node(self, script, *args):
        res = subprocess.run(
            ['node', '--input-type=module', '-e', script, INSTALLER.as_uri(), *args],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout

    def test_help_and_dry_run_do_not_write(self):
        out = subprocess.run(
            ['node', str(INSTALLER), '--help'],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(out.returncode, 0)
        self.assertIn('--target', out.stdout)

        dry = subprocess.run(
            ['node', str(INSTALLER), '--target', 'antigravity,codex,dsh', '--dry-run'],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn('[dry-run] registered antigravity', dry.stdout)
        self.assertIn('[dry-run] registered codex', dry.stdout)
        self.assertIn('[dry-run] install into DSH', dry.stdout)

    def test_merge_json_and_codex_toml_preserve_existing_entries(self):
        script = r"""
import assert from 'node:assert/strict'
const mod = await import(process.argv[1])

const jsonOut = mod.mergeMcpJson(
  JSON.stringify({
    theme: 'dark',
    mcpServers: {
      other: { command: 'npx', args: ['-y', 'foo'] },
      openpocket: { command: 'node', args: ['/legacy/openpocket-mcp.mjs'] },
    },
  }),
  'pocket-use',
  { command: 'node', args: ['/repo/pocket-use-mcp.mjs'] },
)
const parsed = JSON.parse(jsonOut)
assert.equal(parsed.theme, 'dark')
assert.deepEqual(parsed.mcpServers.other, { command: 'npx', args: ['-y', 'foo'] })
assert.equal(parsed.mcpServers.openpocket, undefined)
assert.deepEqual(parsed.mcpServers['pocket-use'], { command: 'node', args: ['/repo/pocket-use-mcp.mjs'] })

const initialToml = [
  'model = "gpt-5"',
  '',
  '[mcp_servers.other]',
  'command = "npx"',
  'args = ["-y", "foo"]',
  '',
  '[mcp_servers.pocket-use]',
  'command = "old"',
  'args = ["/old.mjs"]',
  '',
  '[profiles.work]',
  'approval_policy = "on-request"',
  '',
].join('\n')

const updatedToml = mod.mergeCodexToml(initialToml, 'pocket-use', {
  command: 'node',
  args: ['C:\\PocketUse\\dsh-pocket-use\\bin\\pocket-use-mcp.mjs', '--windows-paths', 'C:\\Profiles\\sample\\windows-paths.json'],
})
assert.match(updatedToml, /model = "gpt-5"/)
assert.match(updatedToml, /\[mcp_servers\.other\]/)
assert.match(updatedToml, /command = "node"/)
assert.match(updatedToml, /C:\\\\PocketUse\\\\dsh-pocket-use\\\\bin\\\\pocket-use-mcp\.mjs/)
assert.match(updatedToml, /\[profiles\.work\]/)
assert.doesNotMatch(updatedToml, /command = "old"/)

const appendedToml = mod.mergeCodexToml('model = "gpt-5"\n', 'pocket-use', {
  command: 'node',
  args: ['/repo/pocket-use-mcp.mjs'],
})
assert.match(appendedToml, /model = "gpt-5"\n\n\[mcp_servers\.pocket-use\]\ncommand = "node"\nargs = \["\/repo\/pocket-use-mcp\.mjs"\]\n/)

const migratedToml = mod.mergeCodexToml([
  'model = "gpt-5"',
  '',
  '[mcp_servers.openpocket]',
  'command = "old"',
  'args = ["/legacy/openpocket-mcp.mjs"]',
  'startup_timeout_sec = 30',
  '',
].join('\n'), 'pocket-use', {
  command: 'node',
  args: ['/repo/pocket-use-mcp.mjs', '--codex-sidebar'],
})
assert.doesNotMatch(migratedToml, /openpocket/)
assert.match(migratedToml, /\[mcp_servers\.pocket-use\]/)
assert.match(migratedToml, /startup_timeout_sec = 30/)
console.log('OK')
"""
        self.assertEqual(self.run_node(script).strip(), 'OK')

    def test_apply_targets_in_isolated_temp_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = r"""
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const mod = await import(process.argv[1])
const home = process.argv[2]

mkdirSync(join(home, '.gemini', 'config', 'plugins', 'openpocket'), { recursive: true })
writeFileSync(join(home, '.gemini', 'config', 'plugins', 'openpocket', 'plugin.json'), '{"name":"openpocket"}\n')
mkdirSync(join(home, '.codex'), { recursive: true })
mkdirSync(join(home, '.cursor'), { recursive: true })
mkdirSync(join(home, '.claude'), { recursive: true })

const detected = mod.detectInstalledHosts({
  home,
  platform: 'darwin',
  env: {},
  exists: p => p.startsWith(home) && existsSync(p),
  hasCli: () => false,
})
assert.deepEqual(detected.sort(), ['antigravity', 'claude-code', 'codex', 'cursor'])

const paths = mod.hostConfigPaths(home, 'darwin', {})
for (const target of ['antigravity', 'codex', 'claude-code', 'cursor']) {
  const consoleStateFile = target === 'antigravity' ? paths.antigravityConsoleState : undefined
  const entry = mod.buildMcpEntry(target, { mcpScript: '/abs/pocket-use-mcp.mjs', consoleStateFile, platform: 'darwin' })
  mod.applyMcpTarget(target, paths[target], entry, { consoleStateFile })
}

assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'openpocket')), false)
const agy = JSON.parse(readFileSync(paths.antigravity, 'utf8'))
assert.deepEqual(agy.mcpServers['pocket-use'], {
  command: 'node',
  args: ['/abs/pocket-use-mcp.mjs', '--console-state-file', paths.antigravityConsoleState],
})
const agyManifest = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'plugins', 'pocket-use', 'plugin.json'), 'utf8'))
assert.equal(agyManifest.name, 'pocket-use')
assert.equal(agyManifest.displayName, 'PocketUse')
assert.equal(agyManifest.repository, 'https://github.com/raydiodroid/PocketUse')
const agySidecar = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'plugins', 'pocket-use', 'sidecars', 'console', 'sidecar.json'), 'utf8'))
assert.equal(agySidecar.has_web_ui, true)
assert.equal(agySidecar.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE')
const agySidecarMain = join(home, '.gemini', 'config', 'plugins', 'pocket-use', 'sidecars', 'console', 'main.mjs')
assert.equal(existsSync(agySidecarMain), true)
const mainSrc = readFileSync(agySidecarMain, 'utf8')
assert.match(mainSrc, /validConsoleUrl/)
assert.match(mainSrc, /new SidecarApp\(\)/)
assert.match(mainSrc, /\['\/api\/auto-recover', 'api\/auto-recover'\]/)
assert.match(mainSrc, /parsed\.hasPreview/)
assert.doesNotMatch(mainSrc, /parsed\.view\?\.rtmp === 'streaming'/)

const claude = JSON.parse(readFileSync(paths['claude-code'], 'utf8'))
assert.deepEqual(claude.mcpServers['pocket-use'], { type: 'stdio', command: 'node', args: ['/abs/pocket-use-mcp.mjs'] })

const codex = readFileSync(paths.codex, 'utf8')
assert.match(codex, /\[mcp_servers\.pocket-use\]/)
assert.ok(codex.includes('command = ' + JSON.stringify(process.execPath)))
assert.ok(codex.includes('args = ["/abs/pocket-use-mcp.mjs", "--codex-sidebar"]'))
for (const target of mod.ALL_TARGETS) {
  const { args } = mod.buildMcpEntry(target, { mcpScript: '/abs/pocket-use-mcp.mjs' })
  assert.equal(args.includes('--codex-sidebar'), target === 'codex')
}

const winEntry = mod.buildMcpEntry('antigravity', {
  mcpScript: 'C:\\PocketUse\\dsh-pocket-use\\bin\\pocket-use-mcp.mjs',
  windowsPathsFile: 'C:\\Profiles\\sample\\AppData\\Local\\PocketUse\\windows-paths.json',
  platform: 'win32',
})
assert.deepEqual(winEntry.args, [
  'C:\\PocketUse\\dsh-pocket-use\\bin\\pocket-use-mcp.mjs',
  '--windows-paths',
  'C:\\Profiles\\sample\\AppData\\Local\\PocketUse\\windows-paths.json',
])
const winNativeEntry = mod.buildMcpEntry('codex', {
  mcpScript: 'C:\\PocketUse\\dsh-pocket-use\\bin\\pocket-use-mcp.mjs',
  helperPath: 'C:\\Profiles\\sample\\AppData\\Local\\PocketUse\\bin\\pocket-use-win.exe',
  platform: 'win32',
})
assert.deepEqual(winNativeEntry.args, [
  'C:\\PocketUse\\dsh-pocket-use\\bin\\pocket-use-mcp.mjs',
  '--helper',
  'C:\\Profiles\\sample\\AppData\\Local\\PocketUse\\bin\\pocket-use-win.exe',
  '--codex-sidebar',
])
console.log('OK')
"""
            self.assertEqual(self.run_node(script, tmp).strip(), 'OK')

    def test_codex_sidebar_upgrade_preserves_client_settings_and_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = r"""
import assert from 'node:assert/strict'
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
const mod = await import(process.argv[1])
const home = process.argv[2]
const path = mod.hostConfigPaths(home).codex
mkdirSync(dirname(path), { recursive: true })
const entry = mod.runInstall(['--target', 'codex', '--dry-run', '--skip-bridge'], {
  home, platform: 'darwin', env: {}, log() {},
}).results[0].entry
assert.equal(entry.command, process.execPath)
assert.equal(entry.args.at(-1), '--codex-sidebar')

const prompt = ["instructions = '''", '[mcp_servers.pocket-use]', 'url = "example"', "'''"]
const source = [
  ...prompt,
  "[ mcp_servers . 'pocket-use' ] # existing",
  'enabled = false',
  'command = "old" # launch',
  'enabled_tools = ["pocket_console"]',
  'args = [',
  '    "old.mjs", # ]',
  '    "--helper", "a#b",',
  '] # arguments',
  'disabled_tools = ["pocket_motion"]',
  'startup_timeout_sec = 30',
  '[mcp_servers.pocket-use.env]',
  'command = "unrelated"',
  '[mcp_servers.other]',
  'url = "https://example.invalid/"',
].join('\r\n')
writeFileSync(path, source, { mode: 0o600 })
mod.applyMcpTarget('codex', path, entry)
const updated = readFileSync(path, 'utf8')
assert.equal(updated, source.replace('"old"', JSON.stringify(entry.command))
  .replace(/args = \[[\s\S]*?\] # arguments/, 'args = [' + entry.args.map(a => JSON.stringify(a)).join(', ') + '] # arguments'))
const file = statSync(path)
if (process.platform !== 'win32') assert.equal(file.mode & 0o777, 0o600)
mod.applyMcpTarget('codex', path, entry)
assert.equal(readFileSync(path, 'utf8'), updated)
assert.equal(statSync(path).ino, file.ino)

for (const unsafe of [
  '[mcp_servers."pocket-use"]\nurl = "https://example.invalid/"',
  '[mcp_servers]\npocket-use = { url = "https://example.invalid/" }',
  'mcp_servers.pocket-use.command = "example"',
  '[mcp_servers.pocket-use]\nargs = [',
  '[mcp_servers.pocket-use]\ncommand = "old"\n"command" = "other"',
  '[mcp_servers.pocket-use]\n[mcp_servers.pocket-use]',
]) {
  writeFileSync(path, unsafe)
  assert.throws(() => mod.applyMcpTarget('codex', path, entry))
  assert.equal(readFileSync(path, 'utf8'), unsafe)
}
console.log('OK')
"""
            self.assertEqual(self.run_node(script, tmp).strip(), 'OK')

    def test_npm_staging_preserves_existing_files(self):
        script = ROOT / 'scripts' / 'prepare_npm_release.mjs'
        with tempfile.TemporaryDirectory() as tmp:
            keep = Path(tmp) / 'keep.txt'
            keep.write_text('existing work')
            for args in (['--out'], ['--out', '--pack'], ['--out', '.']):
                with self.subTest(args=args):
                    result = subprocess.run(
                        ['node', str(script), '--allow-missing-binaries', *args],
                        cwd=tmp, capture_output=True, text=True, timeout=15,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('directory', result.stderr)
                    self.assertEqual(list(Path(tmp).iterdir()), [keep])
                    self.assertEqual(keep.read_text(), 'existing work')

    def test_prepare_npm_release_stages_and_packs_offline(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / 'npm-out'
            res = subprocess.run(
                [
                    'node',
                    str(ROOT / 'scripts' / 'prepare_npm_release.mjs'),
                    '--out', str(out_dir),
                    '--allow-missing-binaries',
                    '--pack',
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            main_pkg = json.loads((out_dir / 'pkg-main' / 'package.json').read_text(encoding='utf-8'))
            self.assertEqual(main_pkg['name'], 'dsh-pocket-use')
            self.assertNotIn('private', main_pkg)
            self.assertNotIn('DJI', main_pkg['description'])
            for kw in ('deepseek', 'deepseek-harness', 'dsh', 'dsh-plugin', 'mcp', 'pocket-3'):
                self.assertIn(kw, main_pkg['keywords'])
            self.assertEqual(
                main_pkg['repository'],
                {
                    'type': 'git',
                    'url': 'git+https://github.com/raydiodroid/PocketUse.git',
                    'directory': 'dsh-pocket-use',
                },
            )
            self.assertEqual(main_pkg['homepage'], 'https://github.com/raydiodroid/PocketUse#readme')
            self.assertEqual(main_pkg['bugs'], {'url': 'https://github.com/raydiodroid/PocketUse/issues'})
            self.assertEqual(main_pkg['peerDependencies'], {'@deepseek-ai/cordis': '*'})
            self.assertEqual(main_pkg['peerDependenciesMeta'], {'@deepseek-ai/cordis': {'optional': True}})
            for forbidden_hook in ('preinstall', 'install', 'postinstall', 'prepare', 'prepack'):
                self.assertNotIn(forbidden_hook, main_pkg.get('scripts', {}))
            self.assertEqual(
                set(main_pkg['optionalDependencies'].keys()),
                {
                    '@raydiodroid/pocket-use-darwin-arm64',
                    '@raydiodroid/pocket-use-darwin-x64',
                    '@raydiodroid/pocket-use-win32-x64',
                },
            )
            win_pkg = json.loads((out_dir / 'pkg-win32-x64' / 'package.json').read_text(encoding='utf-8'))
            self.assertEqual(win_pkg['os'], ['win32'])
            self.assertEqual(win_pkg['cpu'], ['x64'])
            self.assertEqual(win_pkg['homepage'], 'https://github.com/raydiodroid/PocketUse#readme')
            self.assertEqual(win_pkg['bugs'], {'url': 'https://github.com/raydiodroid/PocketUse/issues'})
            self.assertTrue((out_dir / 'tarballs' / 'SHA256SUMS').is_file())


if __name__ == '__main__':
    unittest.main()
