"""Pocket 3 userspace USB transport for the two optional RNDIS tools.

Importing this module never loads USB libraries or touches a device. Only explicit
construction of LibusbRndisTransport claims interfaces. No system network changes.
"""
from contextlib import ExitStack
from ipaddress import IPv4Address
import struct
import time
import udp_datalink as ud

DEFAULT_HOST_MAC = b"\x02OPKT\x01"  # locally administered
DEFAULT_HOST_IP = "192.168.42.10"
DEFAULT_TARGET_IP = "192.168.42.2"
ETH_TYPE_IPV4 = 0x0800
ETH_TYPE_ARP = 0x0806
HOST = IPv4Address(DEFAULT_HOST_IP).packed
TARGET = IPv4Address(DEFAULT_TARGET_IP).packed


def checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(word for word, in struct.iter_unpack("!H", data))
    while total >> 16:
        total = (total & 0xffff) + (total >> 16)
    return total ^ 0xffff


def build_eth(dst, src, kind, payload):
    return struct.pack("!6s6sH", dst, src, kind) + payload


def build_udp_ipv4(src_ip, dst_ip, src_port, dst_port, payload, ident=1):
    src, dst = IPv4Address(src_ip).packed, IPv4Address(dst_ip).packed
    size = 8 + len(payload)
    udp = struct.pack("!4H", src_port, dst_port, size, 0) + payload
    check = checksum(src + dst + struct.pack("!HH", 17, size) + udp) or 0xffff
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + size, ident & 0xffff, 0x4000,
                     64, 17, 0, src, dst)
    return (ip[:10] + struct.pack("!H", checksum(ip)) + ip[12:] +
            udp[:6] + struct.pack("!H", check) + payload)


def camera_datagram(frame, peer, port):
    """Return only intact, unfragmented UDP replies addressed to this session."""
    if len(frame) < 42 or frame[:14] != build_eth(DEFAULT_HOST_MAC, peer, ETH_TYPE_IPV4, b""):
        return None
    ip = frame[14:]
    ihl = (ip[0] & 15) * 4
    size, _, flags = struct.unpack_from("!HHH", ip, 2)
    if (ip[0] >> 4 != 4 or ihl < 20 or not ihl + 8 <= size <= len(ip)
            or flags & 0x3fff or ip[9] != 17 or ip[12:20] != TARGET + HOST or checksum(ip[:ihl])):
        return None
    segment = ip[ihl:size]
    src, dst, length, check = struct.unpack_from("!4H", segment)
    if src != 9004 or dst != port or length != len(segment):
        return None
    if check and checksum(TARGET + HOST + struct.pack("!HH", 17, length) + segment):
        return None
    return segment[8:]


def arp(op, dst_mac):
    payload = struct.pack("!HHBBH6s4s6s4s", 1, ETH_TYPE_IPV4, 6, 4, op,
                          DEFAULT_HOST_MAC, HOST, dst_mac if op == 2 else bytes(6), TARGET)
    return build_eth(dst_mac, DEFAULT_HOST_MAC, ETH_TYPE_ARP, payload)


