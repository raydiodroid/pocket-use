"""Read saved Windows WLAN SSIDs for the local picker. No scan or connection changes."""
import ctypes as C
import json
import sys
import unicodedata
from contextlib import contextmanager
from xml.etree import ElementTree as ET


DWORD, PTR = C.c_uint32, C.c_void_p
GUID = DWORD * 4
NAME = C.c_uint16 * 256  # WCHAR[WLAN_MAX_NAME_LENGTH], even in tests on Unix.
CONNECTED, CURRENT_CONNECTION = 1, 7


class Interface(C.Structure):
    _fields_ = [('guid', GUID), ('description', NAME), ('state', DWORD)]


class Profile(C.Structure):
    _fields_ = [('name', NAME), ('flags', DWORD)]


class Connection(C.Structure):
    # Only the prefix of WLAN_CONNECTION_ATTRIBUTES up to DOT11_SSID.
    _fields_ = [('state', DWORD), ('mode', DWORD), ('profile', NAME),
                ('length', DWORD), ('ssid', C.c_ubyte * 32)]


def _driver():
    api = C.WinDLL('wlanapi.dll', winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    out, number, guid = C.POINTER(PTR), C.POINTER(DWORD), C.POINTER(GUID)
    for fn, args in (
        (api.WlanOpenHandle, [DWORD, PTR, number, out]),
        (api.WlanEnumInterfaces, [PTR, PTR, out]),
        (api.WlanGetProfileList, [PTR, guid, PTR, out]),
        (api.WlanQueryInterface, [PTR, guid, DWORD, PTR, number, out, number]),
        (api.WlanGetProfile, [PTR, guid, C.c_wchar_p, PTR, out, number, number]),
        (api.WlanCloseHandle, [PTR, PTR]),
    ):
        fn.argtypes, fn.restype = args, DWORD
    api.WlanFreeMemory.argtypes, api.WlanFreeMemory.restype = [PTR], None
    return api


@contextmanager
def _buffer(api, fn, *args, tail=()):
    result = PTR()
    try:
        status = fn(*args, C.byref(result), *tail)
        yield result.value if status == 0 else None
    finally:
        if result.value:
            api.WlanFreeMemory(result)


def _rows(address, row, limit):
    # Both variable-size lists start with dwNumberOfItems and dwIndex.
    if not address:
        return ()
    count = min(DWORD.from_address(address).value, limit)
    return (row * count).from_address(address + 2 * C.sizeof(DWORD))


def _name(buffer):
    end = next((i for i, unit in enumerate(buffer) if not unit), len(buffer))
    return bytes(buffer)[:2*end].decode('utf-16-le')


def _valid(ssid):
    return (bool(ssid.strip()) and len(ssid.encode('utf-8')) <= 32
            and not any(unicodedata.category(c) in ('Cc', 'Cs', 'Zl', 'Zp')
                        or c in '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069'
                        for c in ssid))


def _ssid_config(address):
    # Do not convert the full native profile to a Python string. Feed one tag
    # at a time and stop at SSIDConfig, before the security section.
    units = C.cast(address, C.POINTER(C.c_uint16))
    parser = ET.XMLPullParser(events=('start', 'end'))
    start = 0
    for end in range(16384):
        if not units[end]:
            break
        if units[end] != ord('>'):
            continue
        part = C.string_at(address + 2*start, 2*(end + 1 - start)).decode('utf-16-le')
        start = end + 1
        if '<!DOCTYPE' in part or '<!ENTITY' in part:
            break
        parser.feed(part)
        for event, node in parser.read_events():
            tag = node.tag.rsplit('}', 1)[-1]
            if tag in ('MSM', 'security', 'sharedKey'):
                return
            if event == 'end' and tag == 'SSIDConfig':
                for entry in node.findall('{*}SSID'):
                    encoded = entry.findtext('{*}hex')
                    try:
                        # The byte representation takes precedence over a display name.
                        yield (bytes.fromhex(encoded).decode('utf-8') if encoded is not None
                               else entry.findtext('{*}name', ''))
                    except ValueError:
                        continue
                return


def _current(api, handle, interface):
    if interface.state != CONNECTED:
        return None, None
    size = DWORD()
    with _buffer(api, api.WlanQueryInterface, handle, C.byref(interface.guid),
                 CURRENT_CONNECTION, None, C.byref(size), tail=(None,)) as address:
        if address and size.value >= C.sizeof(Connection):
            info = Connection.from_address(address)
            if info.state == CONNECTED and 0 < info.length <= 32:
                return _name(info.profile), bytes(info.ssid[:info.length]).decode('utf-8')
    return None, None


def _networks(api):
    version, handle = DWORD(), PTR()
    if api.WlanOpenHandle(2, None, C.byref(version), C.byref(handle)) or not handle.value:
        return []
    saved = {}
    try:
        with _buffer(api, api.WlanEnumInterfaces, handle, None) as interfaces:
            for interface in _rows(interfaces, Interface, 32):
                try:
                    active, current = _current(api, handle, interface)
                except (OSError, UnicodeError):
                    active, current = None, None
                guid = C.byref(interface.guid)
                with _buffer(api, api.WlanGetProfileList, handle, guid, None) as profiles:
                    for profile in _rows(profiles, Profile, 256):
                        try:
                            name = _name(profile.name)
                            if not name:
                                continue
                            if name == active and _valid(current):
                                saved[current] = True
                                continue
                            # Always start with zero flags. Never ask for a plaintext key.
                            flags = DWORD(0)
                            with _buffer(api, api.WlanGetProfile, handle, guid, name, None,
                                         tail=(C.byref(flags), None)) as xml:
                                if xml:
                                    for ssid in _ssid_config(xml):
                                        if _valid(ssid):
                                            saved.setdefault(ssid, False)
                        except (OSError, ValueError, ET.ParseError):
                            continue
    finally:
        api.WlanCloseHandle(handle, None)
    names = sorted(saved, key=lambda ssid: not saved[ssid])[:64]
    return [dict(ssid=ssid, current=saved[ssid], saved=True) for ssid in names]


def wifi_picker(api=None):
    result = dict(networks=[], security='unknown', currentHidden=False,
                  keychainAvailable=False, autoWifiAvailable=False)
    try:
        if api is not None or sys.platform == 'win32':
            result['networks'] = _networks(api if api is not None else _driver())
    except (OSError, AttributeError, C.ArgumentError, ValueError):
        pass  # WLAN AutoConfig may be absent, disabled, or blocked by system privacy settings.
    return result


def main():
    print(json.dumps(wifi_picker(), ensure_ascii=True, separators=(',', ':')))


if __name__ == '__main__':
    main()
