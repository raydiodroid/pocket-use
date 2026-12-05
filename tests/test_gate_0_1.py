"""Offline transaction and failure cases for the independent livestream trial."""
import asyncio
import contextlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from tools import gate_0_1 as gate


class GattTest(unittest.IsolatedAsyncioTestCase):
    async def test_interleaved_fff4_and_fff5_fragments_remain_separate(self):
        rx = SimpleNamespace(uuid=gate.live.NOTIFY_CHAR, properties=["notify", "write"])
        tx = SimpleNamespace(uuid=gate.live.WRITE_CHAR, properties=["indicate", "write", "write-without-response"],
                             max_write_without_response_size=20)
        chars = {rx.uuid: rx, tx.uuid: tx}
        handlers, calls, received = {}, [], []

        async def subscribe(char, handler):
            calls.append(("subscribe", char.uuid))
            handlers[char.uuid] = handler

        async def record_write(char, data, response):
            calls.append(("write", char.uuid, data, response))

        client = SimpleNamespace(services=SimpleNamespace(get_characteristic=chars.get),
                                 start_notify=subscribe, write_gatt_char=record_write)
        send = await gate.prepare_ble(client, received.append)
        self.assertEqual(calls, [("subscribe", rx.uuid), ("subscribe", tx.uuid),
                                 ("write", rx.uuid, b"\x01\x00", True)])
        first = gate.duml.build(4, 2, 1, 0, 4, 5, bytes(12))
        second = gate.duml.build(7, 2, 2, 0x80, 7, 0x45, b"\x00\x01")
        corrupt = first[:-1] + bytes([first[-1] ^ 1])
        handlers[rx.uuid](rx, corrupt + first[:5])
        handlers[tx.uuid](tx, second[:8])
        handlers[rx.uuid](rx, first[5:])
        handlers[tx.uuid](tx, second[8:])
        self.assertEqual([f["seq"] for f in received], [1, 2])
        await send(second)  # fits the advertised without-response MTU
        await send(first)  # requires Write With Response
        self.assertEqual(calls[-2:], [("write", tx.uuid, second, False), ("write", tx.uuid, first, True)])
        with self.assertRaises(gate.GateError):
            await send(bytes(513))


class PairingTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.queue = asyncio.Queue()
        self.frames = []

    async def send(self, raw):
        self.frames.append(gate.duml.parse(raw))

    def put(self, ci, payload, *, sender=7, receiver=2, seq=gate.PAIR_SEQ, flags=0x80):
        raw = gate.duml.build(sender, receiver, seq, flags, 7, ci, payload)
        self.queue.put_nowait(gate.duml.parse(raw))

    async def pair(self):
        with contextlib.redirect_stdout(io.StringIO()):
            await gate.pair(self.send, self.queue, delay=AsyncMock())

    async def test_first_pair_acks_only_matching_camera_request_with_original_seq(self):
        self.put(0x45, b"\x00\x01", sender=8)
        self.put(0x45, b"\x00\x01", seq=1)
        self.put(0x45, b"\x00\x02")
        self.put(0x46, b"\x01", flags=0x80, seq=2)
        self.put(0x46, b"\x01", flags=0x40, receiver=10, seq=3)
        self.put(0x46, b"\x01", flags=0x40, seq=444)
        await self.pair()
        self.assertEqual([f["cmd_id"] for f in self.frames], [0x2B, 0x81, 0x45, 0x46])
        ack = self.frames[-1]
        self.assertEqual((ack["seq"], ack["flags"], ack["payload"]), (444, 0xC0, b"\0"))

    async def test_previous_pair_skips_approval_ack(self):
        self.put(0x45, b"\x00\x01")
        await self.pair()
        self.assertEqual(self.frames[-1]["cmd_id"], 0x45)

    async def test_denial_and_unknown_state_stop_before_network_writes(self):
        for status, confirmation in ((b"\x00\x02", b"\x00"), (b"\x00\x03", None)):
            self.frames.clear()
            self.put(0x45, status)
            if confirmation:
                self.put(0x46, confirmation, flags=0x40)
            with self.assertRaises(gate.GateError):
                await self.pair()
            self.assertEqual(self.frames[-1]["cmd_id"], 0x45)

    async def test_unrelated_notification_does_not_extend_deadline(self):
        self.put(0x45, b"\x00\x01", flags=0)
        with self.assertRaisesRegex(gate.GateError, "timed out"):
            await gate.receive(self.queue, 7, 7, 0x45, seq=gate.PAIR_SEQ, timeout=0.01)

    async def test_join_error_does_not_send_rtmp_config_or_expose_credentials(self):
        async def respond(raw):
            f = gate.duml.parse(raw)
            self.frames.append(f)
            payload = b"\x00" if f["cmd_set"] == 2 else b"\x00\x01"
            gate.SyntheticCamera(self.queue).reply(f, payload)

        entries = gate.start_entries("192.168.1.23", "SENSITIVE-SSID", "SENSITIVE-PASS", "720p", 2000)
        with contextlib.redirect_stdout(io.StringIO()) as log, self.assertRaises(gate.GateError):
            await gate.send_sequence(respond, self.queue, entries)
        self.assertEqual([f["cmd_id"] for f in self.frames], [0xE1, 0x47])
        self.assertNotIn("SENSITIVE", log.getvalue())
        self.assertNotIn(b"SENSITIVE".hex(), log.getvalue())

    async def test_stream_set_echo_is_bound_to_the_requested_property_and_value(self):
        start = gate.start_entries("192.168.1.12", "fixture", "fixture", "480p", 1500)[-1]
        stop = gate.live.build_sequence("", stop_only=True)[0]
        for entry, other in ((start, stop), (stop, start)):
            for payload, accepted in ((b"\0", True), (b"\0" + entry["payload"], True),
                                      (b"\0" + other["payload"], False), (b"\0\x01", False),
                                      (b"\x01" + entry["payload"], False)):
                async def respond(raw):
                    gate.SyntheticCamera(self.queue).reply(gate.duml.parse(raw), payload)

                with self.subTest(step=entry["step"], reply=payload), contextlib.redirect_stdout(io.StringIO()):
                    if accepted:
                        await gate.send_sequence(respond, self.queue, [entry])
                    else:
                        with self.assertRaises(gate.GateError):
                            await gate.send_sequence(respond, self.queue, [entry])


class RehearsalTest(unittest.TestCase):
    def test_offline_uses_both_low_power_presets_and_never_selects_hardware(self):
        for name, byte, bitrate in (("480p", 0x47, 1000), ("720p", 4, 2000)):
            args = ["--resolution", name, "--bitrate-kbps", str(bitrate)]
            with patch.object(gate, "hardware", side_effect=AssertionError), contextlib.redirect_stdout(io.StringIO()) as log:
                self.assertEqual(gate.main(args), 0)
            self.assertIn("hardware=untested", log.getvalue())
            start = gate.start_entries("192.168.1.23", "ssid", "pass", name, bitrate)
            preset = start[2]["payload"][3:12]
            self.assertEqual(preset[0], byte)
            self.assertEqual(int.from_bytes(preset[1:3], "little"), bitrate)
            self.assertEqual(preset[3] & 1, 0)  # copy2SD
            self.assertEqual(preset[4:6], b"\x00\x02")  # fixed / 25 fps

    def test_conflicting_modes_or_unspecified_device_fail_before_io(self):
        for args in (["--execute"], ["--execute", "--dry-run"], ["--bitrate-kbps", "65537"],
                     ["--execute", "--i-understand-state-change", "--device", "fixture"]):
            with self.subTest(args=args), patch.object(gate, "hardware", side_effect=AssertionError), \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                gate.main(args)


if __name__ == "__main__":
    unittest.main()
