#!/usr/bin/env python3
"""Bounded RTMP v3 publishing receiver for OpenPocket.

Passes AAC/AVC tag bodies directly to an already-built native decoder over
an anonymous pipe. No listening socket or child process in rehearsal mode.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import hmac
import io
import ipaddress
import math
import os
from pathlib import Path
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import time

LAN = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)


def private_address(value):
    try:
        address = ipaddress.IPv4Address(value)
    except ValueError:
        address = None
    if address is None or not any(address in network for network in LAN):
        raise argparse.ArgumentTypeError("use the existing receiver interface's RFC 1918 IPv4 address")
    return str(address)


def publisher_tag(session_id, address):
    """Bind the accepted TCP peer to this trial without logging the address."""
    if not re.fullmatch(r"[0-9a-f]{32}", session_id):
        raise ValueError("invalid publisher session")
    packed = ipaddress.IPv4Address(private_address(address)).packed
    return hmac.digest(bytes.fromhex(session_id), b"gate0-publisher\x00" + packed, "sha256").hex()


class ProtocolError(ValueError):
    """Static diagnostics only. Incoming AMF fields can contain credentials."""


class ReceiverStopped(Exception):
    pass


def stop_receiver(_signal, _frame):
    raise ReceiverStopped()


MAX_MESSAGE = 4 * 1024 * 1024
MAX_BUFFERED = 8 * 1024 * 1024
MAX_CHANNELS = 32
MAX_CHUNK = 64 * 1024
ACK_WINDOW = 256 * 1024
IDLE_TIMEOUT = 12
NEGOTIATE_TIMEOUT = 15


def u24(n):
    return n.to_bytes(3, "big")


def amf_encode(value):
    """Small AMF0 response vocabulary. Outgoing properties are fixed locally."""
    if value is None:
        return b"\x05"
    if isinstance(value, bool):
        return b"\x01" + bytes([value])
    if isinstance(value, (float, int)):
        return b"\x00" + struct.pack(">d", value)
    if isinstance(value, str):
        raw = value.encode("utf8")
        return b"\x02" + struct.pack(">H", len(raw)) + raw
    if isinstance(value, dict):
        out = bytearray(b"\x03")
        for key, v in value.items():
            name = key.encode("ascii")
            out.extend(struct.pack(">H", len(name)) + name + amf_encode(v))
        return bytes(out) + b"\x00\x00\x09"
    raise TypeError("unsupported server AMF value")


def amf_values(data):
    """Parse bounded command metadata; audio/video payloads bypass this decoder."""
    if len(data) > 32768:
        raise ProtocolError("command too large")
    stream = io.BytesIO(data)

    def read(n):
        chunk = stream.read(n)
        if len(chunk) != n:
            raise ProtocolError("truncated AMF")
        return chunk

    def text(n):
        try:
            return read(n).decode("utf8")
        except UnicodeError:
            raise ProtocolError("invalid AMF string") from None

    count = 0

    def value(depth=0):
        nonlocal count
        count += 1
        if count > 512 or depth > 8:
            raise ProtocolError("AMF nesting or element limit")
        tag = read(1)[0]
        if tag == 0:
            return struct.unpack(">d", read(8))[0]
        if tag == 1:
            return bool(read(1)[0])
        if tag in (5, 6):
            return None
        if tag in (2, 12):
            return text(int.from_bytes(read(2 if tag == 2 else 4), "big"))
        if tag in (3, 8):
            if tag == 8:
                read(4)  # ECMA arrays may have a non-authoritative count.
            obj = {}
            while True:
                length = int.from_bytes(read(2), "big")
                if length == 0:
                    if read(1) != b"\x09":
                        raise ProtocolError("invalid AMF object end")
                    return obj
                name = text(length)
                if name in obj:
                    raise ProtocolError("duplicate AMF property")
                obj[name] = value(depth + 1)
        if tag == 10:
            n = int.from_bytes(read(4), "big")
            if n > 512:
                raise ProtocolError("AMF array limit")
            return [value(depth + 1) for _ in range(n)]
        raise ProtocolError("unsupported AMF command value")

    fields = []
    while stream.tell() < len(data):
        fields.append(value())
    return fields


@dataclass
class ChunkStream:
    timestamp: int
    delta: int
    length: int
    kind: int
    stream_id: int
    extended: bool
    body: bytearray = field(default_factory=bytearray)
    partial: bool = False
    started: float = 0
    received_ms: float | None = None


class ChunkReader:
    def __init__(self, input_clock=None):
        self.input_clock = input_clock
        self.received_ms = None
        self.size = 128
        self.channels = {}
        self.buffered = 0

    def abort(self, channel):
        old = self.channels.pop(channel, None)
        if old:
            self.buffered -= len(old.body)

    def next(self, read):
        """Consume exactly one chunk, allowing interleaved chunk streams."""
        first = read(1)[0]
        first_ms = self.input_clock() if self.input_clock else None
        fmt, channel = first >> 6, first & 63
        if channel == 0:
            channel = 64 + read(1)[0]
        elif channel == 1:
            channel = 64 + int.from_bytes(read(2), "little")
        prev = self.channels.get(channel)
        if fmt and prev is None:
            raise ProtocolError("compressed first chunk")
        if prev and prev.partial and fmt != 3:
            raise ProtocolError("unfinished message replaced")
        if fmt != 3:
            stamp = int.from_bytes(read(3), "big")
            length = int.from_bytes(read(3), "big") if fmt < 2 else prev.length
            kind = read(1)[0] if fmt < 2 else prev.kind
            stream = int.from_bytes(read(4), "little") if fmt == 0 else prev.stream_id
            extended = stamp == 0xffffff
            if extended:
                stamp = int.from_bytes(read(4), "big")
            timestamp = stamp if fmt == 0 else (prev.timestamp + stamp) & 0xffffffff
            if length > MAX_MESSAGE or (channel not in self.channels and len(self.channels) >= MAX_CHANNELS):
                raise ProtocolError("RTMP message or channel limit")
            state = ChunkStream(timestamp, stamp, length, kind, stream, extended)
            self.channels[channel] = state
        else:
            state = prev
            if state.extended:
                read(4)
            if not state.partial:
                state.timestamp = (state.timestamp + state.delta) & 0xffffffff
        if not state.partial:
            state.started = time.monotonic()
            state.received_ms = first_ms
        elif time.monotonic() - state.started > IDLE_TIMEOUT:
            raise ProtocolError("partial message timeout")
        n = min(self.size, state.length - len(state.body))
        if self.buffered + n > MAX_BUFFERED:
            raise ProtocolError("RTMP buffer limit")
        state.body.extend(read(n))
        self.buffered += n
        state.partial = len(state.body) != state.length
        if state.partial:
            return None
        body = bytes(state.body)
        state.body = bytearray()
        self.buffered -= len(body)
        self.received_ms = state.received_ms
        return state.kind, state.stream_id, state.timestamp, body


def message(kind, body, *, stream=0, channel=2, size=128):
    head = bytes([channel]) + bytes(3) + u24(len(body)) + bytes([kind]) + struct.pack("<I", stream)
    return head + bytes([0xc0 | channel]).join(body[n:n+size] for n in range(0, len(body), size))


class DecoderPipe:
    """Bound back-pressure: a stalled decoder cannot retain the live socket forever."""
    def __init__(self, path):
        self.proc = subprocess.Popen([path, "--execute", "--i-understand-state-change"],
                                     stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, bufsize=0)
        try:
            os.set_blocking(self.proc.stdin.fileno(), False)
        except BaseException:
            self.proc.stdin.close()
            self.proc.kill()
            self.proc.wait()
            raise

    def feed(self, kind, stamp, body):
        fd = self.proc.stdin.fileno()
        deadline = time.monotonic() + 3
        for segment in (struct.pack(">BII", kind, stamp, len(body)), body):
            data = memoryview(segment)
            while data:
                left = deadline - time.monotonic()
                if left <= 0 or not select.select([], [fd], [], left)[1]:
                    raise ProtocolError("decoder back-pressure timeout")
                try:
                    n = os.write(fd, data)
                except BlockingIOError:
                    continue
                data = data[n:]

    def close(self):
        self.proc.stdin.close()
        try:
            status = self.proc.wait(1)
        except (ReceiverStopped, KeyboardInterrupt, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.wait()
            raise ProtocolError("decoder shutdown timeout") from None
        if status:
            raise ProtocolError("native decoder failed")


class Publisher:
    def __init__(self, conn, start_decoder, *, session_seconds=3600, chunk_reader=None):
        self.conn = conn
        self.start_decoder = start_decoder
        self.decoder = None
        self.chunk = chunk_reader if chunk_reader is not None else ChunkReader()
        self.tx_size = 128
        self.window = ACK_WINDOW
        self.received = self.acked = 0
        self.handshaken = self.connected = self.created = self.published = self.done = False
        self.negotiation_deadline = time.monotonic() + NEGOTIATE_TIMEOUT
        # Gate 0 trials retain a hard cap. Continuous receivers still enforce
        # negotiation, idle-read and partial-message deadlines independently.
        self.session_deadline = math.inf if session_seconds is None else time.monotonic() + session_seconds

    def read(self, n):
        data = bytearray()
        deadline = time.monotonic() + IDLE_TIMEOUT
        pinged = False
        while len(data) < n:
            now = time.monotonic()
            if now >= min(deadline, self.session_deadline) or (not self.published and now >= self.negotiation_deadline):
                raise ProtocolError("publisher timed out")
            try:
                part = self.conn.recv(n - len(data))
            except socket.timeout:
                if self.handshaken and not pinged:
                    self.control(4, struct.pack(">HI", 6, int(now * 1000) & 0xffffffff))
                    pinged = True
                continue
            if not part:
                raise EOFError
            data.extend(part)
            self.received += len(part)
            if self.handshaken and self.received - self.acked >= self.window:
                self.control(3, struct.pack(">I", self.received & 0xffffffff))
                self.acked = self.received
        return bytes(data)

    def control(self, kind, body):
        self.conn.sendall(message(kind, body, size=self.tx_size))

    def command(self, *args, stream=0):
        body = b"".join(amf_encode(v) for v in args)
        self.conn.sendall(message(20, body, stream=stream, channel=3, size=self.tx_size))

    def handshake(self):
        if self.read(1) != b"\x03":
            raise ProtocolError("RTMP v3 required")
        c1 = self.read(1536)
        clock = struct.pack(">I", int(time.monotonic() * 1000) & 0xffffffff)
        s1 = clock + bytes(4) + os.urandom(1528)
        self.conn.sendall(b"\x03" + s1 + c1[:4] + clock + c1[8:])
        c2 = self.read(1536)
        if c2[:4] != s1[:4] or c2[8:] != s1[8:]:
            raise ProtocolError("RTMP simple handshake mismatch")
        self.handshaken = True

    def commands(self, stream, data):
        args = amf_values(data)
        if (len(args) < 3 or not isinstance(args[0], str)
                or type(args[1]) is not float or not math.isfinite(args[1])):
            raise ProtocolError("malformed command")
        cmd, tid, obj = args[:3]
        if cmd == "connect":
            if self.connected or stream != 0 or not isinstance(obj, dict) or obj.get("app") != "live":
                raise ProtocolError("expected the live application")
            self.control(5, struct.pack(">I", ACK_WINDOW))
            self.control(6, struct.pack(">IB", ACK_WINDOW, 2))
            self.control(1, struct.pack(">I", 4096))
            self.tx_size = 4096
            self.command("_result", tid, {"fmsVer": "FMS/3,5,7,7009", "capabilities": 31},
                         {"level": "status", "code": "NetConnection.Connect.Success",
                          "description": "Connected", "objectEncoding": 0})
            self.connected = True
            return
        if not self.connected:
            raise ProtocolError("connect required")
        if cmd in ("releaseStream", "FCPublish", "getStreamLength") and stream == 0:
            self.command("_result", tid, None, 0 if cmd == "getStreamLength" else None)
        elif cmd == "createStream" and stream == 0 and not self.created:
            self.command("_result", tid, None, 1)
            self.created = True
        elif cmd == "publish":
            if (self.published or not self.created or stream != 1 or len(args) < 4 or args[3] != "pocket"
                    or (len(args) > 4 and args[4] != "live")):
                raise ProtocolError("expected one live/pocket publisher")
            self.decoder = self.start_decoder()
            self.control(4, struct.pack(">HI", 0, 1))
            self.command("onStatus", 0, None, {"level": "status", "code": "NetStream.Publish.Start",
                                              "description": "Publishing"}, stream=1)
            self.published = True
        elif cmd in ("deleteStream", "closeStream", "FCUnpublish") and self.published:
            self.done = True

    def handle(self, kind, stream, stamp, data):
        if kind in (1, 2, 3, 4, 5, 6) and stream != 0:
            raise ProtocolError("invalid control message stream")
        if kind == 1:
            if len(data) != 4 or not 1 <= int.from_bytes(data, "big") <= MAX_CHUNK:
                raise ProtocolError("unsupported input chunk size")
            self.chunk.size = int.from_bytes(data, "big")
        elif kind == 2:
            if len(data) != 4:
                raise ProtocolError("invalid abort message")
            self.chunk.abort(int.from_bytes(data, "big"))
        elif kind == 4:
            if len(data) < 2:
                raise ProtocolError("invalid user control")
            if data[:2] == b"\0\x06" and len(data) == 6:
                self.control(4, b"\0\x07" + data[2:])
        elif kind == 5:
            if len(data) != 4 or not int.from_bytes(data, "big"):
                raise ProtocolError("invalid acknowledgement window")
            self.window = min(ACK_WINDOW, int.from_bytes(data, "big"))
        elif kind in (17, 20):
            if kind == 17 and data[:1] != b"\0":
                raise ProtocolError("unsupported AMF3 command encoding")
            self.commands(stream, data[1:] if kind == 17 else data)
        elif kind in (8, 9):
            if not self.published or stream != 1:
                raise ProtocolError("media outside published stream")
            if ((kind == 8 and (len(data) < 2 or data[0] >> 4 != 10))
                    or (kind == 9 and (len(data) < 5 or data[0] & 15 != 7))):
                raise ProtocolError("expected AAC and AVC")
            self.decoder.feed(kind, stamp, data)

    def run(self):
        try:
            self.handshake()
            while not self.done:
                before = self.received
                try:
                    item = self.chunk.next(self.read)
                except EOFError:
                    if self.published and before == self.received and not self.chunk.buffered:
                        # Some cameras stop by closing TCP between messages. The
                        # monitor independently requires the completed b/m/r/e marks.
                        return
                    raise
                if item:
                    self.handle(*item)
        finally:
            if self.decoder:
                self.decoder.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="show the plan without I/O (default)")
    mode.add_argument("--execute", action="store_true")
    ap.add_argument("--i-understand-state-change", action="store_true")
    ap.add_argument("--bind", type=private_address, help="existing receiver RFC 1918 IPv4 address")
    ap.add_argument("--port", type=int, default=1935)
    ap.add_argument("--accept-seconds", type=int, default=240, help="bounded wait for one publisher (1–3600)")
    ap.add_argument("--decoder", help="absolute path to the compiled Swift Gate 0 decoder")
    ap.add_argument("--peer-session", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    if not 1 <= args.port <= 65535:
        ap.error("invalid port")
    if not 1 <= args.accept_seconds <= 3600:
        ap.error("invalid wait time")
    if not args.execute:
        print("dry-run: RTMP v3 live/pocket, single H.264/AAC publisher to native decoder over stdin")
        return 0
    if not args.i_understand_state_change or not args.bind or not args.decoder:
        ap.error("--execute requires --i-understand-state-change, --bind, --decoder")
    decoder = Path(args.decoder)
    if not decoder.is_absolute() or not decoder.is_file() or not os.access(decoder, os.X_OK):
        ap.error("decoder must be an existing executable at an absolute path")
    if args.peer_session is not None:
        if not re.fullmatch(r"[0-9a-f]{32}", args.peer_session):
            ap.error("invalid monitor session")
        try:
            private_pipe = stat.S_ISFIFO(os.fstat(sys.stdout.fileno()).st_mode)
        except (OSError, ValueError):
            private_pipe = False
        if not private_pipe:
            ap.error("monitor metadata requires a private stdout pipe")
    previous_handler = signal.signal(signal.SIGTERM, stop_receiver)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind((args.bind, args.port))
            listener.listen(1)
            listener.settimeout(args.accept_seconds)
            print("Gate 0 RTMP listening; waiting for one publisher", file=sys.stderr, flush=True)
            conn, (address, _) = listener.accept()
        with conn:
            private_address(address)
            if args.peer_session:
                print("gate-peer", publisher_tag(args.peer_session, address), flush=True)
            conn.settimeout(2)
            Publisher(conn, lambda: DecoderPipe(str(decoder))).run()
        return 0
    except EOFError:
        print("Gate 0 incomplete RTMP handshake or truncated message", file=sys.stderr)
        return 1
    except (ReceiverStopped, KeyboardInterrupt):
        return 130
    except ProtocolError as exc:
        print(f"Gate 0 RTMP: {exc}", file=sys.stderr)
    except (OSError, argparse.ArgumentTypeError):
        print("Gate 0 socket or decoder unavailable", file=sys.stderr)
    finally:
        signal.signal(signal.SIGTERM, previous_handler)
    return 2


if __name__ == "__main__":
    sys.exit(main())
