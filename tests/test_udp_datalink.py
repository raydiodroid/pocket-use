"""Offline checks for the Pocket 3 UDP datalink codec.

The reference values come from the Kaze for DJI protocol document (fixed commit
341a35de18493ff61f97c93b8b10161a7512aa36). They pin byte-exact encoding only;
they do not establish that every field's meaning is understood, and the
transport-header CRC span is explicitly still uncertain (see the module
docstring), so the tests assert the reproducibility we actually have.
"""
import importlib.util
import socket
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('udp_datalink',
                                              ROOT / 'tools/udp_datalink.py')
udp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(udp)


class ReferenceVectors(unittest.TestCase):
    def test_transport_header_matches_reference(self):
        # pktType=05 payloadLength=34 session=1234 seq=5678 -> 2A803412785605A7
        header = udp.build_transport_header(udp.PKT_DUML, 34, 0x1234, 0x5678)
        self.assertEqual(header.hex(), '2a803412785605a7')
        self.assertEqual(header[0], 8 + 34)

    def test_routing_header_matches_reference(self):
        # seq=5678 peerAck=1234 counter=9a -> 34127856000000009A010000
        routing = udp.build_routing_header(0x5678, 0x1234, 0x9A)
        self.assertEqual(routing.hex(), '3412785600000000' '9a' '010000')

    def test_ack_body_matches_reference(self):
        # rx2=1111 rx3=2222 peerAck=3333 lastTx=4444
        body = udp.build_ack_body(0x1111, 0x2222, 0x3333, 0x4444)
        self.assertEqual(
            body.hex(),
            '11111111' '00000000' '22222222' '00000000'
            '33334444' '00000000' '0000')
        self.assertEqual(len(body), 26)


class RoundTrip(unittest.TestCase):
    def test_build_then_parse(self):
        blob = udp.build_datagram(udp.PKT_DUML, 0x1234, 0x5678,
                                  0x1234, 0x9A, b'payload')
        parsed = udp.parse_datagram(blob)
        self.assertEqual(parsed['pkt_type'], udp.PKT_DUML)
        self.assertEqual(parsed['pkt_type_name'], 'duml')
        self.assertEqual(parsed['session'], 0x1234)
        self.assertEqual(parsed['seq'], 0x5678)
        self.assertEqual(parsed['peer_ack'], 0x1234)
        self.assertEqual(parsed['counter'], 0x9A)
        self.assertEqual(parsed['body'], b'payload')
        self.assertEqual(parsed['total_len'], len(blob))

    def test_peer_ack_precedes_seq_in_routing_header(self):
        """Regression guard: these two fields are easy to swap."""
        routing = udp.build_routing_header(seq=0x5678, peer_ack=0x1234,
                                           counter=0x00)
        self.assertEqual(routing[0:2], b'\x34\x12')   # peerAck
        self.assertEqual(routing[2:4], b'\x78\x56')   # seq

    def test_every_packet_type_round_trips(self):
        for pkt_type in (udp.PKT_STATUS, udp.PKT_MEDIA, udp.PKT_RX_WINDOW,
                         udp.PKT_ACK, udp.PKT_DUML):
            blob = udp.build_datagram(pkt_type, 1, 8, 0, 0, b'')
            parsed = udp.parse_datagram(blob)
            self.assertEqual(parsed['pkt_type'], pkt_type)

    def test_14bit_length_and_long_media_datagram_round_trip(self):
        # 1472-byte datagram matches Pocket 3 MTU-sized pktType=0x02 (flags=0x85)
        payload = b'x' * 1452
        blob = udp.build_datagram(udp.PKT_MEDIA, 0xbb71, 0x1020, 0x0008, 0x01, payload)
        self.assertEqual(len(blob), 1472)
        self.assertEqual(blob[0], 1472 & 0xFF)
        self.assertEqual(blob[1], 0x85)
        parsed = udp.parse_datagram(blob)
        self.assertEqual(parsed['total_len'], 1472)
        self.assertEqual(parsed['version'], 2)
        self.assertEqual(parsed['body'], payload)

    def test_checksum_is_7_byte_xor_across_non_reference_headers(self):
        blob = udp.build_datagram(udp.PKT_ACK, 0xbb71, 0x0108, 0x0010, 0x02, b'\x00' * 26)
        xor_expected = 0
        for b in blob[:7]:
            xor_expected ^= b
        self.assertEqual(blob[7], xor_expected)
        self.assertEqual(udp.parse_datagram(blob)['crc8_ok'], True)

    def test_handshake_48b_and_9b_round_trip(self):
        req = udp.build_default_handshake_datagram(0x74ec, 0x1234, client_token=0x0018)
        self.assertEqual(len(req), 48)
        parsed_req = udp.parse_datagram(req)
        self.assertEqual(parsed_req['pkt_type'], udp.PKT_HANDSHAKE)
        self.assertEqual(parsed_req['pkt_type_name'], 'handshake')
        self.assertEqual(len(parsed_req['body']), 40)
        self.assertEqual(parsed_req['body'][:2], b'\x18\x00')
        self.assertEqual(parsed_req['body'][-5:], bytes.fromhex('0101040102'))
        self.assertIsNone(parsed_req['peer_ack'])
        self.assertIn('40B', udp.describe(parsed_req))

        rsp = udp.build_handshake_datagram(0x74ec, 0x1234, b'\x00', pkt_type=0x80)
        self.assertEqual(len(rsp), 9)
        parsed_rsp = udp.parse_datagram(rsp)
        self.assertEqual(parsed_rsp['status'], 0)

    def test_status_ack_and_piggyback_duml_round_trip(self):
        duml_bytes = bytes.fromhex('550d043302010100400001c7c2')
        pkt = udp.build_status_ack_datagram(
            0x1234, 0x0000, 0x0008, 0x0008, 0x0008, 0x0008, piggyback=duml_bytes)
        self.assertEqual(len(pkt), 34 + len(duml_bytes))
        parsed = udp.parse_datagram(pkt)
        self.assertEqual(parsed['pkt_type'], udp.PKT_STATUS)
        self.assertEqual(parsed['ack_streams'], [(8, 8, 0), (8, 8, 0), (8, 8, 0)])
        self.assertEqual(parsed['piggyback'], duml_bytes)

        ack_v1 = udp.build_status_ack_datagram(
            0x1234, 0x0000, 0x0068, 0x0050, 0x0060, 0x0068, pkt_type=udp.PKT_ACK)
        self.assertEqual(len(ack_v1), 34)
        parsed_ack = udp.parse_datagram(ack_v1)
        self.assertEqual(parsed_ack['pkt_type'], udp.PKT_ACK)
        self.assertEqual(parsed_ack['ack_streams'][0], (0x0068, 0x0068, 0))

    def test_live_status_with_nak_bitmap_parses(self):
        live = bytes.fromhex(
            '2380341200000184e000f8000000000050005000000000006000680001000100fc0000')
        parsed = udp.parse_datagram(live)
        self.assertEqual(parsed['pkt_type'], udp.PKT_STATUS)
        self.assertEqual(parsed['ack_streams'][0][:2], (0x00e0, 0x00f8))
        self.assertEqual(parsed['ack_streams'][1][:2], (0x0050, 0x0050))
        self.assertEqual(parsed['ack_streams'][2][:2], (0x0060, 0x0068))
        self.assertEqual(parsed['piggyback'], b'')


