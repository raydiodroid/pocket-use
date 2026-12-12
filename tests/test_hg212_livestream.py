"""Offline checks for the Pocket 3 livestream frame builder.

These pin the byte layout reconstructed from two public sources (Moblin pinned
commit + the opencapture.org Pocket 3 capture notes). They do NOT establish that
the camera accepts every frame; that needs a device session.
"""
import contextlib
import importlib.util
import io
import json
import struct
import sys
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import duml  # noqa: E402
import hg212_livestream as L  # noqa: E402


class PayloadLayout(unittest.TestCase):
    def test_enter_livestream_payload(self):
        self.assertEqual(L.build_enter_livestream_payload(), b"\x1a")

    def test_preset_default_matches_observed_capture(self):
        # Captured Pocket 3 frame: 0A 70 17 02 01 02 00 00 00
        self.assertEqual(L.build_preset("1080p", 25, 6000),
                         bytes.fromhex("0a7017020102000000"))

    def test_preset_moblin_variant_is_one_byte_apart(self):
        moblin = L.build_preset("1080p", 25, 6000, preset_byte4=0x00)
        observed = L.build_preset("1080p", 25, 6000, preset_byte4=0x01)
        self.assertEqual(moblin.hex(), "0a7017020002000000")
        diffs = [i for i, (a, b) in enumerate(zip(moblin, observed)) if a != b]
        self.assertEqual(diffs, [4])

    def test_preset_rejects_unknown_byte4_and_fps(self):
        with self.assertRaises(ValueError):
            L.build_preset(preset_byte4=0x02)
        with self.assertRaises(ValueError):
            L.build_preset(fps=24)
        with self.assertRaises(ValueError):
            L.build_preset("4k")

    def test_rtmp_payload_version00_body_length(self):
        url = "rtmp://192.0.2.1:1935/live/pocket"
        preset = L.build_preset()
        payload = L.build_rtmp_payload(url, preset)
        self.assertEqual(payload[0], 0x00)
        body_len = struct.unpack_from("<H", payload, 1)[0]
        self.assertEqual(body_len, len(payload) - 3)
        self.assertEqual(body_len, 9 + 2 + len(url))
        self.assertEqual(payload[3:12], preset)
        url_len = struct.unpack_from("<H", payload, 12)[0]
        self.assertEqual(url_len, len(url))
        self.assertEqual(payload[14:], url.encode())

    def test_live_param_payload(self):
        # DJIMimo ControlLiveStreaming: 6-byte TLV [op=01][num=01][id=001a][len=01][ctrl]
        self.assertEqual(L.build_live_param_payload(True).hex(), "01011a000101")
        self.assertEqual(L.build_live_param_payload(False).hex(), "01011a000100")
        self.assertEqual(L.build_live_param_get_payload(0x1C).hex(), "00011c00")

    def test_exit_livestream_payload(self):
        self.assertEqual(L.build_exit_livestream_payload(), b"\x01")

    def test_parse_rtmp_setting_reply_synthetic(self):
        url = b"rtmp://192.0.2.1:1935/live/pocket"
        body = bytes.fromhex("0a7017000100000000") + struct.pack("<H", len(url)) + url
        sample = struct.pack("<BBH", 0, 0, len(body)) + body
        decoded = L.parse_rtmp_setting_reply(sample)
        self.assertEqual(decoded["ret_code"], 0)
        self.assertEqual(decoded["version"], 0)
        self.assertEqual(decoded["resolution"], "1080p")
        self.assertEqual(decoded["bitrate_kbps"], 6000)
        self.assertTrue(decoded["bitrate_adaptive"])
        self.assertEqual(decoded["rtmp_url"], "rtmp://192.0.2.1:1935/live/pocket")

    def test_consume_duml_buffer_trims_and_preserves_tail(self):
        f1 = duml.build(0x08, 0x02, 0x0001, 0x80, 0x08, 0x79, b"\x00")
        f2 = duml.build(0x07, 0x02, 0x0002, 0xC0, 0x07, 0x44, b"\x00\x01\x01")
        buf = bytearray(f1 + f2[:5])
        got1 = L._consume_duml_buffer(buf)
        self.assertEqual(len(got1), 1)
        self.assertEqual(got1[0]["cmd_id"], 0x79)
        self.assertEqual(bytes(buf), f2[:5])
        buf.extend(f2[5:])
        got2 = L._consume_duml_buffer(buf)
        self.assertEqual(len(got2), 1)
        self.assertEqual(got2[0]["cmd_id"], 0x44)
        self.assertEqual(len(buf), 0)

    def test_wifi_payload_is_two_packed_strings(self):
        payload = L.build_wifi_payload("ab", "xyz")
        self.assertEqual(payload, b"\x02ab\x03xyz")

    def test_pack_string_rejects_overlong(self):
        with self.assertRaises(ValueError):
            L.pack_string("x" * 256)


