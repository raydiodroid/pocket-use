#!/usr/bin/env python3
"""OpenPocket standalone camera & gimbal controller for DJI Osmo Pocket 3 (HG212).

Reimplementation of the Pocket 3 control protocol recovered from:
  * Official iOS DJIMimo ARM64 disassembly (HandHeldLiveStreamingLogic,
    ResetGimbalAction, RotateByAngle 04/14, RotateBySpeed 04/0C,
    MotionControl 04/01, SW_Pro_Gnd UDP:9004 datalink)
  * Official DJI DUSS C headers (ac204 duml_cmd_gimbal.h, duml_cmd_camera.h,
    duml_cmd_dm368.h, duml_cmdset.h)
  * Live hardware telemetry & readback on Pocket 3 firmware 01.07.05.01

Transport
---------
Uses pure userspace USB RNDIS -> UDP:9004 (192.168.42.2:9004, sender=0x02) via
libusb, requiring NO DJI Mimo app, NO macOS RNDIS driver, and NO Mac Wi-Fi or
routing changes.

Safety
------
* Default mode is --dry-run (prints planned frames and decoded fields, never
  opens USB or sends packets).
* --status is strictly read-only (collects live 04/05 gimbal attitude, 02/80
  camera status, 00/01 versions, 08/79 RTMP config, and 07/19+07/44 Wi-Fi).
* Motion / control commands (--recenter, --selfie, --angle, --speed, --preview)
  require explicit --execute to transmit to hardware.
* Never flashes firmware, never mounts/writes SD card, never alters Mac Wi-Fi.
"""
from __future__ import annotations

import argparse
import json
import os
import struct
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import duml  # noqa: E402
import hg212_livestream as ls  # noqa: E402
import udp_datalink as ud  # noqa: E402

# --- Verified DUML host addresses on UDP:9004 (sender=0x02) ---
ADDR_APP = 0x02
ADDR_CAMERA = 0x01
ADDR_GIMBAL = 0x04
ADDR_WIFI = 0x07
ADDR_DM368_LIVE = 0x08
ADDR_VIDEO_ENC = 0x28

# --- Gimbal return-center modes (duml_cmd_gimbal.h:551) ---
GIMBAL_WORK_MODE_DONT_CHANGE = 0xFE
GIMBAL_WORK_MODE_FREE = 0x00
GIMBAL_WORK_MODE_FPV = 0x01
GIMBAL_WORK_MODE_YAW_FOLLOW = 0x02

RETURN_CENTER_MODES = {
    "center": 1,
    "selfie": 2,
    "pitch-and-yaw": 3,
    "pitch-only": 4,
    "roll-only": 5,
    "yaw-only": 6,
}

APP_PRESENCE_PAYLOAD = bytes.fromhex("170046237c415050000000000002")

# --- DUSS completion codes (duml_cmdset.h:93) ---
DUSS_RET_NAMES = {
    0x00: "OK",
    0x01: "ACK",
    0xD6: "FAILURE",
    0xD7: "BUSY",
    0xDD: "NOT_IMPLEMENTED",
    0xDF: "NOT_FOUND",
    0xE0: "INVALID_CMD",
    0xE1: "TIMEOUT",
    0xE3: "INVALID_PARAM",
    0xE4: "INVALID_STATE",
}


# --------------------------------------------------------------------------- #
# Pure packet builders & telemetry decoders (offline-testable)
# --------------------------------------------------------------------------- #

def build_gimbal_reset_payload(mode: str = "center",
                               work_mode: int = GIMBAL_WORK_MODE_DONT_CHANGE) -> bytes:
    """04/4C -> 0x04 (ResetGimbalAction, DJIMimo 0x101bad864..0x101badb50).

    Layout (DUSS_MSG_GIMBAL_SET_WORK_MODE_AND_RETURN_CENTER_t, 2 bytes):
      [work_mode u8][return_center_cmd u8]
    """
    if mode not in RETURN_CENTER_MODES:
        raise ValueError(f"unsupported recenter mode {mode!r}; expected one of {sorted(RETURN_CENTER_MODES)}")
    return struct.pack("<BB", work_mode & 0xFF, RETURN_CENTER_MODES[mode])


