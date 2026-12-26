"""Build and verify the three local source distributions with installed tools only."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT/'dsh-openpocket'
MODULES = """agent-tools bridge capabilities client commands console cordis-session datalink desktop-bridge device-profiles diagnostic-log duml edge-policy gimbal host index livestream mcp
mock native-port native-wire observation panel-project panel-types panel-validate platform platform-config pocket-command pocket-session presets providers/openai-compat remote-bridge runtime sd-media sidebar-rpc speech startup-diagnostics stream-config telemetry transaction types ui-server vision webcam webcam-ble webcam-telemetry wifi-networks""".split()
ASSETS = """LICENSE package.json cordis.patch.yml README.md bin/openpocket-console.mjs bin/openpocket-mcp.mjs native/apple-ble.mjs native/apple-bridge.mjs native/apple-console.mjs native/apple-rtmp.mjs native/binary-resolver.mjs native/interfaces.mjs native/local-streams.mjs native/panel-assets.mjs native/photo.mjs native/preset-store.mjs native/sd-media-ftp.mjs native/saved-wifi-store.mjs native/tls-websocket.mjs native/webcam.mjs native/windows.mjs
native/codex-sidebar.mjs web/codex-sidebar.mjs web/index.html web/panel.css web/panel.mjs web/loopback.mjs""".split()
SOURCES = ['src/'+m+'.ts' for m in MODULES] + ['src/release.d.ts']
LIB = ['lib/'+m+'.js' for m in MODULES] + ['lib/release.js']
MEMBERS = sorted(ASSETS + SOURCES + LIB)
APPLE = ['bridges/apple/'+p for p in """OpenPocketBridgeProtocol.swift EmbeddedBinding.swift OpenPocketBridgeRouter.swift
MediaDecoder.swift OpenPocketAudioCore.swift OpenPocketBleCore.swift PocketMedia.swift OpenPocketRtmpCore.swift OpenPocketWebcam.swift OpenPocketBinding.c
OpenPocketIOSLifecycle.swift OpenPocketBridgeSelfTest.swift OpenPocketBinding.h InfoPlist_OpenPocket_Additions.xml
macos/main.swift macos/Info.plist macos/build-mac-helper.sh""".split()] + ['docs/platforms/ios.md', 'LICENSE']
WINDOWS = ['bridges/windows/'+p for p in [
    'ble.cpp', 'build-win-helper.cmd', 'win_media.py', 'win_audio.py', 'win_wifi.py', 'win_saved_wifi.py',
    'worker.py', 'rtmp_receiver.py', 'README.md',
    'native/win_common.hpp', 'native/win_common.cpp',
    'native/win_ble.hpp', 'native/win_ble.cpp',
    'native/win_wifi.hpp', 'native/win_wifi.cpp',
    'native/win_saved_wifi.hpp', 'native/win_saved_wifi.cpp',
    'native/win_wic.hpp', 'native/win_wic.cpp',
    'native/win_audio.hpp', 'native/win_audio.cpp',
    'native/win_mf_decoder.hpp', 'native/win_mf_decoder.cpp',
    'native/win_rtmp.hpp', 'native/win_rtmp.cpp',
    'native/win_webcam.hpp', 'native/win_webcam.cpp', 'native/win_main.cpp',
]] + ['LICENSE']
SECRET = re.compile(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-[\w-]{24,}|gh[pousr]_[A-Za-z0-9]{32,}|AKIA[A-Z0-9]{16})'
                    rb'|/(?:Users|home)/[a-z0-9_.-]+/|[a-z]:\\+Users\\+[a-z0-9_.-]+\\+'
                    rb'|https?://[^\s/@\'"<>]+:[^\s/@\'"<>]+@[a-zA-Z0-9]'
                    rb'|Bearer [A-Za-z0-9._/-]{24,}|(?:api[_-]?key|token|password|secret)\s*[:=]\s*["\'][A-Za-z0-9._/-]{24,}["\']', re.I)


def checked(root, name):
    path = root.resolve()/name
    if path.resolve()!=path.absolute() or not path.is_file():
        raise ValueError('Expected regular source: '+name)
    data=path.read_bytes()
    data.decode('utf-8')
    if b'\0' in data or SECRET.search(data):
        raise ValueError('Unexpected binary or credential candidate in '+name)
    return data


def check_docs(tree):
    subprocess.run([sys.executable, '-B', '-X', 'utf8', ROOT/'scripts/check_openpocket_docs.py', '--tree', tree], check=True)


def source_zip(out, names, version):
    contents = {name: checked(ROOT, name) for name in names}
    contents['VERSION'] = (version + '\n').encode('ascii')
    with zipfile.ZipFile(out, 'w') as archive:
        for name in sorted(contents):
            entry=zipfile.ZipInfo(name)
            entry.create_system=3
            entry.external_attr=(0o100755 if name.endswith('.sh') else 0o100644) << 16
            archive.writestr(entry, contents[name], compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(out) as archive:
        if archive.namelist()!=sorted(contents) or any(archive.read(n)!=data for n,data in contents.items()):
            raise ValueError('Source ZIP verification failed')
        extracted=out.with_suffix('')
        archive.extractall(extracted)
        check_docs(extracted)


def verify_build(pkg, version):
    # Independent of Node's manifest traversal. Only relative names and shipped bytes
    # enter the fingerprint, never file attributes or repository state.
    digest = hashlib.sha256(b'OpenPocket/plugin/v1\0')
    for name in MEMBERS:
        if name != 'lib/release.js':
            data = checked(pkg, name)
            digest.update(f'{name}\0{len(data)}\0'.encode('ascii'))
            digest.update(data)
    build_id = digest.hexdigest()[:20]
    expected = f'export const version = "{version}"\nexport const buildId = "{build_id}"\n'
    if checked(pkg, 'lib/release.js') != expected.encode('ascii'):
        raise ValueError('Package version or build fingerprint mismatch')
    return build_id


def release_files(staging, packages, version, build_id):
    # Path ordering is case-insensitive on Windows. Sort the portable names.
    artifacts = []
    for file in sorted(packages, key=lambda f: f.name):
        data = file.read_bytes()
        artifacts.append(dict(name=file.name, bytes=len(data), sha256=hashlib.sha256(data).hexdigest()))
    release = staging/'release.json'
    metadata = dict(version=version, buildId=build_id, artifacts=artifacts)
    release.write_bytes((json.dumps(metadata, indent=2, sort_keys=True) + '\n').encode('ascii'))
    sums = staging/'SHA256SUMS'
    files = sorted([*packages, release], key=lambda f: f.name)
    sums.write_bytes(''.join(f'{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n'
                             for f in files).encode('ascii'))
    return files + [sums]


def store_verified(out, files):
    # Check all names before creating any file. Exclusive creates also refuse a
    # destination that appeared between preflight and the final copy.
    pending = []
    for file in files:
        target = out/file.name
        if target.is_symlink() or target.exists():
            if target.is_symlink() or not target.is_file() or file.read_bytes() != target.read_bytes():
                raise FileExistsError('Select a different output directory for changed deliverables')
        else:
            pending.append((file, target))
    for file, target in pending:
        with file.open('rb') as source, target.open('xb') as dest:
            shutil.copyfileobj(source, dest)
    for file in files:
        if (out/file.name).read_bytes() != file.read_bytes():
            raise ValueError('Output verification failed')
        print(hashlib.sha256(file.read_bytes()).hexdigest(), file.name)


def package(out):
    if checked(PLUGIN, 'LICENSE') != checked(ROOT, 'LICENSE'):
        raise ValueError('Plugin license differs from the repository license')
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        staging=Path(tmp)
        pkg=staging/'package'
        for name in ASSETS+SOURCES+['build.mjs']:
            target=pkg/name
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(checked(PLUGIN,name))
            if name.startswith('bin/'):
                target.chmod(0o755)
        manifest=json.loads((pkg/'package.json').read_bytes())
        version=manifest.get('version')
        if (manifest.get('name') != 'dsh-openpocket' or manifest.get('private') is not True
                or not isinstance(version, str) or not re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}', version)
                or sorted(manifest.get('files', [])) != MEMBERS):
            raise ValueError('Unexpected package identity, version or allowlist')
        if any(manifest.get(k) for k in ['dependencies','optionalDependencies','peerDependencies','bundledDependencies']):
            raise ValueError('Unexpected runtime dependency')
        subprocess.run(['node','build.mjs'],cwd=pkg,check=True)
        build_id=verify_build(pkg, version)
        for name in LIB:
            if checked(pkg,name)!=checked(PLUGIN,name):
                raise ValueError('Rebuild the current tree before packaging: '+name)
        for name in MEMBERS:
            if name.endswith(('.js','.ts','.mjs')):
                code=(pkg/name).read_text(encoding='utf-8')
                for spec in re.findall(r'''(?:\bfrom\s*|(?<![\w.$])import\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]''',code):
                    if not spec.startswith(('./','../','node:')):
                        raise ValueError('External static import in '+name)
        empty_config=staging/'empty.npmrc'
        empty_config.touch()
        result=subprocess.run(['npm.cmd' if sys.platform == 'win32' else 'npm',
                               'pack','--offline','--ignore-scripts','--json','--cache',str(staging/'npm-cache'),
                               '--userconfig',str(empty_config),'--pack-destination',str(staging)],
                              cwd=pkg,capture_output=True,check=True)
        tgz=staging/f'dsh-openpocket-{version}.tgz'
        if json.loads(result.stdout)[0]['filename'] != tgz.name:
            raise ValueError('Wrong npm package version')
        with tarfile.open(tgz,'r:gz') as archive:
            members=archive.getmembers()
            if sorted(m.name for m in members)!=['package/'+n for n in MEMBERS]:
                raise ValueError('Unexpected package contents')
            for m in members:
                if m.uname or m.gname or m.uid or m.gid:
                    raise ValueError('Unexpected package owner metadata')
                if sys.platform != 'win32' and m.name.startswith('package/bin/') and not m.mode & 0o111:
                    raise ValueError('Non-executable CLI entry')
                if not m.isfile() or archive.extractfile(m).read()!=checked(pkg,m.name[8:]):
                    raise ValueError('Package member mismatch')
        unpacked=staging/'unpacked'
        with tarfile.open(tgz,'r:gz') as archive:
            archive.extractall(unpacked, filter='data')
        check_docs(unpacked/'package')
        for entry in ['lib/index.js','lib/release.js','native/local-streams.mjs','native/saved-wifi-store.mjs',
                      'native/codex-sidebar.mjs','native/panel-assets.mjs','native/preset-store.mjs','native/sd-media-ftp.mjs','native/webcam.mjs','native/photo.mjs']:
            subprocess.run(['node','--input-type=module','-e','await import(process.argv[1])',
                            (unpacked/'package'/entry).as_uri()],check=True)
        apple=staging/f'AppleOpenPocketBridge-{version}-src.zip'
        windows=staging/f'WindowsOpenPocketBridge-{version}-src.zip'
        source_zip(apple,APPLE,version)
        source_zip(windows,WINDOWS,version)
        store_verified(out, release_files(staging, [tgz,apple,windows], version, build_id))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('out',type=Path)
    args=parser.parse_args()
    subprocess.run(['node','build.mjs'],cwd=PLUGIN,check=True)
    package(args.out)

