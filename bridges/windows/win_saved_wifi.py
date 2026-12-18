"""One private pipe request for OpenPocket's own per-user Windows credential."""
import ctypes as C
import json
import os
import stat
import sys
import unicodedata
from datetime import datetime, timezone


TARGET = 'org.openpocket.dsh.saved-wifi:camera-network'
GENERIC = 1
LOCAL_MACHINE = 2  # Same user's subsequent logons on this computer only.
NOT_FOUND = 1168
MAX_INPUT = 4096
MAX_BLOB = 2560
TIME_FORMAT = '%Y-%m-%dT%H:%M:%SZ'
DWORD, PTR, TEXT = C.c_uint32, C.c_void_p, C.c_wchar_p


class Credential(C.Structure):
    """CREDENTIALW (the blob is an opaque byte buffer, never a wide string)."""
    _fields_ = [
        ('Flags', DWORD), ('Type', DWORD), ('TargetName', TEXT), ('Comment', TEXT),
        ('LastWritten', DWORD * 2), ('CredentialBlobSize', DWORD), ('CredentialBlob', PTR),
        ('Persist', DWORD), ('AttributeCount', DWORD), ('Attributes', PTR),
        ('TargetAlias', TEXT), ('UserName', TEXT),
    ]


def _driver():
    api = C.WinDLL('advapi32.dll', winmode=0x800, use_last_error=True)
    api.CredWriteW.argtypes = [C.POINTER(Credential), DWORD]
    api.CredReadW.argtypes = [TEXT, DWORD, DWORD, C.POINTER(C.POINTER(Credential))]
    api.CredDeleteW.argtypes = [TEXT, DWORD, DWORD]
    api.CredWriteW.restype = api.CredReadW.restype = api.CredDeleteW.restype = C.c_int
    api.CredFree.argtypes, api.CredFree.restype = [PTR], None
    return api, C.get_last_error


def _valid_ssid(name):
    return (isinstance(name, str) and name.strip().lower() not in ('', '<redacted>', '(null)')
            and len(name.encode('utf-8')) <= 32
            and not any(unicodedata.category(c) in ('Cc', 'Cs', 'Zl', 'Zp')
                        or c in '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069'
                        for c in name))


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _save(api, ssid, password):
    stamp = datetime.now(timezone.utc).strftime(TIME_FORMAT)
    # Keep both fields in the protected blob. A JSON header followed by LF and
    # UTF-8 bytes lets metadata requests avoid decoding or returning a password.
    header = json.dumps(dict(v=1, ssid=ssid, savedAt=stamp), ensure_ascii=True)
    blob = bytearray(header + '\n', 'ascii')
    try:
        blob.extend(password.encode('utf-8'))
        raw = (C.c_ubyte * len(blob)).from_buffer(blob)
        row = Credential(Type=GENERIC, TargetName=TARGET, UserName='camera-network',
                         Persist=LOCAL_MACHINE, CredentialBlobSize=len(blob), CredentialBlob=C.addressof(raw))
        if not api.CredWriteW(C.byref(row), 0):
            return dict(ok=False)
        return dict(ok=True, ssid=ssid, hasPassword=bool(password), savedAt=stamp)
    finally:
        blob[:] = bytes(len(blob))


def _read(api, last_error, request):
    result = C.POINTER(Credential)()
    if not api.CredReadW(TARGET, GENERIC, 0, C.byref(result)):
        if last_error() == NOT_FOUND and request['action'] == 'metadata':
            return dict(ok=True, empty=True)
        return dict(ok=False)
    try:
        row = result.contents
        size = row.CredentialBlobSize
        if not row.CredentialBlob or not 0 < size <= MAX_BLOB:
            return dict(ok=False)
        try:
            if row.Type != GENERIC or row.TargetName != TARGET or row.Persist != LOCAL_MACHINE:
                return dict(ok=False)
            data = memoryview((C.c_ubyte * size).from_address(row.CredentialBlob)).cast('B')
            marker = next((i for i, value in enumerate(data) if value == 10), -1)
            if marker < 1 or size - marker - 1 > 255:
                return dict(ok=False)
            header = json.loads(str(data[:marker], 'ascii'), object_pairs_hook=_unique_object)
            if (not isinstance(header, dict) or set(header) != {'v', 'ssid', 'savedAt'}
                    or header['v'] != 1 or not _valid_ssid(header['ssid'])):
                return dict(ok=False)
            datetime.strptime(header['savedAt'], TIME_FORMAT)
            if request['action'] == 'metadata':
                return dict(ok=True, ssid=header['ssid'], hasPassword=size > marker + 1, savedAt=header['savedAt'])
            if request['ssid'] != header['ssid']:
                return dict(ok=False)
            return dict(ok=True, password=str(data[marker + 1:], 'utf-8'))
        finally:
            C.memset(row.CredentialBlob, 0, size)
    finally:
        api.CredFree(result)


def _dispatch(request, driver):
    fields = {'metadata': {'action'}, 'clear': {'action'}, 'password': {'action', 'ssid'},
              'save': {'action', 'ssid', 'password'}}
    if not isinstance(request, dict) or fields.get(request.get('action')) != set(request):
        return dict(ok=False)
    if 'ssid' in request and not _valid_ssid(request['ssid']):
        return dict(ok=False)
    if 'password' in request and (not isinstance(request['password'], str)
                                  or len(request['password'].encode('utf-8')) > 255):
        return dict(ok=False)
    api, last_error = driver()
    if request['action'] == 'clear':
        return dict(ok=bool(api.CredDeleteW(TARGET, GENERIC, 0)) or last_error() == NOT_FOUND)
    if request['action'] == 'save':
        return _save(api, request['ssid'], request['password'])
    return _read(api, last_error, request)


def serve(stdin, stdout, driver):
    raw = bytearray(MAX_INPUT + 1)
    try:
        size = 0
        while size < len(raw):
            block = stdin.readinto(memoryview(raw)[size:])
            if not block:
                break
            size += block
        if not size or size > MAX_INPUT:
            raise ValueError
        request = json.loads(str(memoryview(raw)[:size], 'utf-8'), object_pairs_hook=_unique_object)
        reply = _dispatch(request, driver)
    except Exception:
        # Decoder exceptions and system errors can contain parts of the input.
        reply = dict(ok=False)
    finally:
        raw[:] = bytes(len(raw))
    encoded = bytearray(json.dumps(reply, ensure_ascii=True, separators=(',', ':')) + '\n', 'ascii')
    try:
        stdout.write(encoded)
        stdout.flush()
    finally:
        encoded[:] = bytes(len(encoded))
    return 0 if reply['ok'] else 1


def main():
    try:
        if (sys.platform != 'win32' or sys.argv[1:] != ['--private-saved-wifi']
                or not all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0, 1))):
            return 2
        return serve(sys.stdin.buffer, sys.stdout.buffer, _driver)
    except (OSError, AttributeError, ValueError):
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
