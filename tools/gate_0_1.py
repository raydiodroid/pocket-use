#!/usr/bin/env python3
"""Rehearse independent Pocket 3 pairing and low-power RTMP startup offline."""
import argparse
import asyncio
import getpass
import sys
import warnings

if __package__:
    from . import duml, hg212_livestream as live, hg212_rtmp_monitor as monitor
else:
    import duml
    import hg212_livestream as live
    import hg212_rtmp_monitor as monitor


# Same mobile registration as wifi_pair_full.py, without its credential queries.
REGISTER = b"APP" + bytes(5) + b"\x02" + bytes(8) + b"\x02\x08" + bytes(11)
PAIR_SEQ = 0x8092
PAIR_ID = "dsh-openpocket"
APP, WIFI = live.ADDR_APP, live.ADDR_WIFI


class GateError(Exception):
    """A control step could not be confirmed. Messages never contain payloads."""


async def prepare_ble(client, on_frame, *, arm=True):
    """Subscribe the independent DUML streams. Only live setup needs FFF4 arming."""
    rx = client.services.get_characteristic(live.NOTIFY_CHAR)
    tx = client.services.get_characteristic(live.WRITE_CHAR)
    if rx is None or tx is None or (arm and "write" not in rx.properties):
        raise GateError("FFF4 arming or FFF5 unavailable")
    notified = {"notify", "indicate"}
    if not notified.intersection(rx.properties):
        raise GateError("FFF4 notifications unavailable")
    buffers = {}

    def notify(char, data):
        buf = buffers[char.uuid]
        buf.extend(data)
        for frame in live._consume_duml_buffer(buf):
            on_frame(frame)

    for char in (rx, tx):
        if notified.intersection(char.properties):
            buffers[char.uuid] = bytearray()
            await asyncio.wait_for(client.start_notify(char, notify), timeout=10)
    if arm:
        await asyncio.wait_for(client.write_gatt_char(rx, b"\x01\x00", response=True), timeout=3)

    async def write(frame):
        if not 13 <= len(frame) <= 512 or duml.parse(frame)["total"] != len(frame):
            raise GateError("expected one DUML frame within the GATT write limit")
        short_write = ("write-without-response" in tx.properties
                       and len(frame) <= tx.max_write_without_response_size)
        if not short_write and "write" not in tx.properties:
            raise GateError("FFF5 cannot carry this full DUML frame")
        await asyncio.wait_for(client.write_gatt_char(tx, frame, response=not short_write), timeout=3)

    return write


async def receive(queue, sender, cs, ci, *, seq=None, reply=True, timeout=15, early_approval=None):
    async def match():
        while True:
            f = await queue.get()
            if f["version"] != 1:
                continue
            if (early_approval is not None
                    and (f["sender"], f["receiver"], f["cmd_set"], f["cmd_id"]) == (WIFI, APP, 7, 0x46)
                    and not f["flags"] & 0x80):
                # FFF4 and FFF5 callbacks can interleave. Only act on this
                # request after 07/45 explicitly requests on-camera approval.
                if early_approval and (f["payload"] != early_approval[0]["payload"]
                                       or f["seq"] != early_approval[0]["seq"]):
                    raise GateError("conflicting 07/46 camera pairing requests")
                early_approval[:] = [f]
            if ((f["sender"], f["receiver"], f["cmd_set"], f["cmd_id"]) == (sender, APP, cs, ci)
                    and bool(f["flags"] & 0x80) == reply and (seq is None or seq == f["seq"])):
                return f
    try:
        return await asyncio.wait_for(match(), timeout)
    except asyncio.TimeoutError:
        raise GateError(f"{cs:02X}/{ci:02X} timed out waiting for a matching frame") from None


