#!/usr/bin/env python3
"""Pocket 3 (HG212) livestream control: offline frame builder + dry-run planner.

Why this exists
---------------
The project already proved (2026-11-29) that Pocket 3 can push ~25 fps H.264 plus
48 kHz built-in-mic audio over RTMP after joining a LAN as a STA client -- but the
start-up sequence was still performed by hand inside DJI Mimo on an iPhone. That
makes the whole "wireless companion" architecture depend on a vendor app.

This module reconstructs the *documented* livestream command sequence from two
independent public sources, so the same sequence can later be driven by our own
controller (or reviewed offline before any device session):

  1. Moblin (eerimoq/moblin, MIT) -- open-source DJI Osmo controller. Supplies
     byte-exact payload layouts and DUML framing for the Osmo camera family.
     Pinned commit 6f9c3366d46355d2d932309ef7e5310a80462e0e.
  2. opencapture.org "Pocket 3 livestream" -- third-party BLE capture on a real
     Pocket 3, documenting the observed opcodes, receivers and the accepted
     1080p/25/Auto preset bytes.

What is solid, and what is not
------------------------------
Verified against official DJIMimo (iOS ARM64 disassembly), ac204 DUSS C headers
(duml_cmd_camera.h / duml_cmd_dm368.h), and live Pocket 3 (01.07.05.01) RNDIS
UDP:9004 readback (2026-11-29):
    02/E1 -> 0x08  payload 1A                 enter livestream mode (01 = exit)
    07/47 -> 0x07  [len]SSID[len]PASS         join Wi-Fi network (STA)
    08/78 -> 0x08  version-00 form            configure RTMP + 9B encoder preset
    02/8E -> 0x08  01 01 1a 00 01 <01|00>     6-byte TLV start (01) / stop (00)

Notes from live hardware + disassembly verification:
    * 0x08 (DUSS_MB_HOST_HDVE_AIR idx=0) is ONLY routed on mobile sessions
      (sender=0x02 over RNDIS UDP:9004 / Wi-Fi / BLE), NOT on USB if4
      (sender=0x0a). Read-only 08/79(00) -> 0x08 over RNDIS UDP:9004 returns
      the camera's stored 9-byte preset and RTMP URL.
    * 9-byte preset layout (DJIMimo HandHeldLiveStreamingLogic::SetLiveStreamingParams):
        [0]    video_resolution (0x0A=1080p, 0x04=720p, 0x47=480p)
        [1..2] bitrate_kbps (u16le)
        [3]    copy2SD(bit0) | (FOVType << 1)   (0x02 = FOVType=1, copy2SD=0)
        [4]    bitrate_adaptive(bit0)           (0x00 = fixed, 0x01 = Auto)
        [5]    fps (0x02=25, 0x03=30)
        [6..8] reserved (00 00 00)
      Note: 08/79(00) readback echoes [3]=00 and [5]=00 on Pocket 3 01.07.05.01.
    * 02/8E uses DUSS_MSG_CAM_PARAM_OPTION_t + DUSS_MSG_CAM_PARAM_TLV_t:
      [op_type=0x01 SET][op_num=0x01][param_id=0x001A u16le][len=0x01][ctrl].
      DJIMimo StartLiveStreaming sends ctrl=0x01; StopLiveStreaming sends ctrl=0x00.

Safety
------
* Default mode is offline (--dry-run): prints the plan and frame hex, never
  imports bleak, never opens a radio or USB handle.
* --read-status is pure read-only over USB RNDIS UDP:9004 (192.168.42.2:9004,
  sender=0x02): queries 00/01, 08/79(00), 02/8E GET, and 07/19 + 07/44 without
  writing state, switching modes, or touching Mac Wi-Fi.
* --execute additionally requires --i-understand-state-change. It only writes
  to the camera's BLE write characteristic; it does not flash, mount, or write
  SD/partitions.
* Wi-Fi credentials and RTMP endpoints use hidden prompts or a private pipe.
  Never pass these values in process arguments. Plans and status omit them.

Usage
-----
    python3 -B tools/hg212_livestream.py --dry-run
    python3 -B tools/hg212_livestream.py --dry-run --json plan.json
    python3 -B tools/hg212_livestream.py --read-status
    python3 -B tools/hg212_livestream.py --dry-run --credentials-stdin
    # stdin JSON object with rtmp, ssid and password fields
    python3 -B tools/hg212_livestream.py --execute --i-understand-state-change --wifi
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import struct
import sys
import warnings

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import duml  # noqa: E402

# --- DUSS host addresses (recovered from Moblin targets and Pocket 3 captures) ---
ADDR_APP = 0x02
ADDR_WIFI = 0x07
ADDR_STREAM = 0x08      # dm368: RTMP / encoder / livestream mode

# --- command coordinates ---
CMD_ENTER_LIVESTREAM = (ADDR_STREAM, 0x02, 0xE1)   # 02/E1 -> 0x08
CMD_WIFI_CREDENTIALS = (ADDR_WIFI, 0x07, 0x47)     # 07/47 -> 0x07
CMD_RTMP_CONFIGURE = (ADDR_STREAM, 0x08, 0x78)     # 08/78 -> 0x08
CMD_LIVE_PARAM = (ADDR_STREAM, 0x02, 0x8E)         # 02/8E -> 0x08

LIVE_PARAM_ID = 0x001A
LIVE_PARAM_OP_GET = 0x00
LIVE_PARAM_OP_SET = 0x01
LIVE_PARAM_START = 0x01
LIVE_PARAM_STOP = 0x00
MODE_PROFILE_VIDEO_NORMAL = 0x01
MODE_PROFILE_LIVESTREAM = 0x1A

# Resolution / fps encodings as used by the osmo camera family.
RESOLUTION_BYTES = {"480p": 0x47, "720p": 0x04, "1080p": 0x0A}
FPS_BYTES = {25: 0x02, 30: 0x03}

# Preset byte 4 meaning resolved from DJIMimo SetLiveStreamingParams + duml_cmd_camera.h.
PRESET_NOTE = (
    "preset[4]: bitrate_adaptive (0x00 = fixed bitrate [Moblin], 0x01 = adaptive/Auto "
    "[DJIMimo / Pocket 3 capture & 08/79 readback])."
)

# Flags for the three-byte DUML type field, as produced by the DJI apps.
FLAG_REQUEST = 0x40


def pack_string(value: str) -> bytes:
    """Length-prefixed UTF-8 string: [len u8][bytes]."""
    raw = value.encode("utf-8")
    if len(raw) > 0xFF:
        raise ValueError("string too long for single-byte length prefix")
    return bytes([len(raw)]) + raw


def pack_url(url: str) -> bytes:
    """Length-prefixed URL with one trailing pad byte: [len u8][0][bytes]."""
    raw = url.encode("utf-8")
    if len(raw) > 0xFF:
        raise ValueError("url too long for single-byte length prefix")
    return bytes([len(raw), 0x00]) + raw


def build_preset(resolution: str = "1080p", fps: int = 25, bitrate_kbps: int = 6000,
                 preset_byte4: int = 0x01) -> bytes:
    """Nine-byte encoder preset: res, bitrate(u16le), 02, X, fps, 00 00 00."""
    if resolution not in RESOLUTION_BYTES:
        raise ValueError(f"unsupported resolution {resolution!r}")
    if fps not in FPS_BYTES:
        raise ValueError(f"unsupported fps {fps!r}")
    if preset_byte4 not in (0x00, 0x01):
        raise ValueError("preset_byte4 must be 0x00 (Moblin) or 0x01 (observed Pocket 3)")
    return bytes([
        RESOLUTION_BYTES[resolution],
        bitrate_kbps & 0xFF,
        (bitrate_kbps >> 8) & 0xFF,
        0x02,
        preset_byte4,
        FPS_BYTES[fps],
        0x00, 0x00, 0x00,
    ])


def build_enter_livestream_payload() -> bytes:
    """02/E1 payload: single byte 0x1A puts the camera into livestream mode."""
    return bytes([MODE_PROFILE_LIVESTREAM])


def build_exit_livestream_payload() -> bytes:
    """02/E1 payload: single byte 0x01 exits livestream back to normal video mode."""
    return bytes([MODE_PROFILE_VIDEO_NORMAL])


def build_wifi_payload(ssid: str, password: str) -> bytes:
    """07/47 payload: packed SSID followed by packed password."""
    return pack_string(ssid) + pack_string(password)


def build_rtmp_payload(rtmp_url: str, preset: bytes) -> bytes:
    """08/78 payload, version 00 (Pocket 3 family).

    Layout: [version=00][body_len u16le][preset 9B][url_len u16le][url]
    body_len counts preset + url_len + url, but not the version byte nor itself.
    """
    if len(preset) != 9:
        raise ValueError("preset must be exactly 9 bytes")
    url = rtmp_url.encode("utf-8")
    body = preset + struct.pack("<H", len(url)) + url
    return b"\x00" + struct.pack("<H", len(body)) + body


def parse_rtmp_setting_reply(payload: bytes) -> dict:
    """Decode an 08/79 (SH_GET_LIVE_STREAMING_SETTING_INFO) version-00 reply.

    Wire layout (DUSS_MSG_GET_DM368_LIVE_STREAMING_SETTING_INFO_t):
      [ret_code u8][version u8][body_len u16le][preset 9B][url_len u16le][url...]
    """
    if len(payload) < 4:
        raise ValueError(f"08/79 reply too short: {len(payload)} bytes")
    ret_code = payload[0]
    version = payload[1]
    body_len = struct.unpack_from("<H", payload, 2)[0]
    out = {
        "ret_code": ret_code,
        "version": version,
        "body_len": body_len,
    }
    body = payload[4:4 + body_len]
    if ret_code != 0 or version != 0 or len(body) < 11:
        out["raw_body_hex"] = body.hex()
        return out
    preset = body[:9]
    url_len = struct.unpack_from("<H", body, 9)[0]
    url_bytes = body[11:11 + url_len]
    res_map = {v: k for k, v in RESOLUTION_BYTES.items()}
    fps_map = {v: k for k, v in FPS_BYTES.items()}
    out.update({
        "preset_hex": preset.hex(),
        "resolution_byte": preset[0],
        "resolution": res_map.get(preset[0], f"0x{preset[0]:02x}"),
        "bitrate_kbps": struct.unpack_from("<H", preset, 1)[0],
        "copy2sd": bool(preset[3] & 1),
        "fov_type": preset[3] >> 1,
        "bitrate_adaptive": bool(preset[4] & 1),
        "fps_byte": preset[5],
        "fps": fps_map.get(preset[5], preset[5]),
        "url_len": url_len,
        "rtmp_url": url_bytes.decode("utf-8", errors="replace"),
    })
    return out


def public_rtmp_status(payload: bytes) -> dict:
    """Only the public settings are suitable for terminals and diagnostic files."""
    try:
        decoded = parse_rtmp_setting_reply(payload)
    except ValueError:
        return {"available": False}
    keys = ("ret_code", "version", "resolution", "bitrate_kbps", "copy2sd",
            "fov_type", "bitrate_adaptive", "fps")
    return {key: decoded[key] for key in keys if key in decoded}


def build_live_param_payload(start: bool) -> bytes:
    """02/8E payload (DUSS_MSG_CAM_PARAM_OPTION_t + DUSS_MSG_CAM_PARAM_TLV_t).

    DJIMimo HandHeldLiveStreamingLogic::ControlLiveStreaming packs 6 bytes:
      [op_type=0x01 SET][op_num=0x01][param_id=0x001A u16le][len=0x01][ctrl]
    where StartLiveStreaming passes ctrl=0x01 and StopLiveStreaming passes ctrl=0x00.
    """
    ctrl = LIVE_PARAM_START if start else LIVE_PARAM_STOP
    return struct.pack("<BBHBB", LIVE_PARAM_OP_SET, 1, LIVE_PARAM_ID, 1, ctrl)


def build_live_param_get_payload(param_id: int = LIVE_PARAM_ID) -> bytes:
    """Read-only 02/8E GET payload: [op_type=0x00 GET][op_num=0x01][param_id u16le]."""
    return struct.pack("<BBH", LIVE_PARAM_OP_GET, 1, param_id)


def build_sequence(rtmp_url: str, ssid: str = "", password: str = "",
                   resolution: str = "1080p", fps: int = 25,
                   bitrate_kbps: int = 6000, preset_byte4: int = 0x01,
                   stop_only: bool = False) -> list[dict]:
    """Ordered livestream frames. Without credentials only the stop path is planned."""
    seq: list[dict] = []
    if stop_only:
        receiver, cs, ci = CMD_LIVE_PARAM
        seq.append({
            "step": "stop_stream",
            "sender": ADDR_APP, "receiver": receiver,
            "cmd_set": cs, "cmd_id": ci,
            "payload": build_live_param_payload(False),
            "note": "02/8E TLV SET param 0x001A len=1 val=00 (StopLiveStreaming)",
        })
        receiver, cs, ci = CMD_ENTER_LIVESTREAM
        seq.append({
            "step": "exit_livestream_mode",
            "sender": ADDR_APP, "receiver": receiver,
            "cmd_set": cs, "cmd_id": ci,
            "payload": build_exit_livestream_payload(),
            "note": "02/E1 payload 01 (SwitchLiveStreamingMode(false))",
        })
        return seq

    preset = build_preset(resolution, fps, bitrate_kbps, preset_byte4)

    receiver, cs, ci = CMD_ENTER_LIVESTREAM
    seq.append({
        "step": "enter_livestream_mode",
        "sender": ADDR_APP, "receiver": receiver,
        "cmd_set": cs, "cmd_id": ci,
        "payload": build_enter_livestream_payload(),
        "note": "02/E1 payload 1A -> dm368 mode 26",
    })

    if ssid:
        receiver, cs, ci = CMD_WIFI_CREDENTIALS
        seq.append({
            "step": "join_wifi",
            "sender": ADDR_APP, "receiver": receiver,
            "cmd_set": cs, "cmd_id": ci,
            "payload": build_wifi_payload(ssid, password),
            "note": "07/47 packed ssid + packed password; reply 00 00 on success",
            "secret": True,
        })

    receiver, cs, ci = CMD_RTMP_CONFIGURE
    seq.append({
        "step": "configure_rtmp",
        "secret": True,
        "sender": ADDR_APP, "receiver": receiver,
        "cmd_set": cs, "cmd_id": ci,
        "payload": build_rtmp_payload(rtmp_url, preset),
        "note": f"08/78 version-00 form; {PRESET_NOTE}",
    })

    receiver, cs, ci = CMD_LIVE_PARAM
    seq.append({
        "step": "start_stream",
        "sender": ADDR_APP, "receiver": receiver,
        "cmd_set": cs, "cmd_id": ci,
        "payload": build_live_param_payload(True),
        "note": "02/8E TLV SET param 0x001A len=1 val=01 (StartLiveStreaming)",
    })
    return seq


def frame_for(entry: dict, seq_num: int = 0x8C00) -> bytes:
    return duml.build(entry["sender"], entry["receiver"], seq_num, FLAG_REQUEST,
                      entry["cmd_set"], entry["cmd_id"], entry["payload"])


def redact(entry: dict) -> dict:
    """Copy of a plan entry with the payload rendered as hex (secret payloads masked)."""
    out = dict(entry)
    payload = out.pop("payload", b"")
    if out.get("secret"):
        out["payload_hex"] = "<redacted>"
    else:
        out["payload_hex"] = payload.hex()
    return out


def print_plan(entries: list[dict], as_json: bool = False) -> None:
    rendered = []
    for i, entry in enumerate(entries):
        frame = frame_for(entry, 0x8C00 + i)
        rendered.append({
            **redact(entry),
            "seq": f"0x{0x8C00 + i:04x}",
            "frame_hex": "<redacted>" if entry.get("secret") else frame.hex(),
            "frame_len": None if entry.get("secret") else len(frame),
        })
    if as_json:
        print(json.dumps({"frames": rendered, "preset_note": PRESET_NOTE}, ensure_ascii=False, indent=2))
        return
    print("DRY-RUN: no radio is opened, nothing is sent.\n")
    for row in rendered:
        tag = f"{row['cmd_set']:02X}/{row['cmd_id']:02X}"
        print(f"[{row['step']}]  app 02 -> {row['receiver']:02X}  {tag}  seq={row['seq']}  len={row['frame_len']}")
        print(f"    note       : {row['note']}")
        print(f"    payload    : {row.get('payload_hex', '<redacted>')}")
        print(f"    frame      : {row['frame_hex']}")
    print(f"\n{PRESET_NOTE}")


def _consume_duml_buffer(buf: bytearray) -> list[dict]:
    """Parse complete DUML frames from buf and remove consumed prefix in place."""
    frames: list[dict] = []
    consumed = 0
    for frame, end_pos in duml.stream_frames(bytes(buf)):
        frames.append(frame)
        consumed = end_pos
    if consumed:
        del buf[:consumed]
    elif len(buf) > 2048:
        sof = buf.rfind(duml.SOF)
        del buf[:sof if sof >= 0 else len(buf)]
    return frames


def read_status_rndis(session: int = 0x56A0, local_port: int = 51030,
                      timeout_s: float = 1.5, transport=None) -> dict:
    """Read-only livestream & Wi-Fi status query over USB RNDIS UDP:9004 (sender=0x02).

    Sends ONLY read-only DUML queries:
      * 0x08 00/01 (dm368 livestream host version)
      * 0x08 08/79(00) (SH_GET_LIVE_STREAMING_SETTING_INFO)
      * 0x08 02/8E GET 0x1C (LIVE_STREAMING_RUNNING_STATE)
      * 0x07 07/19 (get_country_code) & 07/44 (get_frequency)
    Never modifies camera state, never touches Mac Wi-Fi, never writes flash/SD.
    """
    import time
    import rndis_datalink as rd
    import udp_datalink as ud

    owns_transport = transport is None
    if owns_transport:
        transport = rd.LibusbRndisTransport()

    try:
        host_mac, host_ip, target_ip = rd.DEFAULT_HOST_MAC, rd.DEFAULT_HOST_IP, rd.DEFAULT_TARGET_IP
        target_mac = rd.initialize(transport)
        ident = [1]

        def send_udp(payload: bytes) -> None:
            ident[0] += 1
            ip = rd.build_udp_ipv4(host_ip, target_ip, local_port, 9004, payload, ident=ident[0])
            transport.send_eth(rd.build_eth(target_mac, host_mac, rd.ETH_TYPE_IPV4, ip))

        send_udp(ud.build_default_handshake_datagram(session, 0))
        deadline = time.monotonic() + timeout_s
        handshake_ok = False
        while time.monotonic() < deadline and not handshake_ok:
            for raw in transport.recv_eth(timeout_ms=60):
                packet = rd.camera_datagram(raw, target_mac, local_port)
                if packet:
                    hdr = rd.session_header(packet, session)
                    if hdr and (hdr["pkt_type"] & 0x7F) == ud.PKT_HANDSHAKE:
                        handshake_ok = True
                        break
        if not handshake_ok:
            raise RuntimeError("UDP:9004 handshake timed out over USB RNDIS")

        queries = [
            ("dm368_version", ADDR_STREAM, 0x00, 0x01, b""),
            ("rtmp_setting", ADDR_STREAM, 0x08, 0x79, b"\x00"),
            ("running_state", ADDR_STREAM, 0x02, 0x8E, build_live_param_get_payload(0x001C)),
            ("wifi_country", ADDR_WIFI, 0x07, 0x19, b""),
            ("wifi_frequency", ADDR_WIFI, 0x07, 0x44, b""),
        ]
        seq_map: dict[int, tuple[str, int, int, int]] = {}
        dseq = 0x7900
        udp_seq = 0x0010
        counter = 1
        for key, rcv, cs, ci, pl in queries:
            dseq = (dseq + 1) & 0xFFFF
            seq_map[dseq] = (key, rcv, cs, ci)
            frame = duml.build(ADDR_APP, rcv, dseq, FLAG_REQUEST, cs, ci, pl)
            send_udp(ud.build_datagram(ud.PKT_DUML, session, udp_seq, 0x0008, counter, frame))
            udp_seq = (udp_seq + 8) & 0xFFFF
            counter = (counter + 1) & 0xFFFF
            time.sleep(0.05)

        raw_replies: dict[str, dict] = {}
        end = time.monotonic() + timeout_s
        while time.monotonic() < end and len(raw_replies) < len(queries):
            for raw in transport.recv_eth(timeout_ms=50):
                packet = rd.camera_datagram(raw, target_mac, local_port)
                if not packet:
                    continue
                hdr = rd.session_header(packet, session)
                if not hdr or (hdr["pkt_type"] & 0x7F) not in (ud.PKT_RX_WINDOW, ud.PKT_DUML):
                    continue
                for f, _ in duml.stream_frames(packet):
                    if f["seq"] in seq_map and (f["flags"] & 0x80):
                        k, sender, cs, ci = seq_map[f["seq"]]
                        if (f["sender"], f["receiver"], f["cmd_set"], f["cmd_id"]) != (sender, ADDR_APP, cs, ci):
                            continue
                        raw_replies[k] = {
                            "sender": f"0x{f['sender']:02x}",
                            "flags": f"0x{f['flags']:02x}",
                            "cmd": f"{f['cmd_set']:02X}/{f['cmd_id']:02X}",
                            "ret_code": f["payload"][0] if f["payload"] else None,
                            "_payload": f["payload"],
                        }

        result: dict = {
            "transport": "usb-rndis-udp9004",
            "read_only": True,
            "handshake_ok": True,
            "replies": {},
        }
        for k, info in raw_replies.items():
            pl = info.pop("_payload")
            if k == "rtmp_setting":
                info["decoded"] = public_rtmp_status(pl)
            elif k == "wifi_country" and len(pl) >= 4 and pl[0] == 0:
                info["country"] = pl[2:4].decode("ascii", errors="replace")
            result["replies"][k] = info
        return result
    finally:
        if owns_transport:
            transport.close()


# --------------------------------------------------------------------------- #
# Execution path (BLE). Only reachable with explicit acknowledgement.
# --------------------------------------------------------------------------- #

NOTIFY_CHAR = "0000fff4-0000-1000-8000-00805f9b34fb"
WRITE_CHAR = "0000fff5-0000-1000-8000-00805f9b34fb"


async def _run_ble(entries: list[dict], device_name: str, wait_s: float) -> int:
    import asyncio
    try:
        from bleak import BleakClient, BleakScanner
    except ImportError:
        print("bleak is required for --execute; install it in an isolated environment.", file=sys.stderr)
        return 2

    found = await BleakScanner.discover(timeout=10.0)
    target = next((d for d in found if d.name and device_name in d.name), None)
    if target is None:
        print(f"device matching {device_name!r} not found; nothing sent.", file=sys.stderr)
        return 3

    replies: list[dict] = []
    buf = bytearray()

    def on_notify(_char, data):
        buf.extend(data)
        replies.extend(_consume_duml_buffer(buf))

    async with BleakClient(target.address, timeout=90) as client:
        for uuid in (NOTIFY_CHAR, WRITE_CHAR):
            try:
                await client.start_notify(uuid, on_notify)
            except Exception:
                pass
        try:
            await client.write_gatt_char(NOTIFY_CHAR, b"\x01\x00", response=False)
        except Exception:
            pass
        await asyncio.sleep(0.3)

        wake = duml.build(ADDR_APP, 0xF0, 0x802B, FLAG_REQUEST, 0x00, 0x2B, b"\x04\x00")
        await client.write_gatt_char(WRITE_CHAR, wake, response=False)
        await asyncio.sleep(0.6)

        for i, entry in enumerate(entries):
            frame = frame_for(entry, 0x8C00 + i)
            await client.write_gatt_char(WRITE_CHAR, frame, response=False)
            print(f"sent {entry['step']} ({entry['cmd_set']:02X}/{entry['cmd_id']:02X}, {len(frame)}B)")
            await asyncio.sleep(wait_s)

    for frame in replies:
        print(f"reply: {frame['cmd_set']:02X}/{frame['cmd_id']:02X}")
    return 0


def private_inputs(args, parser) -> tuple[str, str, str]:
    if args.stop_only:
        return "", "", ""
    example = "rtmp://192.0.2.1:1935/live/pocket"
    rtmp, ssid, password = "", "", ""
    if args.credentials_stdin:
        if sys.stdin.isatty():
            parser.error("--credentials-stdin requires a private pipe")
        try:
            raw = sys.stdin.read(4097)
            if len(raw) > 4096:
                raise ValueError
            obj = json.loads(raw)
            if (not isinstance(obj, dict) or obj.keys() - {"rtmp", "ssid", "password"}
                    or not all(isinstance(v, str) for v in obj.values())):
                raise ValueError
            rtmp, ssid, password = (obj.get(k, "") for k in ("rtmp", "ssid", "password"))
        except (ValueError, RecursionError):
            parser.error("expected a short JSON object containing rtmp, ssid and password strings")
    elif args.execute or args.wifi:
        # getpass normally falls back to echoing on an unsuitable terminal.
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                if args.execute:
                    rtmp = getpass.getpass("RTMP URL: ")
                if args.wifi:
                    ssid = getpass.getpass("Wi-Fi SSID: ")
                    password = getpass.getpass("Wi-Fi password: ")
        except (getpass.GetPassWarning, OSError, EOFError):
            parser.error("hidden terminal input unavailable, use --credentials-stdin with a private pipe")
    if not args.execute and not rtmp:
        rtmp = example
    if not rtmp.startswith(("rtmp://", "rtmps://")) or not rtmp.split("://", 1)[1]:
        parser.error("an explicit RTMP URL is required for streaming")
    if (args.wifi or password) and not ssid:
        parser.error("Wi-Fi SSID required")
    try:
        for value, limit in ((rtmp, 255), (ssid, 32), (password, 255)):
            if len(value.encode("utf-8")) > limit or any(ord(c) < 32 for c in value):
                raise ValueError
    except ValueError:
        parser.error("invalid private input length or encoding")
    return rtmp, ssid, password


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Pocket 3 livestream frame builder (offline by default).",
        formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False,
    )
    parser.add_argument("--dry-run", action="store_true", help="print plan and frames only (default)")
    parser.add_argument("--read-status", action="store_true",
                        help="read-only query of 0x08 (08/79, 02/8E GET) and 0x07 over USB RNDIS UDP:9004")
    parser.add_argument("--execute", action="store_true", help="send frames over BLE")
    parser.add_argument("--i-understand-state-change", action="store_true",
                        help="required with --execute: this changes camera network/livestream state")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--wifi", action="store_true", help="prompt privately for SSID and Wi-Fi password")
    source.add_argument("--credentials-stdin", action="store_true",
                        help="read a private JSON object with rtmp, ssid and password fields from a pipe")
    parser.add_argument("--resolution", default="1080p", choices=sorted(RESOLUTION_BYTES))
    parser.add_argument("--fps", type=int, default=25, choices=sorted(FPS_BYTES))
    parser.add_argument("--bitrate-kbps", type=int, default=6000)
    parser.add_argument("--preset-byte4", type=lambda v: int(v, 0), default=0x01,
                        help="bitrate_adaptive: 0x00 = fixed (Moblin), 0x01 = adaptive/Auto (DJIMimo default)")
    parser.add_argument("--stop-only", action="store_true",
                        help="plan only the 02/8E stop (val=00) + 02/E1 exit (01) frames")
    parser.add_argument("--device-name", default="OsmoPocket3", help="BLE name substring for --execute")
    parser.add_argument("--wait", type=float, default=1.5, help="seconds between BLE frames")
    parser.add_argument("--json", help="write the dry-run plan or --read-status output as JSON to this path")
    argv = list(sys.argv[1:] if argv is None else argv)
    if any(arg.split("=", 1)[0] in ("--rtmp", "--password", "--ssid") for arg in argv):
        parser.error("private values in arguments are unsupported, use --credentials-stdin or hidden prompts")
    args = parser.parse_args(argv)
    if args.dry_run and (args.execute or args.read_status):
        parser.error("--dry-run cannot perform device operations")

    if args.execute and args.read_status:
        parser.error("--execute and --read-status are mutually exclusive")
    if args.execute and not args.i_understand_state_change:
        parser.error("--execute requires --i-understand-state-change")

    if args.read_status:
        status = read_status_rndis()
        print(json.dumps(status, ensure_ascii=False, indent=2))
        if args.json:
            with open(args.json, "w", encoding="utf-8") as fh:
                json.dump(status, fh, ensure_ascii=False, indent=2)
        return 0

    rtmp, ssid, password = private_inputs(args, parser)
    entries = build_sequence(
        rtmp_url=rtmp, ssid=ssid, password=password,
        resolution=args.resolution, fps=args.fps,
        bitrate_kbps=args.bitrate_kbps, preset_byte4=args.preset_byte4,
        stop_only=args.stop_only,
    )

    if not args.execute:
        print_plan(entries, as_json=False)
        if args.json:
            # Secret frames are written as null rather than a placeholder so that a
            # machine-readable plan can never be mistaken for "payload included".
            frames = []
            for i, entry in enumerate(entries):
                row = {**redact(entry)}
                if entry.get("secret"):
                    row["payload_hex"] = None
                    row["frame_hex"] = None
                else:
                    row["frame_hex"] = frame_for(entry, 0x8C00 + i).hex()
                frames.append(row)
            payload = {"frames": frames, "preset_note": PRESET_NOTE}
            with open(args.json, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=2)
            print(f"\nplan written to {args.json}")
        return 0

    import asyncio
    return asyncio.run(_run_ble(entries, args.device_name, args.wait))


if __name__ == "__main__":
    sys.exit(main())