def build_gimbal_angle_payload(yaw_deg: float = 0.0, pitch_deg: float = 0.0,
                               roll_deg: float = 0.0, duration_s: float = 1.0,
                               absolute: bool = False,
                               yaw_ignored: bool = False,
                               roll_ignored: bool = True,
                               pitch_ignored: bool = False) -> bytes:
    """04/14 -> 0x04 (RotateByAngle / angle_ex, DJIMimo 0x101bafa1c..0x101bafab8).

    Layout (8 bytes):
      [yaw int16le (0.1 deg)][roll int16le (0.1 deg)][pitch int16le (0.1 deg)]
      [flags u8][duration u8 (0.1 s)]
    where flags = (1 if absolute else 0) | (yaw_ignored << 1)
                  | (roll_ignored << 2) | (pitch_ignored << 3).
    """
    if not (0.0 <= duration_s <= 25.0):
        raise ValueError("duration_s must be in [0.0, 25.0]")
    yaw_i = max(-1800, min(1800, int(round(yaw_deg * 10.0))))
    roll_i = max(-450, min(450, int(round(roll_deg * 10.0))))
    pitch_i = max(-1350, min(900, int(round(pitch_deg * 10.0))))
    flags = (
        (1 if absolute else 0)
        | ((1 if yaw_ignored else 0) << 1)
        | ((1 if roll_ignored else 0) << 2)
        | ((1 if pitch_ignored else 0) << 3)
    )
    dur_0p1s = max(1, min(255, int(round(duration_s * 10.0))))
    return struct.pack("<hhhBB", yaw_i, roll_i, pitch_i, flags, dur_0p1s)


def build_gimbal_speed_payload(yaw_dps: float = 0.0, pitch_dps: float = 0.0,
                               roll_dps: float = 0.0, enable: bool = True) -> bytes:
    """04/0C -> 0x04 (RotateBySpeed, live-verified on Pocket 3 01.07.05.01).

    Layout (8 bytes, matches 04/14 <yaw, roll, pitch> order):
      [yaw int16le (0.1 deg/s)][roll int16le (0.1 deg/s)][pitch int16le (0.1 deg/s)]
      [ctrl_flag u8 (0xC1 enable / 0x00 stop)][reserved u8 (0x00)]
    """
    yaw_i = max(-1800, min(1800, int(round(yaw_dps * 10.0))))
    roll_i = max(-1800, min(1800, int(round(roll_dps * 10.0))))
    pitch_i = max(-1800, min(1800, int(round(pitch_dps * 10.0))))
    ctrl = 0xC1 if enable else 0x00
    return struct.pack("<hhhBB", yaw_i, roll_i, pitch_i, ctrl, 0x00)


def parse_gimbal_position(payload: bytes) -> dict:
    """Decode 04/05 (DUSS_MSG_GIMBAL_POS_t, duml_cmd_gimbal.h:178)."""
    if len(payload) < 12:
        raise ValueError(f"04/05 payload too short: {len(payload)} bytes")
    pitch_raw, roll_raw, yaw_raw = struct.unpack_from("<hhh", payload, 0)
    ctrl = payload[6]
    roll_tune = struct.unpack_from("<b", payload, 7)[0]
    yaw_rel_raw = struct.unpack_from("<h", payload, 8)[0]
    flags = payload[10]
    ver = payload[11]
    out = {
        "pitch_deg": round(pitch_raw / 10.0, 1),
        "roll_deg": round(roll_raw / 10.0, 1),
        "yaw_deg": round(yaw_raw / 10.0, 1),
        "yaw_rel_deg": round(yaw_rel_raw / 10.0, 1),
        "roll_tune_deg": round(roll_tune / 10.0, 1),
        "close_loop_mode": bool(ctrl & 0x01),
        "motor_ready": bool(ctrl & 0x02),
        "base_stable": bool(ctrl & 0x04),
        "gimbal_resetting": bool(ctrl & 0x20),
        "gimbal_mode": (ctrl >> 6) & 0x03,
        "pitch_limit": bool(flags & 0x01),
        "roll_limit": bool(flags & 0x02),
        "yaw_limit": bool(flags & 0x04),
        "blocked": bool(flags & 0x40),
        "version": ver & 0x0F,
    }
    if len(payload) >= 40:
        qx, qy, qz, qw = struct.unpack_from("<ffff", payload, 24)
        out["quaternion"] = [round(qx, 4), round(qy, 4), round(qz, 4), round(qw, 4)]
    return out