class FrameCoordinates(unittest.TestCase):
    def test_sequence_shape_and_order(self):
        seq = L.build_sequence("rtmp://example/live/x", ssid="net", password="pw")
        steps = [e["step"] for e in seq]
        self.assertEqual(steps, ["enter_livestream_mode", "join_wifi", "configure_rtmp", "start_stream"])
        coords = [(e["cmd_set"], e["cmd_id"], e["receiver"]) for e in seq]
        self.assertEqual(coords, [(0x02, 0xE1, 0x08), (0x07, 0x47, 0x07),
                                  (0x08, 0x78, 0x08), (0x02, 0x8E, 0x08)])
        self.assertTrue(all(e["sender"] == 0x02 for e in seq))

    def test_no_credentials_means_no_join_step(self):
        seq = L.build_sequence("rtmp://example/live/x")
        self.assertEqual([e["step"] for e in seq],
                         ["enter_livestream_mode", "configure_rtmp", "start_stream"])

    def test_stop_only(self):
        seq = L.build_sequence("", stop_only=True)
        self.assertEqual([e["step"] for e in seq], ["stop_stream", "exit_livestream_mode"])
        self.assertEqual((seq[0]["cmd_set"], seq[0]["cmd_id"]), (0x02, 0x8E))
        self.assertEqual(seq[0]["payload"].hex(), "01011a000100")
        self.assertEqual((seq[1]["cmd_set"], seq[1]["cmd_id"]), (0x02, 0xE1))
        self.assertEqual(seq[1]["payload"].hex(), "01")

    def test_frames_parse_back_to_declared_coordinates(self):
        seq = L.build_sequence("rtmp://example/live/x")
        for i, entry in enumerate(seq):
            frame = L.frame_for(entry, 0x8C00 + i)
            parsed = duml.parse(frame)
            self.assertEqual(parsed["sender"], entry["sender"])
            self.assertEqual(parsed["receiver"], entry["receiver"])
            self.assertEqual(parsed["cmd_set"], entry["cmd_set"])
            self.assertEqual(parsed["cmd_id"], entry["cmd_id"])
            self.assertEqual(parsed["flags"], 0x40)
            self.assertEqual(parsed["payload"], entry["payload"])
            self.assertEqual(parsed["seq"], 0x8C00 + i)

    def test_enter_frame_hex_is_pinned(self):
        entry = L.build_sequence("rtmp://x")[0]
        self.assertEqual(L.frame_for(entry, 0x8C00).hex(), "550e04660208008c4002e11af795")


class DryRunSafety(unittest.TestCase):
    def _run(self, argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = L.main(argv)
        return rc, buf.getvalue()

    def test_dry_run_default_never_imports_bleak(self):
        self.assertNotIn("bleak", sys.modules)
        rc, out = self._run(["--dry-run"])
        self.assertEqual(rc, 0)
        self.assertIn("DRY-RUN", out)
        self.assertIn("02/E1", out)
        self.assertNotIn("bleak", sys.modules)

    def test_execute_requires_explicit_acknowledgement(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            L.main(["--execute"])
        self.assertEqual(ctx.exception.code, 2)

    def test_execute_and_read_status_are_mutually_exclusive(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            L.main(["--execute", "--i-understand-state-change", "--read-status"])
        self.assertEqual(ctx.exception.code, 2)

    def test_secret_payload_is_redacted_in_output(self):
        fixture = json.dumps({"ssid":"MyNet", "password":"supersecret", "rtmp":"rtmp://example.invalid/live/sample-only"})
        with patch("sys.stdin", io.StringIO(fixture)):
            rc, out = self._run(["--dry-run", "--credentials-stdin"])
        for value in ("supersecret", "sample-only"):
            self.assertNotIn(value, out)
            self.assertNotIn(value.encode().hex(), out)
        self.assertEqual(rc, 0)
        self.assertIn("07/47", out)
        self.assertNotIn("supersecret", out)
        self.assertNotIn(b"MyNet".hex(), out)
        self.assertIn("redacted", out)

    def test_removed_secret_flags_never_echo_values(self):
        for flag in ("--password", "--rtmp", "--ssid"):
            errors = io.StringIO()
            with contextlib.redirect_stderr(errors), self.assertRaises(SystemExit):
                L.main([flag, "private-argument"])
            self.assertNotIn("private-argument", errors.getvalue())

    def test_credentials_do_not_leak_through_bad_stdin_or_malformed_status(self):
        for text in ('{"password":"private-value"}', '{"ssid": "private-value"', '["private-value"]'):
            errors = io.StringIO()
            with patch("sys.stdin", io.StringIO(text)), contextlib.redirect_stderr(errors), self.assertRaises(SystemExit):
                L.main(["--credentials-stdin"])
            self.assertNotIn("private-value", errors.getvalue())
        status = L.public_rtmp_status(bytes.fromhex("01001000") + b"private-value")
        self.assertNotIn("raw_body_hex", status)
        self.assertNotIn("rtmp_url", status)

    def test_json_plan_marks_secret_frames(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "plan.json"
            with patch("sys.stdin", io.StringIO(json.dumps({"ssid":"MyNet", "password":"pw"}))):
                rc, _ = self._run(["--dry-run", "--credentials-stdin", "--json", str(path)])
            self.assertEqual(rc, 0)
            data = json.loads(path.read_text(encoding="utf-8"))
            by_step = {row["step"]: row for row in data["frames"]}
            self.assertIsNone(by_step["join_wifi"]["frame_hex"])
            self.assertIsNone(by_step["join_wifi"]["payload_hex"])
            self.assertIsNone(by_step["configure_rtmp"]["frame_hex"])
            self.assertIsNone(by_step["configure_rtmp"]["payload_hex"])
            self.assertIsNotNone(by_step["start_stream"]["frame_hex"])
            self.assertIn("preset_note", data)


if __name__ == "__main__":
    unittest.main()
