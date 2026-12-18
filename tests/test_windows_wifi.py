"""Offline Native WiFi ABI fixtures. No device, network, or actual profile access."""
import ctypes as C
import io
import json
import struct
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridges/windows'))
import win_wifi as wifi


def wide(text):
    return (text + '\0').encode('utf-16-le', 'surrogatepass')


def profile(ssid):
    return ('<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">'
            '<name>different profile label</name><SSIDConfig><SSID>'
            f'<hex>{ssid.encode().hex()}</hex><name>different display label</name>'
            '</SSID></SSIDConfig>')


class FakeWlan:
    def __init__(self, profiles, current=None):
        self.profiles, self.current = profiles, current
        self.requests, self.buffers = [], {}
        self.closed = False
        self.query_status = 0
        self.limits = {}

    def put(self, out, data):
        buffer = C.create_string_buffer(data)
        pointer = C.addressof(buffer)
        self.buffers[pointer] = buffer
        out._obj.value = pointer
        return 0

    def WlanOpenHandle(self, version, reserved, negotiated, handle):
        negotiated._obj.value = version
        handle._obj.value = 123
        return 0

    def WlanEnumInterfaces(self, handle, reserved, out):
        # Construct the Windows wire layouts independently of the module's ctypes types.
        row = bytes(16 + 512) + struct.pack('<I', 1 if self.current else 4)
        return self.put(out, struct.pack('<II', 1, 0) + row)

    def WlanGetProfileList(self, handle, guid, reserved, out):
        rows = b''.join(wide(name).ljust(512, b'\0') + bytes(4) for name in self.profiles)
        return self.put(out, struct.pack('<II', len(self.profiles), 0) + rows)

    def WlanQueryInterface(self, handle, guid, opcode, reserved, size, out, kind):
        if opcode != 7 or not self.current:
            raise AssertionError('Unexpected query')
        if self.query_status:
            return self.query_status
        name, ssid = self.current
        data = (struct.pack('<II', 1, 0) + wide(name).ljust(512, b'\0')
                + struct.pack('<I32s', len(ssid), ssid))
        size._obj.value = len(data)
        return self.put(out, data)

    def WlanGetProfile(self, handle, guid, name, reserved, out, flags, access):
        self.requests.append((name, flags._obj.value))
        flags._obj.value = 1  # Output flags from one request must never become input for the next.
        xml = self.profiles[name]
        if xml is None:
            return 5
        # Poison the tail. Reading or parsing the whole profile would fail.
        data = wide(xml + '<MSM><security>\ud800</security></MSM></WLANProfile>')
        status = self.put(out, data)
        if xml.endswith('</SSIDConfig>'):
            self.limits[out._obj.value] = len(wide(xml)) - 2
        return status

    def WlanFreeMemory(self, ptr):
        self.buffers.pop(ptr.value)
        self.limits.pop(ptr.value, None)

    def WlanCloseHandle(self, handle, reserved):
        self.closed = True
        return 0


class WindowsWifiTests(unittest.TestCase):
    def read(self, api):
        string_at = C.string_at

        def checked(address, length):
            for base, limit in api.limits.items():
                if base <= address < base + C.sizeof(api.buffers[base]):
                    self.assertLessEqual(address + length, base + limit)
            return string_at(address, length)

        with patch.object(C, 'string_at', checked):
            result = wifi.wifi_picker(api)
        self.assertEqual(api.buffers, {})
        self.assertTrue(api.closed)
        self.assertTrue(all(flags == 0 for _, flags in api.requests))
        return result

    def test_saved_names_are_ssids_and_current_is_first(self):
        api = FakeWlan({
            '已改名的配置': profile('客厅 5G'),
            'duplicate': profile('客厅 5G'),
            'current profile': None,
            'another': '<WLANProfile><SSIDConfig><SSID><name> A &amp; B </name></SSID></SSIDConfig>',
        }, ('current profile', '当前热点'.encode()))
        result = self.read(api)
        self.assertNotIn(('current profile', 0), api.requests)
        self.assertEqual(result, dict(networks=[
            dict(ssid='当前热点', current=True, saved=True),
            dict(ssid='客厅 5G', current=False, saved=True),
            dict(ssid=' A & B ', current=False, saved=True),
        ], security='unknown', currentHidden=False, keychainAvailable=False, autoWifiAvailable=False))
        output = io.StringIO()
        with patch.object(wifi, 'wifi_picker', return_value=result), redirect_stdout(output):
            wifi.main()
        self.assertTrue(output.getvalue().isascii())
        self.assertEqual(json.loads(output.getvalue()), result)

    def test_query_denial_does_not_invent_a_current_ssid(self):
        api = FakeWlan({'profile': profile('Studio')}, ('profile', b'Unknown'))
        api.query_status = 5
        self.assertEqual(self.read(api)['networks'], [dict(ssid='Studio', current=False, saved=True)])

    def test_unavailable_and_unusable_profiles_are_skipped(self):
        api = FakeWlan({
            'inaccessible': None,
            'invalid bytes': '<WLANProfile><SSIDConfig><SSID><hex>FF</hex><name>label</name></SSID></SSIDConfig>',
            'malformed': '<WLANProfile><SSIDConfig></bad>',
            'too long': profile('网' * 11),
            'unsafe': profile('a\u202eb'),
            'valid': profile('Fixture'),
        })
        self.assertEqual(self.read(api)['networks'], [dict(ssid='Fixture', current=False, saved=True)])

    def test_saved_only_and_bounded(self):
        api = FakeWlan({f'profile-{n}': profile(f'SSID-{n}') for n in range(65)}, ('temporary', b'Unsaved'))
        names = self.read(api)['networks']
        self.assertEqual(len(names), 64)
        self.assertFalse(any(row['current'] or row['ssid'] == 'Unsaved' for row in names))

    def test_unavailable_wlan_returns_only_empty_picker(self):
        empty = dict(networks=[], security='unknown', currentHidden=False,
                     keychainAvailable=False, autoWifiAvailable=False)
        with patch.object(wifi.sys, 'platform', 'win32'), patch.object(wifi, '_driver', side_effect=OSError('private detail')):
            self.assertEqual(wifi.wifi_picker(), empty)
        api = FakeWlan({})
        api.WlanEnumInterfaces = lambda *_: 5
        self.assertEqual(self.read(api), empty)