def describe_ret_code(payload: bytes) -> str:
    if not payload:
        return "EMPTY"
    code = payload[0]
    return f"0x{code:02x} ({DUSS_RET_NAMES.get(code, 'UNKNOWN')})"


# --------------------------------------------------------------------------- #
# RNDIS UDP:9004 Live Session Controller
# --------------------------------------------------------------------------- #

class Pocket3RndisSession:
    """Lightweight userspace RNDIS -> UDP:9004 DUML session (sender=0x02)."""

    def __init__(self, session_id: int = 0x56C0, local_port: int | None = None, transport=None):
        import rndis_datalink as rd
        self.rd = rd
        self.session_id = session_id & 0xFFFF
        self.local_port = local_port if local_port is not None else (50000 + (os.getpid() % 10000))
        self._owns_transport = transport is None
        self.transport = transport if transport is not None else rd.LibusbRndisTransport()
        self.host_mac = rd.DEFAULT_HOST_MAC
        self.host_ip = rd.DEFAULT_HOST_IP
        self.target_ip = rd.DEFAULT_TARGET_IP
        self.target_mac = None
        self.ip_ident = 1
        self.udp_seq = 0x0010
        self.counter = 1
        self.duml_seq = 0x7A00
        self.ack_seq = 1
        self.rx_type2 = 0x0008
        self.rx_type3 = 0x0008
        self.peer_ack_tx = 0x0008
        self.telemetry: dict[tuple[int, int, int], bytes] = {}
        self.media_packets = 0
        self.media_bytes = 0
        self.media_start_frames = 0

    def __enter__(self) -> "Pocket3RndisSession":
        try:
            self.connect()
        except BaseException:
            self.close()
            raise
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def close(self) -> None:
        if self._owns_transport and self.transport is not None:
            self.transport.close()
            self.transport = None

    def _send_udp(self, payload: bytes) -> None:
        self.ip_ident = (self.ip_ident + 1) & 0xFFFF
        ip = self.rd.build_udp_ipv4(
            self.host_ip, self.target_ip, self.local_port, 9004, payload, ident=self.ip_ident
        )
        self.transport.send_eth(
            self.rd.build_eth(self.target_mac, self.host_mac, self.rd.ETH_TYPE_IPV4, ip)
        )

    def send_ack(self) -> None:
        self.ack_seq = (self.ack_seq + 1) & 0xFFFF
        dg = ud.build_status_ack_datagram(
            self.session_id,
            self.ack_seq,
            self.rx_type2,
            self.rx_type3,
            self.peer_ack_tx,
            (self.udp_seq - 8) & 0xFFFF,
        )
        self._send_udp(dg)

    def connect(self, timeout_s: float = 8.0) -> None:
        self.target_mac = self.rd.initialize(self.transport)
        hs = ud.build_default_handshake_datagram(self.session_id, 0)
        deadline = time.monotonic() + timeout_s
        next_hs = 0.0
        while time.monotonic() < deadline:
            now = time.monotonic()
            if now >= next_hs:
                self._send_udp(hs)
                next_hs = now + 0.35
            for raw in self.transport.recv_eth(timeout_ms=60):
                payload = self.rd.camera_datagram(raw, self.target_mac, self.local_port)
                if payload:
                    hdr = self.rd.session_header(payload, self.session_id)
                    if hdr and (hdr["pkt_type"] & 0x7F) == ud.PKT_HANDSHAKE:
                        return
        raise RuntimeError("UDP:9004 handshake timed out over USB RNDIS")

    def pump(self, duration_s: float = 0.4, match_seq: int | None = None,
             ack_interval_s: float = 0.08, expected=None) -> list[dict]:
        matched: list[dict] = []
        end = time.monotonic() + duration_s
        next_ack = time.monotonic() + ack_interval_s
        while time.monotonic() < end:
            for raw in self.transport.recv_eth(timeout_ms=30):
                payload = self.rd.camera_datagram(raw, self.target_mac, self.local_port)
                if not payload:
                    continue
                hdr = self.rd.session_header(payload, self.session_id)
                if not hdr:
                    continue
                pt = hdr["pkt_type"] & 0x7F
                if pt == ud.PKT_STATUS:
                    st = ud.parse_status_ack_body(payload)
                    if st:
                        self.peer_ack_tx = st["streams"][2][0]
                elif pt == ud.PKT_MEDIA:
                    self.media_packets += 1
                    self.media_bytes += len(payload)
                    if ((hdr["seq"] - self.rx_type2) & 0xFFFF) < 0x8000:
                        self.rx_type2 = hdr["seq"]
                    if b"\x00\x00\x01\xff" in payload[16:40]:
                        self.media_start_frames += 1
                elif pt == ud.PKT_RX_WINDOW:
                    if ((hdr["seq"] - self.rx_type3) & 0xFFFF) < 0x8000:
                        self.rx_type3 = hdr["seq"]

                if pt in (ud.PKT_STATUS, ud.PKT_RX_WINDOW, ud.PKT_DUML):
                    for f, _ in duml.stream_frames(payload):
                        if not (f["flags"] & 0x80):
                            self.telemetry[(f["sender"], f["cmd_set"], f["cmd_id"])] = f["payload"]
                        if match_seq is not None and f["seq"] == match_seq and (f["flags"] & 0x80):
                            if expected and (f["sender"], f["receiver"], f["cmd_set"], f["cmd_id"]) != expected:
                                continue
                            matched.append(f)
            if time.monotonic() >= next_ack:
                self.send_ack()
                next_ack = time.monotonic() + ack_interval_s
            if match_seq is not None and matched:
                break
        return matched

    def send_duml(self, receiver: int, cmd_set: int, cmd_id: int,
                  payload: bytes = b"", flags: int = 0x40,
                  wait_s: float = 0.6) -> dict | None:
        self.duml_seq = (self.duml_seq + 1) & 0xFFFF
        seq = self.duml_seq
        frame = duml.build(ADDR_APP, receiver, seq, flags, cmd_set, cmd_id, payload)
        dg = ud.build_datagram(
            ud.PKT_DUML, self.session_id, self.udp_seq, self.rx_type3, self.counter, frame
        )
        self.udp_seq = (self.udp_seq + 8) & 0xFFFF
        self.counter = (self.counter + 1) & 0xFFFF
        self._send_udp(dg)
        replies = self.pump(duration_s=wait_s, match_seq=seq, expected=(receiver, ADDR_APP, cmd_set, cmd_id))
        return replies[0] if replies else None


