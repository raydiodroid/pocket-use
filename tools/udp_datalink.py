#!/usr/bin/env python3
"""DJI Pocket 3 direct-session UDP transport (port 9004) framing.

Pure codec + a thin socket wrapper. Nothing here talks to a device by itself;
the caller decides when to open a socket and what to send.

Wire layout
-----------
Normal datagrams (pktType 0x01..0x05) are three concatenated pieces:

    [8-byte transport header][12-byte routing header][payload]

Handshake datagrams (pktType 0x00 / 0x80) omit the 12-byte routing header:

    [8-byte transport header][handshake payload (40 B req / 1 B status rsp)]

Transport header (8 bytes)
    0-1 ver_len      u16 LE  bits 13..0 = total datagram length (14-bit),
                             bits 15..14 = version (2 -> byte1 high bits 0x80)
    2-3 session      u16 LE
    4-5 seq          u16 LE  outgoing sequence advances in steps of 8
    6   pktType      u8      low 7 bits = packet type (bit 7 = unencrypted/flag)
    7   checksum     u8      byte-wise XOR of bytes 0..6 (`XOR(head[:7])`)

    Verified in two independent ways:
    1) Reference regression vector (`pktType=05 payloadLength=34 session=1234
       seq=5678` -> `2A803412785605A7`): `0x2A^0x80^0x34^0x12^0x78^0x56^0x05 == 0xA7`.
       (Earlier notes observed CRC-8 over bytes 0..4 also hit `0xA7` on that
       single vector by coincidence.)
    2) Captures 4–6 on Pocket 3 `01.07.05.01` (`24,761/24,761` media datagrams
       matched `((flags & 0x0F) << 8) | byte0 == len(datagram)`) and `DJIMimo`
       `SW_Pro_Gnd` disassembly (`0x101372d60` XOR over `7` bytes; `0x10137449c`
       `version == 2`, `length = u16 & 0x3FFF`).

Routing header (12 bytes)
    0-1 peerAck      u16 LE    camera's ACK cursor advertised back
    2-3 seq          u16 LE    transport sequence for this stream
    4-7 reserved     u32       zero in every captured vector
    8   counter      u8
    9-11 reserved    3 bytes   `01 00 00` in the captured vector; meaning unknown

    Field order follows the reference regression vector
    (`seq=5678 peerAck=1234 counter=9a` -> `3412785600000000 9A 010000`),
    where 0x1234 precedes 0x5678. Do not reorder these two.

Packet types
    0x00  session handshake (48 B app -> camera, 9 B camera -> app)
    0x01  camera -> app  transport/window status
    0x02  media fragments (H.264)
    0x03  separate receive window
    0x04  app -> camera  ACK / window status
    0x05  outgoing DUML command traffic
"""
import struct

PKT_HANDSHAKE = 0x00
PKT_STATUS = 0x01
PKT_MEDIA = 0x02
PKT_RX_WINDOW = 0x03
PKT_ACK = 0x04
PKT_DUML = 0x05

PKT_TYPE_NAMES = {
    PKT_HANDSHAKE: "handshake",
    PKT_STATUS: "status",
    PKT_MEDIA: "media",
    PKT_RX_WINDOW: "rx-window",
    PKT_ACK: "ack",
    PKT_DUML: "duml",
}

TRANSPORT_HEADER_SIZE = 8
ROUTING_HEADER_SIZE = 12
HEADER_SIZE = TRANSPORT_HEADER_SIZE + ROUTING_HEADER_SIZE
MAX_DATAGRAM_LEN = 0x3FFF

# Outgoing sequence numbers advance in steps of 8 on this transport.
SEQ_STEP = 8

# pktType 0x02 first-fragment prefix: marker(4) + length(4) + metadata(8).
MEDIA_PREFIX_SIZE = 16


# Version bits (2 << 14 = 0x8000 -> byte1 high bits 0x80).
DEFAULT_TX_FLAGS = 0x80


def transport_checksum(head_bytes):
    """Byte-wise XOR over the first 7 bytes of a transport header."""
    acc = 0
    for byte in head_bytes[:7]:
        acc ^= byte
    return acc & 0xFF


# Backward-compatible name kept for callers; computes the 7-byte header XOR.
CRC8_SPAN = 7


def transport_crc(head_bytes):
    """Transport header byte-7 checksum (`XOR(head[:7])`)."""
    return transport_checksum(head_bytes)


