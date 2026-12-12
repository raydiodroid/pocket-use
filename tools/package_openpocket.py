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
MODULES = """bridge client commands cordis-session datalink desktop-bridge diagnostic-log duml edge-policy gimbal host index
livestream mac-bootstrap mac-console mock observation providers/openai-compat remote-bridge runtime sidebar-rpc speech startup-diagnostics tools transaction ui-server vision wifi-networks""".split()
ASSETS = """LICENSE package.json cordis.patch.yml README.md bin/openpocket-console.mjs native/mac-console.mjs native/local.mjs native/local-streams.mjs native/desktop-rtmp.mjs native/gate-ble.mjs native/saved-wifi-store.mjs native/tls-websocket.mjs native/windows.mjs
web/index.html web/panel.css web/panel.mjs web/loopback.mjs""".split()
APPLE = ['ios/FishPocketOpenPocketBridge/'+p for p in """OpenPocketBridgeProtocol.swift EmbeddedBinding.swift OpenPocketBridgeRouter.swift
MediaDecoder.swift OpenPocketAudioCore.swift OpenPocketBleCore.swift PocketMedia.swift OpenPocketRtmpCore.swift OpenPocketBinding.c
OpenPocketIOSLifecycle.swift OpenPocketBridgeSelfTest.swift OpenPocketBinding.h InfoPlist_OpenPocket_Additions.xml""".split()] + ['docs/IOS_FISH_POCKET_INTEGRATION.md', 'LICENSE']
WINDOWS = ['desktop/windows/'+p for p in ['ble.cpp','win_media.py','win_audio.py','worker.py','README.md']] + [
    'tools/gate0_rtmp_wire.py','tools/hg212_rtmp_monitor.py', 'LICENSE']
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
    subprocess.run([sys.executable, '-B', ROOT/'tools/check_openpocket_docs.py', '--tree', tree], check=True)


def check_tool_imports(staging):
    # Exercise both USB entry points in isolation. Only source files provided by this
    # repository are present, and importing them must not open a device or require PyUSB.
    tools = staging/'tools'
    tools.mkdir()
    for name in ('duml', 'udp_datalink', 'rndis_datalink', 'hg212_livestream', 'openpocket_ctrl'):
        (tools/(name+'.py')).write_bytes(checked(ROOT, 'tools/'+name+'.py'))
    subprocess.run([sys.executable, '-I', '-S', '-B', '-c',
                    'import sys; sys.path.insert(0, sys.argv[1]); import rndis_datalink, hg212_livestream, openpocket_ctrl',
                    tools], cwd=staging, check=True)


def source_zip(out, names):
    with zipfile.ZipFile(out, 'w') as archive:
        for name in sorted(names):
            entry=zipfile.ZipInfo(name)
            entry.external_attr=0o100644 << 16
            archive.writestr(entry, checked(ROOT,name), compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(out) as archive:
        if sorted(archive.namelist())!=sorted(names) or any(archive.read(n)!=checked(ROOT,n) for n in names):
            raise ValueError('Source ZIP verification failed')
        extracted=out.with_suffix('')
        archive.extractall(extracted)
        check_docs(extracted)


def package(out):
    if checked(PLUGIN, 'LICENSE') != checked(ROOT, 'LICENSE'):
        raise ValueError('Plugin license differs from the repository license')
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        staging=Path(tmp)
        check_tool_imports(staging)
        pkg=staging/'package'
        src=['src/'+m+'.ts' for m in MODULES]
        lib=['lib/'+m+'.js' for m in MODULES]
        for name in ASSETS+src+['build.mjs']:
            target=pkg/name
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(checked(PLUGIN,name))
            if name.startswith('bin/'):
                target.chmod(0o755)
        manifest=json.loads((pkg/'package.json').read_text())
        if any(manifest.get(k) for k in ['dependencies','optionalDependencies','peerDependencies','bundledDependencies']):
            raise ValueError('Unexpected runtime dependency')
        subprocess.run(['node','build.mjs'],cwd=pkg,check=True)
        for name in lib:
            if checked(pkg,name)!=checked(PLUGIN,name):
                raise ValueError('Rebuild the current tree before packaging: '+name)
        for name in ASSETS+src+lib:
            if name.endswith(('.js','.ts','.mjs')):
                code=(pkg/name).read_text()
                for spec in re.findall(r'''(?:\bfrom\s*|(?<![\w.$])import\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]''',code):
                    if not spec.startswith(('./','../','node:')):
                        raise ValueError('External static import in '+name)
        empty_config=staging/'empty.npmrc'
        empty_config.touch()
        result=subprocess.run(['npm','pack','--offline','--ignore-scripts','--json','--cache',str(staging/'npm-cache'),
                               '--userconfig',str(empty_config),'--pack-destination',str(staging)],
                              cwd=pkg,capture_output=True,check=True)
        tgz=staging/json.loads(result.stdout)[0]['filename']
        names=set(ASSETS+src+lib)
        with tarfile.open(tgz,'r:gz') as archive:
            members=archive.getmembers()
            if sorted(m.name for m in members)!=sorted('package/'+n for n in names):
                raise ValueError('Unexpected package contents')
            for m in members:
                if m.uname or m.gname or m.uid or m.gid:
                    raise ValueError('Unexpected package owner metadata')
                if m.name.startswith('package/bin/') and not m.mode & 0o111:
                    raise ValueError('Non-executable CLI entry')
                if not m.isfile() or archive.extractfile(m).read()!=checked(pkg,m.name[8:]):
                    raise ValueError('Package member mismatch')
        unpacked=staging/'unpacked'
        with tarfile.open(tgz,'r:gz') as archive:
            archive.extractall(unpacked, filter='data')
        check_docs(unpacked/'package')
        for entry in ['lib/index.js','native/local-streams.mjs','native/saved-wifi-store.mjs']:
            subprocess.run(['node','--input-type=module','-e','await import(process.argv[1])',
                            str(unpacked/'package'/entry)],check=True)
        ios=staging/'FishPocketOpenPocketBridge-src.zip'
        windows=staging/'WindowsOpenPocketBridge-src.zip'
        source_zip(ios,APPLE)
        source_zip(windows,WINDOWS)
        for file in [tgz,ios,windows]:
            target=out/file.name
            if target.exists() and file.read_bytes()!=target.read_bytes():
                raise FileExistsError('Select a different output directory for changed deliverables')
        for file,count in [(tgz,len(names)),(ios,len(APPLE)),(windows,len(WINDOWS))]:
            target=out/file.name
            if not target.exists():
                shutil.copyfile(file,target)
            print(hashlib.sha256(target.read_bytes()).hexdigest(),target.name,count,'files')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('out',type=Path)
    args=parser.parse_args()
    subprocess.run(['node','build.mjs'],cwd=PLUGIN,check=True)
    package(args.out)