class Validation(unittest.TestCase):
    def test_length_field_rejects_oversize_datagram(self):
        # 244-byte body fits 14-bit length; > 16383 total (20 + 16364) overflows.
        blob_244 = udp.build_datagram(udp.PKT_DUML, 0, 0, 0, 0, b'x' * 244)
        self.assertEqual(udp.parse_datagram(blob_244)['total_len'], 264)
        with self.assertRaises(ValueError):
            udp.build_datagram(udp.PKT_DUML, 0, 0, 0, 0, b'x' * 16364)

    def test_parse_rejects_truncated_datagram(self):
        blob = udp.build_datagram(udp.PKT_DUML, 0, 0, 0, 0, b'abcdef')
        with self.assertRaises(ValueError):
            udp.parse_datagram(blob[:-1])

    def test_parse_rejects_short_datagram(self):
        with self.assertRaises(ValueError):
            udp.parse_datagram(b'\x00' * 10)

    def test_parse_rejects_bad_crc_by_default(self):
        blob = bytearray(udp.build_datagram(udp.PKT_DUML, 0, 0, 0, 0, b'ab'))
        blob[7] ^= 0xFF
        with self.assertRaises(ValueError) as ctx:
            udp.parse_datagram(bytes(blob))
        self.assertIn('CRC-8 mismatch', str(ctx.exception))

    def test_parse_can_skip_crc_check(self):
        """A probe must be usable against hardware even if the span guess is wrong."""
        blob = bytearray(udp.build_datagram(udp.PKT_DUML, 0, 0, 0, 0, b'ab'))
        blob[7] ^= 0xFF
        parsed = udp.parse_datagram(bytes(blob), verify_crc=False)
        self.assertFalse(parsed['crc8_ok'])
        self.assertEqual(parsed['body'], b'ab')

    def test_routing_tail_length_is_enforced(self):
        with self.assertRaises(ValueError):
            udp.build_routing_header(0, 0, 0, tail=b'\x00')


class Diagnostics(unittest.TestCase):
    def test_tx_lag_slots(self):
        self.assertEqual(udp.tx_lag_slots(0x56, 0x46), 2)
        self.assertEqual(udp.tx_lag_slots(0x0050, 0x0048), 1)
        # wraps around 16 bits
        self.assertEqual(udp.tx_lag_slots(0x0004, 0xFFFC), 1)

    def test_media_fragment_prefix(self):
        # marker(4) + assembled_len(4) + metadata(8) = 16-byte prefix
        body = (b'\x00\x00\x01\xff'
                + (0x1234).to_bytes(4, 'little')
                + b'\x00' * 8
                + b'ES')
        info = udp.parse_media_fragment(body)
        self.assertTrue(info['marker_is_start'])
        self.assertEqual(info['assembled_len'], 0x1234)
        self.assertEqual(info['fragment'], b'ES')

    def test_media_fragment_short_body(self):
        self.assertIsNone(udp.parse_media_fragment(b'\x00\x00\x01'))
