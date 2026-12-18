"""Portable private-pipe tests with an in-memory WinCred substitute only."""
import ctypes as C
import io
import json
import stat
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridges/windows'))
import win_saved_wifi as wifi


class FakeVault:
    def __init__(self):
        self.blob = None
        self.error = 1168
        self.targets, self.freed = [], []
        self.pending = None

    def driver(self):
        return self, lambda: self.error

    def CredWriteW(self, address, flags):
        row = address._obj
        self.targets.append((row.TargetName, row.Type, flags))
        self.attributes = (row.UserName, row.Persist, row.Flags, row.Comment, row.AttributeCount)
        self.blob = C.string_at(row.CredentialBlob, row.CredentialBlobSize)
        return 1

    def CredReadW(self, target, kind, flags, result):
        self.targets.append((target, kind, flags))
        if self.blob is None:
            return 0
        raw = C.create_string_buffer(self.blob)
        row = wifi.Credential(TargetName=target, Type=kind, Persist=2,
                              CredentialBlobSize=len(self.blob), CredentialBlob=C.addressof(raw))
        self.pending = raw, row
        C.cast(result, C.POINTER(C.POINTER(wifi.Credential)))[0] = C.pointer(row)
        return 1

    def CredFree(self, address):
        raw, row = self.pending
        self.freed.append((C.addressof(address.contents) == C.addressof(row), not any(raw.raw)))
        self.pending = None

    def CredDeleteW(self, target, kind, flags):
        self.targets.append((target, kind, flags))
        if self.blob is None:
            return 0
        self.blob = None
        return 1