def initialize(transport):
    """Initialize the private USB link, enable frame delivery and resolve the camera."""
    for kind, request, body in (
        (2, 1, struct.pack("<III", 1, 0, 16384)),
        (5, 2, struct.pack("<5I", 0x0001010E, 4, 20, 0, 0x0f)),
    ):
        response = transport.control_cmd(struct.pack("<III", kind, 12 + len(body), request) + body)
        if len(response) < 16:
            raise RuntimeError("Incomplete RNDIS control response")
        tag, size, correlation, status = struct.unpack_from("<4I", response)
        if tag != (kind | 0x80000000) or not 16 <= size <= len(response) or correlation != request or status:
            raise RuntimeError("RNDIS initialization failed")
    deadline, retry = time.monotonic() + 2, 0
    while time.monotonic() < deadline:
        if time.monotonic() >= retry:
            transport.send_eth(arp(1, b"\xff" * 6))
            retry = time.monotonic() + 0.4
        for raw in transport.recv_eth(timeout_ms=50):
            if len(raw) < 42 or raw[12:20] != bytes.fromhex("0806000108000604"):
                continue
            peer = raw[22:28]
            if (raw[6:12] != peer or not any(peer) or peer[0] & 1 or
                    raw[28:32] != TARGET or raw[38:42] != HOST):
                continue
            if raw[20:22] == b"\x00\x01":
                transport.send_eth(arp(2, peer))
            elif raw[20:22] == b"\x00\x02" and raw[32:38] == DEFAULT_HOST_MAC:
                return peer
    raise RuntimeError("Pocket 3 USB link did not respond to ARP")


def session_header(packet, session):
    """Ignore malformed traffic, unrelated sessions and echoed handshake requests."""
    try:
        header = ud.parse_datagram(packet)
    except ValueError:
        return None
    if header["session"] != session:
        return None
    if (header["pkt_type"] & 0x7F) == ud.PKT_HANDSHAKE:
        if header["seq"] != 0 or header["body"] != b"\x01":
            return None
    return header


def decode_packets(block):
    offset = 0
    while offset + 44 <= len(block):
        tag, length, start, count = struct.unpack_from("<4I", block, offset)
        if not 44 <= length <= len(block) - offset:
            return
        if tag == 1 and start >= 36 and start + 8 + count <= length:
            pos = offset + 8 + start
            yield bytes(block[pos:pos + count])
        offset += length


class LibusbRndisTransport:
    def __init__(self):
        try:
            import usb.core
            import usb.util
        except ImportError:
            raise RuntimeError("RNDIS device access requires optional PyUSB and libusb") from None
        self._timeout = usb.core.USBTimeoutError
        self._resources = ExitStack()
        device = usb.core.find(idVendor=0x2ca3, idProduct=0x0020)
        if device is None:
            raise RuntimeError("Pocket 3 USB device unavailable")
        self._device = device
        with ExitStack() as resources:
            resources.callback(usb.util.dispose_resources, device)
            data = device.get_active_configuration()[(1, 0)]
            endpoints = [ep for ep in data if ep.bmAttributes & 3 == 2]
            self._incoming, = [ep for ep in endpoints if ep.bEndpointAddress & 0x80]
            self._outgoing, = [ep for ep in endpoints if not ep.bEndpointAddress & 0x80]
            for interface in (0, 1):
                usb.util.claim_interface(device, interface)
                resources.callback(usb.util.release_interface, device, interface)
            self._resources = resources.pop_all()
        self._initialized = False

    def control_cmd(self, payload):
        if self._device.ctrl_transfer(0x21, 0, 0, 0, payload, timeout=1000) != len(payload):
            raise RuntimeError("Short RNDIS control write")
        self._initialized = True
        for _ in range(10):
            reply = self._device.ctrl_transfer(0xa1, 1, 0, 0, 1024, timeout=1000)
            if len(reply) >= 16:
                return bytes(reply)
            time.sleep(0.01)
        raise RuntimeError("RNDIS control reply timed out")

    def send_eth(self, frame):
        packet = struct.pack("<4I", 1, 44 + len(frame), 36, len(frame)) + bytes(28) + frame
        if self._outgoing.write(packet, timeout=500) != len(packet):
            raise RuntimeError("Short RNDIS data write")

    def recv_eth(self, timeout_ms=50):
        try:
            return list(decode_packets(self._incoming.read(16384, timeout=timeout_ms)))
        except self._timeout:
            return []

    def close(self):
        try:
            if self._initialized:
                self._initialized = False
                self._device.ctrl_transfer(0x21, 0, 0, 0, struct.pack("<III", 3, 12, 99), timeout=200)
        finally:
            self._resources.close()