async def pair(write, queue, *, delay=asyncio.sleep, require_new=False):
    await write(duml.build(APP, 0xF0, 0x802B, 0x40, 0, 0x2B, b"\x04\x00"))
    await delay(0.6)
    await write(duml.build(APP, 0x48, 0x8081, 0x40, 0, 0x81, REGISTER))
    await delay(0.6)
    print("07/45 pairing: confirm on the camera if prompted.", flush=True)
    await write(duml.build(APP, WIFI, PAIR_SEQ, 0x40, 7, 0x45,
                           live.pack_string(PAIR_ID) + live.pack_string("osmo")))
    early = []
    response = await receive(queue, WIFI, 7, 0x45, seq=PAIR_SEQ, early_approval=early)
    if response["payload"] == b"\x00\x01":
        if early:
            raise GateError("conflicting 07/45 and 07/46 camera pairing state")
        print("pairing=previously_paired")
        if require_new:
            raise GateError("first-pair evidence unavailable; stopping before Wi-Fi provisioning")
        return
    if response["payload"] != b"\x00\x02":
        raise GateError("07/45 pairing was refused or unrecognised")
    approval = early[0] if early else await receive(queue, WIFI, 7, 0x46, reply=False, timeout=25)
    if approval["payload"] != b"\x01":
        raise GateError("07/46 camera did not approve pairing")
    await write(duml.build(APP, WIFI, approval["seq"], 0xC0, 7, 0x46, b"\x00"))
    print("pairing=confirmed_on_camera")


async def send_sequence(write, queue, entries):
    for index, entry in enumerate(entries):
        seq = 0x8C00 + index
        cs, ci = entry["cmd_set"], entry["cmd_id"]
        print(f"{entry['step']} {cs:02X}/{ci:02X}", flush=True)
        await write(live.frame_for(entry, seq))
        frame = await receive(queue, entry["receiver"], cs, ci, seq=seq, timeout=30 if entry["step"] == "join_wifi" else 20)
        payload = frame["payload"]
        if entry["step"] == "join_wifi":
            ok = payload == b"\x00\x00"  # local source describes two status bytes
        else:
            ok = payload == b"\x00"
            if (cs, ci) == (2, 0x8E):
                ok |= payload == b"\x00" + entry["payload"]  # exact echo of this one SET TLV
        if not ok:
            status = f"0x{payload[0]:02X}" if payload else "empty"
            raise GateError(f"{entry['step']}: unconfirmed reply (first byte {status}, {len(payload)} B)")


class SyntheticCamera:
    """A deterministic peer for exercising the same control path in memory."""
    def __init__(self, queue):
        self.queue = queue

    def reply(self, request, payload, *, seq=None, flags=0x80, ci=None):
        raw = duml.build(request["receiver"], APP, request["seq"] if seq is None else seq,
                         flags, request["cmd_set"], request["cmd_id"] if ci is None else ci, payload)
        self.queue.put_nowait(duml.parse(raw))

    async def write(self, data):
        f = duml.parse(data)
        coord = f["cmd_set"], f["cmd_id"]
        if coord == (7, 0x45):
            self.reply(f, b"\x00\x02")
            self.reply(f, b"\x01", flags=0x40, seq=7, ci=0x46)
        elif coord == (7, 0x47):
            self.reply(f, b"\x00\x00")
        elif coord in ((2, 0xE1), (8, 0x78), (2, 0x8E)):
            self.reply(f, b"\x00")


def start_entries(receiver, ssid, password, resolution, bitrate):
    if not 1 <= len(ssid.encode()) <= 32:
        raise GateError("a 1–32 byte SSID is required")
    if len(password.encode()) > 255:
        raise GateError("network password exceeds the DUML string limit")
    return live.build_sequence(f"rtmp://{receiver}:1935/live/pocket", ssid, password,
                               resolution=resolution, fps=25, bitrate_kbps=bitrate, preset_byte4=0)


async def rehearsal(args):
    queue = asyncio.Queue()
    camera = SyntheticCamera(queue)
    print(f"OFFLINE synthetic BLE | {args.resolution} / 25 fps / {args.bitrate_kbps} kbps fixed")
    await pair(camera.write, queue, delay=lambda _: asyncio.sleep(0), require_new=args.require_new_pair)
    if not args.stop_only:
        entries = start_entries("192.0.2.1", "lab-fixture", "synthetic-only", args.resolution, args.bitrate_kbps)
        await send_sequence(camera.write, queue, entries)
    await send_sequence(camera.write, queue, live.build_sequence("", stop_only=True))
    print("rehearsal=complete hardware=untested media=unobserved")


