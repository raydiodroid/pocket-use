"""Synthetic USB replies only. No host interface, device or library access."""
import json
from pathlib import Path
import struct
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import duml
import hg212_livestream as live
import pocket_use_ctrl as ctrl
import rndis_datalink as rd
import udp_datalink as ud


PEER = b"\x02CAM01"
URL = "rtmp://example.invalid/live/private-sample"


def reply(port, data):
    ip = rd.build_udp_ipv4(rd.DEFAULT_TARGET_IP, rd.DEFAULT_HOST_IP, 9004, port, data)
    return rd.build_eth(rd.DEFAULT_HOST_MAC, PEER, rd.ETH_TYPE_IPV4, ip)


class FakeUSB:
    def __init__(self):
        self.incoming = []

    def control_cmd(self, request):
        tag, _, correlation = struct.unpack_from("<III", request)
        return struct.pack("<4I", tag | 0x80000000, 16, correlation, 0)

    def send_eth(self, raw):
        if raw[12:14] == b"\x08\x06":
            arp = struct.pack("!HHBBH6s4s6s4s", 1, rd.ETH_TYPE_IPV4, 6, 4, 2,
                              PEER, rd.TARGET, rd.DEFAULT_HOST_MAC, rd.HOST)
            self.incoming.append(rd.build_eth(rd.DEFAULT_HOST_MAC, PEER, rd.ETH_TYPE_ARP, arp))
            return
        port, = struct.unpack_from("!H", raw, 34)
        packet = raw[42:]
        hdr = ud.parse_datagram(packet)
        if hdr["pkt_type"] == ud.PKT_HANDSHAKE:
            self.incoming.append(reply(port, ud.build_handshake_datagram(hdr["session"], 0, b"\x01")))
        elif hdr["pkt_type"] == ud.PKT_DUML:
            call, _ = next(iter(duml.stream_frames(packet)))
            payload = b"\x00"
            if call["cmd_set"] == 8 and call["cmd_id"] == 0x79:
                payload += live.build_rtmp_payload(URL, live.build_preset())
            elif call["cmd_set"] == 0 and call["cmd_id"] == 1:
                payload += b"synthetic-serial"
            response = duml.build(call["receiver"], call["sender"], call["seq"], 0x80,
                                  call["cmd_set"], call["cmd_id"], payload)
            self.incoming.append(reply(port, ud.build_datagram(ud.PKT_DUML, hdr["session"], 16, 8, 1, response)))

    def recv_eth(self, timeout_ms):
        incoming, self.incoming = self.incoming, []
        return incoming


class Transport(unittest.TestCase):
    def test_checked_frames(self):
        frame = reply(51030, b"fixture")
        self.assertEqual(rd.camera_datagram(frame, PEER, 51030), b"fixture")
        for raw in [frame[:20], frame[:-1], frame[:-1] + b"!"]:
            self.assertIsNone(rd.camera_datagram(raw, PEER, 51030))
        self.assertIsNone(rd.camera_datagram(frame, PEER, 51031))
        self.assertIsNone(rd.camera_datagram(frame, b"\x02CAM02", 51030))
        packet = struct.pack("<4I", 1, 44 + len(frame), 36, len(frame)) + bytes(28) + frame
        self.assertEqual(list(rd.decode_packets(packet + packet + packet[:-1])), [frame, frame])

    def test_tool_entry_points_and_sanitized_status(self):
        with patch("time.sleep"):
            status = live.read_status_rndis(transport=FakeUSB())
        self.assertEqual(len(status["replies"]), 5)
        for result in (status, self.control_status()):
            text = json.dumps(result)
            self.assertIn("1080p", text)
            self.assertNotIn(URL, text)
            self.assertNotIn(URL.encode().hex(), text)
            self.assertNotIn(b"synthetic-serial".hex(), text)
            self.assertNotIn("payload_hex", text)

    def test_rejects_unrelated_damaged_and_echoed_datagrams(self):
        response = ud.build_handshake_datagram(55, 0, b"\x01")
        self.assertIsNotNone(rd.session_header(response, 55))
        self.assertIsNone(rd.session_header(response, 50))
        self.assertIsNone(rd.session_header(response[:7] + bytes([response[7] ^ 1]) + response[8:], 55))
        self.assertIsNone(rd.session_header(ud.build_default_handshake_datagram(55, 0), 55))
        self.assertIsNone(rd.session_header(b"", 55))

    def control_status(self):
        with ctrl.Pocket3RndisSession(transport=FakeUSB()) as session:
            return ctrl.collect_status(session)

    def test_rejects_foreign_control_response(self):
        transport = FakeUSB()
        transport.control_cmd = lambda data: struct.pack("<4I", 0x80000002, 16, 900, 0)
        with self.assertRaises(RuntimeError):
            rd.initialize(transport)
