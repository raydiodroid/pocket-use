#!/usr/bin/env python3
"""Minimal DUML frame codec for DJI Osmo cameras (BLE and UDP datalink).

Frame format and CRC parameters from the osmocam / osmosis protocol documentation:
  ref: https://github.com/luisreysan/osmocam/blob/main/docs/PROTOCOL.md
  ref: https://github.com/KonradIT/osmosis/blob/main/docs/01-protocol-map.md
"""
import struct

SOF = 0x55

def crc8(data: bytes, init: int = 0x77, poly: int = 0x8C) -> int:
    """Reflected CRC-8. Spec equivalent: init 0xEE, poly 0x31, refin/refout."""
    crc = init
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ poly if crc & 1 else crc >> 1
    return crc & 0xFF

def crc16(data: bytes, init: int = 0x3692, poly: int = 0x8408) -> int:
    """Reflected CRC-16. Spec equivalent: init 0x496C, poly 0x1021, refin/refout."""
    crc = init
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = (crc >> 1) ^ poly if crc & 1 else crc >> 1
    return crc & 0xFFFF

def build(sender, receiver, seq, flags, cmd_set, cmd_id, payload=b"", version=1):
    total = 13 + len(payload)
    b1 = (total & 0x3FF) | ((version & 0x3F) << 10)
    head = bytes([SOF]) + struct.pack("<H", b1)
    head += bytes([crc8(head)])
    head += bytes([sender & 0xFF, receiver & 0xFF]) + struct.pack("<H", seq & 0xFFFF)
    head += bytes([flags & 0xFF, cmd_set & 0xFF, cmd_id & 0xFF]) + payload
    return head + struct.pack("<H", crc16(head))

def parse(buf: bytes):
    """Parse one frame; returns dict or raises ValueError."""
    if len(buf) < 13 or buf[0] != SOF:
        raise ValueError("not a DUML frame")
    b1 = struct.unpack("<H", buf[1:3])[0]
    total = b1 & 0x3FF
    version = (b1 >> 10) & 0x3F
    if len(buf) < total:
        raise ValueError(f"truncated: have {len(buf)} need {total}")
    if crc8(buf[0:3]) != buf[3]:
        raise ValueError("CRC-8 mismatch")
    payload = buf[11:total-2]
    if crc16(buf[:total-2]) != struct.unpack("<H", buf[total-2:total])[0]:
        raise ValueError("CRC-16 mismatch")
    return {
        "version": version, "total": total,
        "sender": buf[4], "receiver": buf[5],
        "seq": struct.unpack("<H", buf[6:8])[0],
        "flags": buf[8], "cmd_set": buf[9], "cmd_id": buf[10],
        "payload": payload,
    }

def describe(f) -> str:
    kind = {0x40: "request", 0x80: "reply", 0xC0: "reply", 0x00: "notify"}.get(f["flags"] & 0xC0, f"flags=0x{f['flags']:02x}")
    return (f"{f['sender']:02x}->{f['receiver']:02x} seq={f['seq']:04x} {kind:8s} "
            f"{f['cmd_set']:02X}/{f['cmd_id']:02X} len={len(f['payload'])} "
            f"payload={f['payload'][:32].hex()}")

def stream_frames(buf: bytes):
    """Yield (frame, consumed_bytes) from a byte stream, resynchronising on SOF."""
    i = 0
    n = len(buf)
    while i < n:
        if buf[i] != SOF:
            i += 1
            continue
        if i + 3 > n:
            break
        total = struct.unpack("<H", buf[i+1:i+3])[0] & 0x3FF
        if total < 13 or i + total > n:
            i += 1
            continue
        try:
            yield parse(buf[i:i+total]), i + total
        except ValueError:
            i += 1
            continue
        i += total

if __name__ == "__main__":
    # self-test: round-trip
    f = build(0x02, 0x07, 0x8092, 0x40, 0x07, 0x45, b'\x04"osmo"')
    p = parse(f)
    print("round-trip OK:", describe(p))
    assert p["cmd_set"] == 7 and p["cmd_id"] == 0x45
    print("crc8/16 self-test passed")