class WindowsSavedWifiTests(unittest.TestCase):
    def setUp(self):
        self.vault = FakeVault()
        guard = patch.object(wifi, '_driver', side_effect=AssertionError('Real vault forbidden'))
        self.driver = guard.start()
        self.addCleanup(guard.stop)

    def tearDown(self):
        self.driver.assert_not_called()
        self.assertIsNone(self.vault.pending)
        for args in self.vault.targets:
            self.assertEqual(args, ('org.openpocket.dsh.saved-wifi:camera-network', 1, 0))
        for freed in self.vault.freed:
            self.assertEqual(freed, (True, True))

    def call(self, data):
        source = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
        out, errors = io.BytesIO(), io.StringIO()
        with redirect_stderr(errors):
            code = wifi.serve(io.BytesIO(source), out, self.vault.driver)
        self.assertEqual(errors.getvalue(), '')
        self.assertTrue(out.getvalue().isascii())
        self.assertEqual(len(out.getvalue().splitlines()), 1)
        result = json.loads(out.getvalue())
        self.assertEqual(code, 0 if result['ok'] else 1)
        return result

    def test_single_local_credential_and_exact_match(self):
        name, password = ' 夏天 Wi-Fi  ', '合成 "quote"\n second line'
        self.assertEqual(self.call(dict(action='metadata')), dict(ok=True, empty=True))
        saved = self.call(dict(action='save', ssid=name, password=password))
        self.assertEqual(saved, dict(ok=True, ssid=name, hasPassword=True, savedAt=saved['savedAt']))
        self.assertRegex(saved['savedAt'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
        self.assertEqual(self.vault.attributes, ('camera-network', 2, 0, None, 0))
        self.assertEqual(self.call(dict(action='metadata')), saved)
        self.assertEqual(self.call(dict(action='password', ssid=name.strip())), dict(ok=False))
        self.assertEqual(self.call(dict(action='password', ssid=name)), dict(ok=True, password=password))
        self.assertEqual(len(self.vault.freed), 3)
        second = self.call(dict(action='save', ssid='Open', password=''))
        self.assertFalse(second['hasPassword'])
        self.assertEqual(self.call(dict(action='password', ssid=name)), dict(ok=False))
        self.assertEqual(self.call(dict(action='password', ssid='Open')), dict(ok=True, password=''))
        for _ in range(2):
            self.assertEqual(self.call(dict(action='clear')), dict(ok=True))
        self.assertEqual(self.call(dict(action='metadata')), dict(ok=True, empty=True))
        self.assertEqual(self.call(dict(action='password', ssid='Open')), dict(ok=False))

    def test_metadata_never_decodes_password_and_corrupt_data_fails_closed(self):
        saved = self.call(dict(action='save', ssid='Fixture', password='x'))
        self.vault.blob = self.vault.blob[:-1] + b'\xff'
        self.assertEqual(self.call(dict(action='metadata')), saved)
        self.assertEqual(self.call(dict(action='password', ssid='Fixture')), dict(ok=False))
        self.vault.blob = b'bad header\nprivate test detail'
        self.assertEqual(self.call(dict(action='metadata')), dict(ok=False))
        self.assertEqual(len(self.vault.freed), 3)

    def test_access_denied_and_exceptions_are_sanitized(self):
        self.vault.error = 5
        for action in ('metadata', 'clear'):
            self.assertEqual(self.call(dict(action=action)), dict(ok=False))
        with patch.object(self.vault, 'CredWriteW', side_effect=OSError('private detail')):
            self.assertEqual(self.call(dict(action='save', ssid='Fixture', password='test')), dict(ok=False))

    def test_bad_requests_never_touch_the_vault(self):
        for data in [b'', b'\xff', b'{"action":"clear","action":"metadata"}',
                     b'{"action":"clear"}\n{"action":"clear"}', b'{"action":"clear"}' + b' ' * 4096,
                     dict(action='enumerate'), dict(action='clear', target='other'), dict(action='password'),
                     dict(action='password', ssid='\u202e'), dict(action='metadata', ssid='other'),
                     dict(action='save', ssid='网'*11, password=''), dict(action='save', ssid='x', password=1),
                     dict(action='save', ssid='x', password='字'*86)]:
            self.assertEqual(self.call(data), dict(ok=False))
        self.assertEqual(self.vault.targets, [])

    def test_entry_requires_an_explicit_private_pipe_on_both_ends(self):
        with patch.object(wifi.sys, 'platform', 'win32'):
            for args, fds in [([], ()), (['--private-saved-wifi', 'extra'], ()),
                              (['--private-saved-wifi'], (stat.S_IFREG, stat.S_IFIFO)),
                              (['--private-saved-wifi'], (stat.S_IFIFO, stat.S_IFREG))]:
                with patch.object(wifi.sys, 'argv', ['helper', *args]), patch.object(
                        wifi.os, 'fstat', side_effect=lambda fd: SimpleNamespace(st_mode=fds[fd])):
                    self.assertEqual(wifi.main(), 2)
        self.assertEqual(self.vault.targets, [])

    def test_one_shot_pipe_entry_uses_only_the_supplied_request(self):
        stdin = SimpleNamespace(buffer=io.BytesIO(b'{"action":"metadata"}'))
        stdout = SimpleNamespace(buffer=io.BytesIO())
        with patch.multiple(wifi.sys, platform='win32', argv=['helper', '--private-saved-wifi'],
                            stdin=stdin, stdout=stdout), patch.object(
                wifi.os, 'fstat', return_value=SimpleNamespace(st_mode=stat.S_IFIFO)), patch.object(
                wifi, '_driver', self.vault.driver):
            code = wifi.main()
        self.assertEqual(code, 0)
        self.assertEqual(stdout.buffer.getvalue(), b'{"ok":true,"empty":true}\n')
        self.assertEqual(len(self.vault.targets), 1)

    def test_native_structure_layout(self):
        x64 = C.sizeof(C.c_void_p) == 8
        self.assertEqual(C.sizeof(wifi.Credential), 80 if x64 else 52)
        self.assertEqual(wifi.Credential.CredentialBlob.offset, 40 if x64 else 28)