async def hardware(args):
    if not args.execute or not args.i_understand_state_change:
        raise GateError("explicit execute and risk confirmation required")
    if not args.swift_ble:
        try:
            from bleak import BleakClient, BleakScanner
        except ImportError:
            raise GateError("use --swift-ble PATH on macOS or an interpreter with bleak") from None

    if args.stop_only:
        entries = live.build_sequence("", stop_only=True)
    else:
        if not sys.stdin.isatty():
            raise GateError("use an interactive terminal for private Wi-Fi input")
        with warnings.catch_warnings():
            # getpass must fail closed rather than falling back to echoed input.
            warnings.simplefilter("error", getpass.GetPassWarning)
            ssid = getpass.getpass("Camera destination SSID: ")
            password = getpass.getpass("Camera destination Wi-Fi password: ")
        entries = start_entries(args.receiver, ssid, password, args.resolution, args.bitrate_kbps)
    queue = asyncio.Queue()

    def on_frame(frame):
        if frame["receiver"] == APP and frame["sender"] in (WIFI, live.ADDR_STREAM):
            if (frame["cmd_set"], frame["cmd_id"]) in ((7, 0x45), (7, 0x46), (7, 0x47),
                                                       (2, 0xE1), (8, 0x78), (2, 0x8E)):
                queue.put_nowait(frame)

    if args.swift_ble:
        if __package__:
            from .gate0_corebluetooth import native_link
        else:
            from gate0_corebluetooth import native_link
        async with native_link(args.swift_ble, args.device, args.device_name, on_frame,
                               operation="stop" if args.stop_only else "start",
                               risk_confirmed=args.execute and args.i_understand_state_change) as write:
            await pair(write, queue, require_new=args.require_new_pair)
            await send_sequence(write, queue, entries)
        print("control_sequence=acknowledged | verify live RTMP and camera state separately")
        return

    device = args.device
    if args.device_name:
        found = await BleakScanner.discover(timeout=8.0)
        matches = [d for d in found if d.name == args.device_name]
        if len(matches) != 1:
            raise GateError("expected one matching advertising name; check camera identity")
        device = matches[0]
    async with BleakClient(device, timeout=20) as client:
        write = await prepare_ble(client, on_frame)
        await pair(write, queue, require_new=args.require_new_pair)
        await send_sequence(write, queue, entries)
    print("control_sequence=acknowledged | verify live RTMP and camera state separately")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="default: exercise synthetic pairing/start/stop")
    mode.add_argument("--execute", action="store_true", help="reserved for authorised device trials")
    p.add_argument("--i-understand-state-change", action="store_true")
    p.add_argument("--swift-ble", metavar="PATH", help="compiled hg212_gate0_ble helper (macOS, no bleak)")
    target = p.add_mutually_exclusive_group()
    target.add_argument("--device", help="specific Pocket 3 BLE address / CoreBluetooth UUID")
    target.add_argument("--device-name", help="exact advertised name, must match a single camera")
    p.add_argument("--receiver", type=monitor.private_address, help="receiver's existing private LAN IPv4")
    p.add_argument("--resolution", choices=("480p", "720p"), default="480p")
    p.add_argument("--bitrate-kbps", type=int, default=1500)
    p.add_argument("--stop-only", action="store_true")
    p.add_argument("--require-new-pair", action="store_true",
                   help="stop before network setup if the camera already trusts this pairing ID")
    args, unknown = p.parse_known_args(argv)
    if unknown:
        p.error("unknown argument; enter Wi-Fi details only at the hidden prompts")
    if args.stop_only and args.require_new_pair:
        p.error("--require-new-pair applies only to startup")
    if not 1000 <= args.bitrate_kbps <= 2000:
        p.error("Gate 0.1 bitrate must be 1000–2000 kbps")
    if args.execute and not (args.i_understand_state_change and (args.device or args.device_name)
                             and (args.stop_only or args.receiver)):
        p.error("--execute requires --i-understand-state-change, an explicit device, and (for start) --receiver")
    try:
        asyncio.run(hardware(args) if args.execute else rehearsal(args))
    except KeyboardInterrupt:
        print("Interrupted. Check physical camera state before attempting stop or exit.", file=sys.stderr)
        return 130
    except GateError as exc:
        print(f"Stopped: {exc}. Check camera state before another action.", file=sys.stderr)
        return 2
    except Exception as exc:
        # Some BLE backend exceptions contain write data or target identifiers.
        print(f"Aborted ({type(exc).__name__}); inspect camera and receiver state.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