def build_transport_header(pkt_type, body_len, session, seq,
                           flags=DEFAULT_TX_FLAGS):
    """Pack the 8-byte transport header.

    `body_len` is the number of bytes that follow this header (routing header
    plus payload, or handshake payload for `pktType=0x00`/`0x80`).
    """
    total_len = TRANSPORT_HEADER_SIZE + body_len
    if not 0 <= total_len <= MAX_DATAGRAM_LEN:
        raise ValueError(
            f"datagram too long for the 14-bit length field: "
            f"8 + {body_len} = {total_len}")
    if not 0 <= pkt_type <= 0xFF:
        raise ValueError(f"pkt_type out of range: {pkt_type}")
    len_lo = total_len & 0xFF
    hdr_flags = (flags & 0xC0) | ((total_len >> 8) & 0x3F)
    head = struct.pack("<BBHHB", len_lo, hdr_flags,
                       session & 0xFFFF, seq & 0xFFFF, pkt_type & 0xFF)
    return head + bytes([transport_checksum(head)])


def build_routing_header(seq, peer_ack, counter, tail=b"\x01\x00\x00"):
    """Pack the 12-byte routing header.

    `tail` defaults to the only value observed in the reference regression
    vector (`01 00 00`). Its meaning is not established; keep it explicit so a
    caller cannot silently inherit an assumption.
    """
    if len(tail) != 3:
        raise ValueError("routing tail must be 3 bytes")
    return (struct.pack("<HH", peer_ack & 0xFFFF, seq & 0xFFFF)
            + b"\x00" * 4 + bytes([counter & 0xFF]) + bytes(tail))


DEFAULT_HANDSHAKE_STREAMS = (
    # Extracted from DJIMimo WifiServicePort::Impl::Start (0x1064b9fc0) +
    # SW_Pro_Gnd_Entry_Start (0x101373990): (win1, win2, mtu, retry_ms_or_20, flag, timeout)
    bytes.fromhex("64006400c0051400006400"),
    bytes.fromhex("00019001c0051400006400"),
    bytes.fromhex("14006400c0051400006400"),
)
DEFAULT_HANDSHAKE_TAIL = bytes.fromhex("0101040102")


def build_default_handshake_payload(client_token=0x0008):
    """Build the 40-byte pktType=0x00 handshake payload observed in DJIMimo."""
    payload = (
        struct.pack("<H", client_token & 0xFFFF)
        + b"".join(DEFAULT_HANDSHAKE_STREAMS)
        + DEFAULT_HANDSHAKE_TAIL
    )
    if len(payload) != 40:
        raise AssertionError(f"expected 40-byte handshake payload, got {len(payload)}")
    return payload


def build_handshake_datagram(session, seq, payload,
                             pkt_type=PKT_HANDSHAKE,
                             flags=DEFAULT_TX_FLAGS):
    """Assemble a pktType 0x00 / 0x80 handshake datagram (no routing header)."""
    if (pkt_type & 0x7F) != PKT_HANDSHAKE:
        raise ValueError(f"not a handshake pkt_type: 0x{pkt_type:02x}")
    return (build_transport_header(pkt_type, len(payload), session, seq, flags)
            + bytes(payload))


def build_default_handshake_datagram(session, seq, client_token=0x0008,
                                     pkt_type=PKT_HANDSHAKE,
                                     flags=DEFAULT_TX_FLAGS):
    """Assemble the 48-byte pktType=0x00 session-establishment datagram."""
    return build_handshake_datagram(
        session,
        seq,
        build_default_handshake_payload(client_token=client_token),
        pkt_type=pkt_type,
        flags=flags,
    )


def build_datagram(pkt_type, session, seq, peer_ack, counter, body,
                   flags=DEFAULT_TX_FLAGS):
    """Assemble one UDP datagram around `body`."""
    if (pkt_type & 0x7F) == PKT_HANDSHAKE:
        return build_handshake_datagram(session, seq, body, pkt_type=pkt_type, flags=flags)
    after_header = ROUTING_HEADER_SIZE + len(body)
    return (build_transport_header(pkt_type, after_header, session, seq, flags)
            + build_routing_header(seq, peer_ack, counter)
            + body)


