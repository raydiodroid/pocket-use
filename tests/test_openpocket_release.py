"""Rebuild and pack only isolated, allowlisted source copies. Never use the installed plugin."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'tools'))
import check_openpocket_docs
import package_openpocket as release


class ReleaseTests(unittest.TestCase):
    def test_docs_reject_local_targets_excluded_from_source(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            root = Path(tmp).resolve()
            document = root/'README.md'
            document.write_text('[verification](outputs/result.md)')
            (root/'outputs').mkdir()
            (root/'outputs/result.md').touch()
            sources = {'README.md'}
            self.assertFalse(check_openpocket_docs.audit(root, [document], sources))
            sources.add('outputs/result.md')
            self.assertTrue(check_openpocket_docs.audit(root, [document], sources))

    def test_allowlist_matches_private_manifest(self):
        manifest = json.loads(release.checked(release.PLUGIN, 'package.json'))
        self.assertIs(manifest['private'], True)
        self.assertEqual(sorted(manifest['files']), release.MEMBERS)
        self.assertEqual(len(release.MEMBERS), len(set(release.MEMBERS)))
        self.assertRegex(manifest['version'], r'^\d+\.\d+\.\d+$')

    def test_conflict_rejected_before_writing_any_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out = root/'out'
            out.mkdir()
            files = [root/'candidate.tgz', root/'release.json']
            for file in files:
                file.write_bytes(b'new')
            (out/'release.json').write_bytes(b'old')
            with self.assertRaises(FileExistsError):
                release.store_verified(out, files)
            self.assertEqual([f.name for f in out.iterdir()], ['release.json'])
            self.assertEqual((out/'release.json').read_bytes(), b'old')

    @unittest.skipUnless(shutil.which('node') and shutil.which('npm') and hasattr(tarfile, 'data_filter'),
                         'requires Node, npm and Python tarfile extraction filters')
    def test_reproducible_offline_packages_and_build_identity(self):
        node = subprocess.check_output(['node', '-p', 'process.versions.node'], text=True)
        if tuple(map(int, node.split('.')[:2])) < (22, 13):
            self.skipTest('requires Node.js 22.13+')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            plugin = root/'dsh-openpocket'
            tools = ['package_openpocket', 'check_openpocket_docs', 'duml', 'udp_datalink',
                     'rndis_datalink', 'hg212_livestream', 'openpocket_ctrl']
            for base, dest, names in (
                    (release.ROOT, root, release.APPLE + release.WINDOWS + ['tools/'+n+'.py' for n in tools]),
                    (release.PLUGIN, plugin, release.SOURCES + release.ASSETS + ['build.mjs'])):
                for name in names:
                    target = dest/name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(release.checked(base, name))
                    if name.startswith('bin/'):
                        target.chmod(0o755)

            def run(*command):
                result = subprocess.run(command, cwd=plugin, capture_output=True, timeout=90)
                self.assertEqual(result.returncode, 0, result.stderr.decode(errors='replace')[-2000:])

            # Test the public npm route against the verifier's independent clean rebuild.
            direct = root/'direct'
            direct.mkdir()
            config = root/'empty.npmrc'
            config.touch()
            run('npm.cmd' if sys.platform == 'win32' else 'npm', 'pack', '--offline', '--no-update-notifier',
                '--userconfig', config, '--cache', root/'cache', '--pack-destination', direct)
            first, second = root/'first', root/'second'
            package = [sys.executable, '-B', root/'tools/package_openpocket.py']
            run(*package, first)
            os.utime(plugin/'web/index.html', (946684800, 946684800))
            run(*package, second)

            def contents(directory):
                return {f.name: f.read_bytes() for f in directory.iterdir()}

            data = contents(first)
            self.assertEqual(data, contents(second))
            version = json.loads((plugin/'package.json').read_bytes())['version']
            tgz = f'dsh-openpocket-{version}.tgz'
            ios = f'FishPocketOpenPocketBridge-{version}-src.zip'
            windows = f'WindowsOpenPocketBridge-{version}-src.zip'
            self.assertEqual(set(data), {tgz, ios, windows, 'release.json', 'SHA256SUMS'})
            self.assertEqual(data[tgz], (direct/tgz).read_bytes())
            for name, members in [(ios, release.APPLE), (windows, release.WINDOWS)]:
                with zipfile.ZipFile(first/name) as archive:
                    self.assertEqual(archive.namelist(), sorted(members + ['VERSION']))
                    self.assertEqual(archive.read('VERSION'), (version + '\n').encode('ascii'))
            meta = json.loads(data['release.json'])
            self.assertEqual(meta['version'], version)
            self.assertEqual(meta['buildId'], release.verify_build(plugin, version))
            digest = {n: hashlib.sha256(b).hexdigest() for n,b in data.items() if n != 'SHA256SUMS'}
            self.assertEqual(meta['artifacts'], [dict(name=n, bytes=len(data[n]), sha256=digest[n])
                                                for n in sorted([tgz, ios, windows])])
            self.assertEqual(data['SHA256SUMS'].decode('ascii'),
                             ''.join(f'{digest[n]}  {n}\n' for n in sorted(digest)))
            with (plugin/'web/index.html').open('ab') as out:
                out.write(b'\n<!-- synthetic change -->\n')
            run('node', 'build.mjs')
            self.assertNotEqual(meta['buildId'], release.verify_build(plugin, version))
            (plugin/'lib/unlisted.js').touch()
            blocked = subprocess.run(['node', 'build.mjs'], cwd=plugin, capture_output=True)
            self.assertNotEqual(blocked.returncode, 0)
            self.assertIn(b'Unexpected generated package member', blocked.stderr)