# --------------------------------------------------------------------------- #
# High-level actions & CLI
# --------------------------------------------------------------------------- #

def plan_action(args: argparse.Namespace) -> list[dict]:
    """Build the ordered DUML command list for dry-run inspection or execution."""
    actions: list[dict] = []
    if args.recenter:
        actions.append({
            "action": f"gimbal_recenter:{args.recenter}",
            "receiver": ADDR_GIMBAL,
            "cmd_set": 0x04,
            "cmd_id": 0x4C,
            "payload": build_gimbal_reset_payload(args.recenter),
        })
    if args.angle:
        yaw, pitch, dur = args.angle
        actions.append({
            "action": f"gimbal_angle(yaw={yaw},pitch={pitch},dur={dur}s,abs={args.absolute})",
            "receiver": ADDR_GIMBAL,
            "cmd_set": 0x04,
            "cmd_id": 0x14,
            "payload": build_gimbal_angle_payload(
                yaw_deg=yaw, pitch_deg=pitch, duration_s=dur, absolute=args.absolute
            ),
        })
    if args.speed:
        yaw_dps, pitch_dps = args.speed
        actions.append({
            "action": f"gimbal_speed(yaw={yaw_dps}dps,pitch={pitch_dps}dps)",
            "receiver": ADDR_GIMBAL,
            "cmd_set": 0x04,
            "cmd_id": 0x0C,
            "payload": build_gimbal_speed_payload(yaw_dps=yaw_dps, pitch_dps=pitch_dps, enable=True),
        })
    if args.preview_seconds > 0:
        actions.append({
            "action": f"start_liveview_h264({args.preview_seconds}s)",
            "receiver": ADDR_VIDEO_ENC,
            "cmd_set": 0x00,
            "cmd_id": 0x88,
            "payload": APP_PRESENCE_PAYLOAD,
        })
    return actions


