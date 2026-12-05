"""Offline unit tests for tools/openpocket_ctrl.py."""
import contextlib
import io
import json
import struct
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import duml  # noqa: E402
import openpocket_ctrl as C  # noqa: E402


class GimbalPayloads(unittest.TestCase):
    def test_recenter_payload_matches_djimimo_reset_action(self):
        # DJIMimo ResetGimbalAction: [0xFE work_mode_dont_change][return_center_cmd]
        self.assertEqual(C.build_gimbal_reset_payload("center").hex(), "fe01")
        self.assertEqual(C.build_gimbal_reset_payload("selfie").hex(), "fe02")
        self.assertEqual(C.build_gimbal_reset_payload("yaw-only").hex(), "fe06")
        with self.assertRaises(ValueError):
            C.build_gimbal_reset_payload("invalid")

    def test_angle_payload_matches_djimimo_0414_layout(self):
        # Relative yaw=+15.0 deg, pitch=-10.0 deg, roll ignored, dur=1.0 s
        pl = C.build_gimbal_angle_payload(yaw_deg=15.0, pitch_deg=-10.0, duration_s=1.0, absolute=False)
        self.assertEqual(len(pl), 8)
        yaw, roll, pitch, flags, dur = struct.unpack("<hhhBB", pl)
        self.assertEqual((yaw, roll, pitch), (150, 0, -100))
        self.assertEqual(flags, 0x04)  # roll_ignored=1 -> bit 2
        self.assertEqual(dur, 10)

    def test_angle_payload_absolute_mode(self):
        pl = C.build_gimbal_angle_payload(yaw_deg=0.0, pitch_deg=5.0, duration_s=1.5,
                                          absolute=True, roll_ignored=False)
        yaw, roll, pitch, flags, dur = struct.unpack("<hhhBB", pl)
        self.assertEqual((yaw, roll, pitch, flags, dur), (0, 0, 50, 0x01, 15))

    def test_speed_payload_matches_djimimo_040c_layout(self):
        pl = C.build_gimbal_speed_payload(yaw_dps=20.0, pitch_dps=-5.0, roll_dps=0.0, enable=True)
        self.assertEqual(len(pl), 8)
        ax0, ax1, pitch, ctrl, res = struct.unpack("<hhhBB", pl)
        self.assertEqual((ax0, ax1, pitch, ctrl, res), (0, 200, -50, 0xC1, 0))
        pl_stop = C.build_gimbal_speed_payload(0.0, 0.0, 0.0, enable=False)
        self.assertEqual(pl_stop, b"\x00" * 8)

    def test_parse_real_pocket3_0405_telemetry(self):
        # Real Pocket 3 04/05 payload captured over RNDIS UDP:9004 (2026-11-29)
        sample = bytes.fromhex(
            "31f91100f2ff40007e0300014fb90c0100000000eaf87303"
            "5665a93cd207f8bdc41033bedf157a3f000000000000000000"
        )
        pos = C.parse_gimbal_position(sample)
        self.assertEqual(pos["pitch_deg"], -174.3)
        self.assertEqual(pos["roll_deg"], 1.7)
        self.assertEqual(pos["yaw_deg"], -1.4)
        self.assertEqual(pos["yaw_rel_deg"], 89.4)
        self.assertEqual(pos["gimbal_mode"], 1)
        self.assertFalse(pos["motor_ready"])
        q = pos["quaternion"]
        self.assertAlmostEqual(sum(v * v for v in q), 1.0, places=3)


class DryRunCLI(unittest.TestCase):
    def test_dry_run_builds_valid_duml_frames(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = C.main(["--dry-run", "--recenter", "center", "--angle", "15", "-5", "1.0"])
        self.assertEqual(rc, 0)
        data = json.loads(buf.getvalue())
        self.assertTrue(data["dry_run"])
        self.assertEqual(len(data["actions"]), 2)
        f0 = duml.parse(bytes.fromhex(data["actions"][0]["frame_hex"]))
        self.assertEqual((f0["sender"], f0["receiver"], f0["cmd_set"], f0["cmd_id"]), (0x02, 0x04, 0x04, 0x4C))
        self.assertEqual(f0["payload"].hex(), "fe01")
        f1 = duml.parse(bytes.fromhex(data["actions"][1]["frame_hex"]))
        self.assertEqual((f1["sender"], f1["receiver"], f1["cmd_set"], f1["cmd_id"]), (0x02, 0x04, 0x04, 0x14))
        self.assertEqual(len(f1["payload"]), 8)


if __name__ == "__main__":
    unittest.main()