def parse_datagram(data, verify_crc=True):
    """Decode one UDP datagram. Raises ValueError on anything malformed.

    Pass ``verify_crc=False`` to accept a datagram whose byte-7 checksum
    differs; the stored and computed values are still reported.
    """
    if len(data) < TRANSPORT_HEADER_SIZE:
        raise ValueError(
            f"datagram too short: {len(data)} < {TRANSPORT_HEADER_SIZE}")
    len_lo, flags, session, seq, pkt_type, crc = struct.unpack_from(
        "<BBHHBB", data, 0)
    total_len = ((flags & 0x3F) << 8) | len_lo
    version = (flags >> 6) & 0x03
    if len(data) != total_len:
        raise ValueError(
            f"length mismatch: header says total {total_len}, "
            f"datagram carries {len(data)}")
    expected_crc = transport_checksum(data[:7])
    if verify_crc and crc != expected_crc:
        raise ValueError(
            f"transport CRC-8 mismatch: stored {crc:02x}, "
            f"expected {expected_crc:02x}")
    base_type = pkt_type & 0x7F
    if base_type == PKT_HANDSHAKE:
        body = data[TRANSPORT_HEADER_SIZE:]
        return {
            "pkt_type": pkt_type,
            "pkt_type_name": PKT_TYPE_NAMES[PKT_HANDSHAKE],
            "total_len": total_len,
            "version": version,
            "session": session,
            "seq": seq,
            "flags": flags,
            "crc8": crc,
            "crc8_computed": expected_crc,
            "crc8_ok": crc == expected_crc,
            "routing_seq": None,
            "peer_ack": None,
            "routing_reserved": None,
            "routing_tail": None,
            "counter": None,
            "status": body[0] if body else None,
            "body": body,
        }
    if pkt_type in (PKT_STATUS, PKT_ACK):
        status_ack = parse_status_ack_body(data)
        if status_ack is not None:
            return {
                "pkt_type": pkt_type,
                "pkt_type_name": PKT_TYPE_NAMES[pkt_type],
                "total_len": total_len,
                "version": version,
                "session": session,
                "seq": seq,
                "flags": flags,
                "crc8": crc,
                "crc8_computed": expected_crc,
                "crc8_ok": crc == expected_crc,
                "routing_seq": seq,
                "peer_ack": status_ack["streams"][2][0],
                "routing_reserved": None,
                "routing_tail": None,
                "counter": None,
                "ack_streams": status_ack["streams"],
                "piggyback": status_ack["piggyback"],
                "body": data[TRANSPORT_HEADER_SIZE:],
            }
    if len(data) < HEADER_SIZE:
        raise ValueError(
            f"datagram too short: {len(data)} < {HEADER_SIZE}")
    peer_ack, r_seq, r_reserved, counter, r_tail = struct.unpack_from(
        "<HH4sB3s", data, TRANSPORT_HEADER_SIZE)
    body = data[HEADER_SIZE:]
    return {
        "pkt_type": pkt_type,
        "pkt_type_name": PKT_TYPE_NAMES.get(pkt_type, f"0x{pkt_type:02x}"),
        "total_len": total_len,
        "version": version,
        "session": session,
        "seq": seq,
        "flags": flags,
        "crc8": crc,
        "crc8_computed": expected_crc,
        "crc8_ok": crc == expected_crc,
        "routing_seq": r_seq,
        "peer_ack": peer_ack,
        "routing_reserved": r_reserved,
        "routing_tail": r_tail,
        "counter": counter,
        "body": body,
    }


def describe(datagram):
    """One-line human summary of a datagram dict."""
    if datagram["peer_ack"] is None:
        return (f"{datagram['pkt_type_name']:<9s} session={datagram['session']:04x} "
                f"seq={datagram['seq']:04x} body={len(datagram['body'])}B")
    return (f"{datagram['pkt_type_name']:<9s} session={datagram['session']:04x} "
            f"seq={datagram['seq']:04x} peerAck={datagram['peer_ack']:04x} "
            f"counter={datagram['counter']:02x} body={len(datagram['body'])}B")


def build_status_ack_datagram(session, seq, rx_type2, rx_type3, peer_ack_tx, last_tx,
                              piggyback=b"", flags=DEFAULT_TX_FLAGS, pkt_type=PKT_STATUS):
    """Assemble a link_ver=1 pktType=0x01/0x04 combined ACK + optional DUML piggyback."""
    ack_prefix = (
        struct.pack("<HHI", rx_type2 & 0xFFFF, rx_type2 & 0xFFFF, 0)
        + struct.pack("<HHI", rx_type3 & 0xFFFF, rx_type3 & 0xFFFF, 0)
        + struct.pack("<HHI", peer_ack_tx & 0xFFFF, last_tx & 0xFFFF, 0)
        + struct.pack("<H", len(piggyback))
    )
    body = ack_prefix + bytes(piggyback)
    return build_transport_header(pkt_type, len(body), session, seq, flags) + body