def collect_status(sess: Pocket3RndisSession) -> dict:
    """Read-only hardware status snapshot."""
    sess.pump(duration_s=0.45)
    out: dict = {"read_only": True, "nodes": {}, "telemetry": {}}

    for name, rcv in [("camera", ADDR_CAMERA), ("gimbal", ADDR_GIMBAL),
                      ("wifi", ADDR_WIFI), ("dm368_live", ADDR_DM368_LIVE),
                      ("video_enc", ADDR_VIDEO_ENC)]:
        r = sess.send_duml(rcv, 0x00, 0x01, b"", wait_s=0.35)
        out["nodes"][name] = describe_ret_code(r["payload"]) if r else None

    r_rtmp = sess.send_duml(ADDR_DM368_LIVE, 0x08, 0x79, b"\x00", wait_s=0.4)
    if r_rtmp:
        out["rtmp_setting"] = ls.public_rtmp_status(r_rtmp["payload"])

    r_cc = sess.send_duml(ADDR_WIFI, 0x07, 0x19, b"", wait_s=0.35)
    if r_cc and len(r_cc["payload"]) >= 4 and r_cc["payload"][0] == 0:
        out["wifi_country"] = r_cc["payload"][2:4].decode("ascii", errors="replace")

    pos_raw = sess.telemetry.get((ADDR_GIMBAL, 0x04, 0x05))
    if pos_raw:
        out["telemetry"]["gimbal_0405"] = parse_gimbal_position(pos_raw)
    out["telemetry"]["camera_0280_received"] = (ADDR_CAMERA, 0x02, 0x80) in sess.telemetry
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="OpenPocket standalone Pocket 3 controller (RNDIS UDP:9004, dry-run by default).",
    )
    parser.add_argument("--dry-run", action="store_true", help="print planned DUML frames only (default)")
    parser.add_argument("--status", action="store_true", help="read-only hardware status & telemetry snapshot")
    parser.add_argument("--execute", action="store_true", help="transmit planned control commands to Pocket 3")
    parser.add_argument("--recenter", choices=sorted(RETURN_CENTER_MODES),
                        help="send 04/4C gimbal return-center / selfie command")
    parser.add_argument("--angle", nargs=3, type=float, metavar=("YAW_DEG", "PITCH_DEG", "DURATION_S"),
                        help="send 04/14 gimbal angle rotation (relative by default)")
    parser.add_argument("--absolute", action="store_true", help="use absolute angle mode for --angle")
    parser.add_argument("--speed", nargs=2, type=float, metavar=("YAW_DPS", "PITCH_DPS"),
                        help="send 04/0C gimbal speed burst (0.5s then auto-stop)")
    parser.add_argument("--preview-seconds", type=float, default=0.0,
                        help="pull live H.264 video stats via 02->28 00/88 for N seconds")
    parser.add_argument("--session", type=lambda s: int(s, 0), default=0x56C1, help="UDP:9004 session id")
    args = parser.parse_args(argv)

    if sum((args.dry_run, args.status, args.execute)) > 1:
        parser.error("choose a single mode: --dry-run, --status or --execute")
    actions = plan_action(args)

    if not args.status and not args.execute:
        plan = []
        for idx, a in enumerate(actions):
            frame = duml.build(ADDR_APP, a["receiver"], 0x7A01 + idx, 0x40,
                               a["cmd_set"], a["cmd_id"], a["payload"])
            plan.append({
                "action": a["action"],
                "receiver": f"0x{a['receiver']:02x}",
                "cmd": f"{a['cmd_set']:02X}/{a['cmd_id']:02X}",
                "payload_hex": a["payload"].hex(),
                "frame_hex": frame.hex(),
            })
        print(json.dumps({"dry_run": True, "actions": plan}, ensure_ascii=False, indent=2))
        return 0

    with Pocket3RndisSession(session_id=args.session) as sess:
        if args.status and not args.execute:
            print(json.dumps(collect_status(sess), ensure_ascii=False, indent=2))
            return 0

        report: dict = {"executed": True, "before": {}, "results": [], "after": {}}
        sess.pump(duration_s=0.4)
        pos_before = sess.telemetry.get((ADDR_GIMBAL, 0x04, 0x05))
        if pos_before:
            report["before"]["gimbal_0405"] = parse_gimbal_position(pos_before)

        for a in actions:
            if a["action"].startswith("start_liveview_h264"):
                r = sess.send_duml(a["receiver"], a["cmd_set"], a["cmd_id"], a["payload"], wait_s=0.5)
                sess.pump(duration_s=args.preview_seconds, ack_interval_s=0.05)
                report["results"].append({
                    "action": a["action"],
                    "reply": r["payload"].hex() if r else None,
                    "media_packets": sess.media_packets,
                    "media_bytes": sess.media_bytes,
                    "media_start_frames": sess.media_start_frames,
                })
            elif a["action"].startswith("gimbal_speed"):
                # Send bounded 0.5s speed burst at 10 Hz then explicit zero-speed stop
                replies = []
                try:
                    for _ in range(5):
                        r = sess.send_duml(a["receiver"], a["cmd_set"], a["cmd_id"], a["payload"], wait_s=0.1)
                        if r:
                            replies.append(r["payload"].hex())
                finally:
                    r_stop = sess.send_duml(
                        a["receiver"], a["cmd_set"], a["cmd_id"],
                        build_gimbal_speed_payload(0.0, 0.0, 0.0, enable=False), wait_s=0.25,
                    )
                report["results"].append({
                    "action": a["action"],
                    "burst_replies": replies[:2],
                    "stop_reply": r_stop["payload"].hex() if r_stop else None,
                })
            else:
                r = sess.send_duml(a["receiver"], a["cmd_set"], a["cmd_id"], a["payload"], wait_s=0.6)
                report["results"].append({
                    "action": a["action"],
                    "cmd": f"{a['cmd_set']:02X}/{a['cmd_id']:02X}",
                    "payload_hex": a["payload"].hex(),
                    "reply_hex": r["payload"].hex() if r else None,
                    "reply_status": describe_ret_code(r["payload"]) if r else "NO_REPLY",
                })
                sess.pump(duration_s=1.2)

        pos_after = sess.telemetry.get((ADDR_GIMBAL, 0x04, 0x05))
        if pos_after:
            report["after"]["gimbal_0405"] = parse_gimbal_position(pos_after)

        print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