def parse_status_ack_body(data):
    """If data is a link_ver=1 pktType=0x01/0x04 datagram, return ACK streams + piggyback."""
    if len(data) < 34:
        return None
    nak_bits = struct.unpack_from("<H", data, 28)[0]
    if nak_bits > 20:
        return None
    bitmap_bytes = (nak_bits + 3) // 4
    piggy_off = 32 + bitmap_bytes
    if piggy_off + 2 > len(data):
        return None
    piggyback_len = struct.unpack_from("<H", data, piggy_off)[0]
    if piggy_off + 2 + piggyback_len != len(data):
        return None
    streams = [struct.unpack_from("<HHI", data, 8 + i * 8) for i in range(3)]
    return {
        "streams": streams,
        "nak_bits": nak_bits,
        "nak_bitmap": data[32:piggy_off],
        "piggyback_len": piggyback_len,
        "piggyback": data[piggy_off + 2:piggy_off + 2 + piggyback_len],
    }
def tx_lag_slots(last_tx, peer_ack):
    """Diagnostic from the reference: ((lastTx - peerAck) & 0xffff) / 8."""
    return ((last_tx - peer_ack) & 0xffff) // SEQ_STEP


def build_ack_body(rx_type2, rx_type3, peer_ack_tx, last_tx):
    """26-byte ACK/window-status payload for pktType 0x04.

    Group 1: [rxType2 u16][rxType2 u16][00000000]
    Group 2: [rxType3 u16][rxType3 u16][00000000]
    Group 3: [peerAckTx u16][lastTx u16][00000000]
    Trailing: 00 00
    """
    return (struct.pack("<HH", rx_type2 & 0xFFFF, rx_type2 & 0xFFFF) + b"\x00" * 4
            + struct.pack("<HH", rx_type3 & 0xFFFF, rx_type3 & 0xFFFF) + b"\x00" * 4
            + struct.pack("<HH", peer_ack_tx & 0xFFFF, last_tx & 0xFFFF) + b"\x00" * 4
            + b"\x00\x00")


def parse_media_fragment(body):
    """Decode a pktType 0x02 body's first-fragment header.

    Returns None when the body is too short to carry the 16-byte prefix.

    First fragment layout (from the reference):
        +0   00 00 01 FF
        +4   u32 LE assembled H.264 message length
        +8   8 bytes media metadata
        +16  first fragment bytes
    """
    if len(body) < MEDIA_PREFIX_SIZE:
        return None
    marker = body[0:4]
    total_len = struct.unpack_from("<I", body, 4)[0]
    return {
        "marker": marker.hex(),
        "marker_is_start": marker == b"\x00\x00\x01\xff",
        "assembled_len": total_len,
        "metadata": body[8:MEDIA_PREFIX_SIZE],
        "fragment": body[MEDIA_PREFIX_SIZE:],
    }


if __name__ == "__main__":
    # Self-test with the regression vectors from the reference document.
    ack = build_ack_body(0x1111, 0x2222, 0x3333, 0x4444)
    assert ack.hex() == ("11111111" "00000000" "22222222" "00000000"
                         "33334444" "00000000" "0000"), ack.hex()
    routing = build_routing_header(0x5678, 0x1234, 0x9A)
    assert routing.hex() == "3412785600000000" "9a" "010000", routing.hex()
    # Round-trip on a synthetic datagram.
    blob = build_datagram(PKT_DUML, 0x1234, 0x5678, 0x1234, 0x9A, b"x")
    back = parse_datagram(blob)
    assert back["seq"] == 0x5678 and back["peer_ack"] == 0x1234
    assert back["counter"] == 0x9A and back["body"] == b"x"
    assert back["pkt_type"] == PKT_DUML
    header = build_transport_header(PKT_DUML, 34, 0x1234, 0x5678)
    assert header.hex() == "2a803412785605a7", header.hex()
    print("transport header matches reference vector")
    print("udp-datalink self-test passed")
