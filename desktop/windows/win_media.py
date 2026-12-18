"""Decode a verified publisher in memory using an operator-selected local FFmpeg executable."""
import argparse
import base64
from collections import OrderedDict
import ctypes
import sys
import io
import queue
import socket
import struct
import subprocess
import threading
import time

from gate0_rtmp_wire import ChunkReader, Publisher
from hg212_rtmp_monitor import private_address


# FFmpeg may unwrap the last minute of the 32-bit FLV clock into negative
# timestamps. Matroska cluster time is unsigned and block offsets are signed
# 16-bit milliseconds. Shift only the muxed timeline so even -60 s fits.
MUX_SHIFT_SECONDS = 60


def clock_ms():
    if sys.platform != 'win32':
        return time.perf_counter()*1000
    # The C++ GATT worker stamps from QPC with the same unshifted origin.
    count, frequency = ctypes.c_longlong(), ctypes.c_longlong()
    kernel = ctypes.windll.kernel32
    if not kernel.QueryPerformanceCounter(ctypes.byref(count)) or not kernel.QueryPerformanceFrequency(ctypes.byref(frequency)):
        raise OSError('Windows monotonic clock unavailable')
    return count.value*1000/frequency.value


def b64(data):
    return base64.b64encode(data).decode('ascii')


def exact(stream, n):
    first = stream.read(n)
    if len(first) == n:
        return first
    if not first:
        raise EOFError
    data = bytearray(first)
    while len(data) < n:
        block = stream.read(n - len(data))
        if not block:
            raise EOFError
        data.extend(block)
    return bytes(data)


def vint(stream, keep_marker=False):
    first = exact(stream, 1)[0]
    if not first:
        raise ValueError('Invalid EBML integer')
    width = 9 - first.bit_length()
    value = first if keep_marker else first ^ (1 << (8-width))
    for byte in exact(stream, width-1):
        value = value*256 + byte
    return None if not keep_marker and value == (1 << (7*width))-1 else value


def decoded_blocks(stream):
    # Our fixed Matroska muxer emits SimpleBlock or BlockGroup, with millisecond timecodes.
    cluster = None
    while True:
        try:
            tag = vint(stream, True)
        except EOFError:
            return
        size = vint(stream)
        if tag in (0x18538067, 0x1f43b675):  # Segment, Cluster
            if tag == 0x1f43b675:
                cluster = None
            continue
        if size is None or size > 8*1024*1024:
            raise ValueError('Oversize decoder element')
        body = exact(stream, size)
        if tag == 0xe7:
            cluster = int.from_bytes(body, 'big')
        if tag == 0xa0:
            group = io.BytesIO(body)
            while group.tell() < len(body):
                child, length = vint(group, True), vint(group)
                if length is None or length > len(body)-group.tell():
                    raise ValueError('Invalid block group')
                block = exact(group, length)
                if child == 0xa1:
                    tag, body = child, block
                    break
        if tag not in (0xa1, 0xa3):
            continue
        if cluster is None or len(body) < 4 or body[0] not in (129,130,131) or body[3] & 6:
            raise ValueError('Invalid decoder block')
        yield body[0] & 127, cluster + int.from_bytes(body[1:3], 'big', signed=True), body[4:]


class MediaDecoder:
    @staticmethod
    def command(executable):
        # One frame per 30 Hz slot. Allow 1/4 of a slot (8.3 ms) for FLV millisecond
        # rounding and Wi-Fi jitter while still capping 60 fps to 30 fps. Cap the
        # longest edge at 720 px (so portrait 720x1280 does not inflate to 640x1138)
        # and encode MJPEG with explicit -q:v 4 instead of FFmpeg's 200 kbps default.
        filters = ("[0:v]select='isnan(prev_selected_pts)+gt(floor((pts-start_pts)*TB*30+0.25),"
                   "floor((prev_selected_pts-start_pts)*TB*30+0.25))',split=2[a][b];"
                   "[a]scale='if(gte(iw,ih),min(720,iw),-2)':'if(gte(iw,ih),-2,min(720,ih))'[v];"
                   "[b]scale=16:9,format=gray[g]")
        # The decoder needs its own -threads before -i. Frame threading otherwise
        # queues many source frames on high-core hosts. Limit the interleaver to
        # roughly one AAC packet (microseconds) and flush short clusters (ms)
        # so PCM need not wait for the next selected JPEG and luma pair.
        return [executable, '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe',
            '-max_pixels', '2359296', '-probesize', '524288', '-analyzeduration', '500000',
            '-copyts', '-f', 'flv', '-threads', '1', '-i', 'pipe:0', '-filter_complex_threads', '1', '-filter_complex', filters,
            '-map','[v]','-c:v:0','mjpeg','-q:v','4','-map','[g]','-c:v:1','rawvideo','-map','0:a:0',
            # Preserve FLV's millisecond stamps on both tracks even if the AVC
            # sequence advertises a lower rate than the actual RTMP timestamps.
            '-c:a','pcm_s16le','-ar','48000','-ac','2','-enc_time_base:v','1:1000',
            '-fps_mode:v','passthrough','-threads','1',
            '-allow_raw_vfw','1','-live','1','-max_interleave_delta','20000','-cluster_time_limit','1',
            '-avoid_negative_ts','disabled','-output_ts_offset',str(MUX_SHIFT_SECONDS),
            '-flush_packets','1','-f','matroska','pipe:1']

    def __init__(self, executable, emit, maximum_delay=None, *, input_clock=None):
        self.emit, self.delay = emit, maximum_delay
        self.input_clock = input_clock or clock_ms
        self.arrivals = {8: OrderedDict(), 9: OrderedDict()}
        self.lock = threading.Lock()
        self.failed = threading.Event()
        self.proc = subprocess.Popen(self.command(executable), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL)
        self.inbox = queue.Queue(maxsize=32)
        self.writer = threading.Thread(target=self.write, daemon=True)
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()
        self.writer.start()

    def write(self):
        try:
            with self.proc.stdin as stream:
                stream.write(b'FLV\x01\x05\x00\x00\x00\x09\x00\x00\x00\x00')
                while (item := self.inbox.get()) is not None:
                    kind, stamp, data = item
                    stream.write(b''.join((bytes([kind]), len(data).to_bytes(3,'big'),
                                          (stamp & 0xffffff).to_bytes(3,'big'), bytes([stamp >> 24,0,0,0]),
                                          data, struct.pack('>I',11+len(data)))))
                    stream.flush()
        except (OSError, ValueError):
            self.failed.set()

    def source_time(self, kind, pts):
        # -copyts preserves video PTS. AAC decoded at 48 kHz can round either
        # way by 1 ms when remuxed. Prefer the earliest receipt on ambiguity.
        stamps = (pts-1, pts, pts+1) if kind == 8 else (pts,)
        with self.lock:
            times = self.arrivals[kind]
            keys = (stamp & 0xffffffff for stamp in stamps)
            return min((times[key] for key in keys if key in times), default=None)

    def read(self):
        frames = {}
        try:
            with self.proc.stdout as stream:
                for track, stamp, data in decoded_blocks(stream):
                    stamp -= MUX_SHIFT_SECONDS * 1000
                    if track == 3:
                        if not data or len(data)%4 or len(data)>192000:
                            raise ValueError('Invalid PCM')
                        received = self.source_time(8, stamp)
                        if received is None:
                            self.emit('lifecycle', dict(type='mediaGap', stream='camera_mic', dropped=1))
                            continue
                        self.emit('camera', dict(ptsMs=stamp, sourceAtMs=received, pcm=b64(data), sampleRateHz=48000, channels=2))
                    else:
                        if ((track == 1 and (len(data)>1048576 or not data.startswith(b'\xff\xd8') or not data.endswith(b'\xff\xd9')))
                                or (track == 2 and len(data)!=144)):
                            raise ValueError('Invalid picture')
                        pair = frames.setdefault(stamp, {})
                        if track in pair or len(frames)>12:
                            raise ValueError('Unpaired picture')
                        pair[track] = data
                        if len(pair)==2:
                            frames.pop(stamp)
                            received = self.source_time(9, stamp)
                            if received is None:
                                continue
                            lower = received-self.delay if self.delay else None
                            self.emit('frame', dict(ptsMs=stamp, sourceAtMs=received, captureEarliestMs=lower,
                                                    jpeg=b64(pair[1]), lumaGrid=b64(pair[2])))
        except (OSError, EOFError, ValueError):
            self.failed.set()

    def feed(self, kind, stamp, body):
        if kind==8 and len(body)>=2 and body[1]==0:
            if (len(body)<4 or body[2]>>3 != 2 or ((body[2]&7)<<1 | body[3]>>7)!=3 or
                    (body[3]>>3 & 15) not in (1,2)):
                raise ValueError('Expected camera AAC-LC at 48 kHz')
        if self.failed.is_set():
            raise ValueError('Decoder failed')
        if len(body) >= 2 and body[1] == 1:
            # Index only media, not codec configuration. Keep a bounded
            # history since FFmpeg may skip frames or reorder AVC pictures.
            pts = stamp + (int.from_bytes(body[2:5], 'big', signed=True) if kind == 9 else 0)
            received = self.input_clock()
            with self.lock:
                times = self.arrivals[kind]
                times.setdefault(pts & 0xffffffff, received)
                if len(times) > 512:
                    times.popitem(last=False)
        self.inbox.put((kind,stamp,body), timeout=1)

    def close(self):
        try:
            self.inbox.put(None, timeout=1)
            self.proc.wait(4)
        except (queue.Full, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.wait()
            self.failed.set()
        self.writer.join(1)
        self.reader.join(1)
        if self.failed.is_set() or self.proc.returncode:
            raise ValueError('Decoder did not complete')


class BufferedPeer:
    """Read available TCP bytes once for many tiny RTMP headers and chunks."""
    def __init__(self, client):
        self.client = client
        self.pending = io.BytesIO()
        self.received_ms = None
        self.closed = False

    def recv(self, n):
        if self.closed or not n:
            return b''
        part = self.pending.read(n)
        if part:
            return part
        # A single recv returns immediately with the bytes available. Do not
        # wait for a full buffer. Publisher still counts only consumed bytes
        # for ACKs and retains its timeouts, size checks and handshake.
        self.pending = io.BytesIO(self.client.recv(65536))
        self.received_ms = clock_ms()
        return self.pending.read(n)

    def sendall(self, data):
        self.client.sendall(data)


class WindowsMedia:
    def __init__(self, local, peer, codec, delay, emit, stop_output=None):
        self.local = private_address(local)
        self.expected = None if peer == '-' else private_address(peer)
        if self.expected == self.local:
            raise ValueError('Publisher cannot be the receiver')
        self.peer = None
        self.codec, self.delay, self.emit = codec, delay, emit
        self.stop_output = stop_output
        self.lock = threading.RLock()
        self.server = self.client = self.reader = self.publisher = self.udp = self.rx_thread = None
        self.used = self.closed = False

    def listen(self):
        with self.lock:
            if self.used or self.closed:
                raise ValueError('Receiver lease already consumed')
            self.used = True
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                s.bind((self.local,1935))
                s.listen(1)
                s.settimeout(0.5)
            except BaseException:
                s.close()
                raise
            self.server = s
            t = threading.Thread(target=self.receive, args=(s,), daemon=True)
            self.rx_thread = t
            t.start()

    def receive(self, s):
        claimed = False
        try:
            while not self.closed:
                try:
                    client, addr = s.accept()
                except socket.timeout:
                    continue
                with self.lock:
                    try:
                        peer = private_address(addr[0])
                        valid = (not self.closed and self.client is None and peer != self.local and
                                 self.expected in (None, peer) and client.getsockname()[0] == self.local and
                                 client.getpeername()[0] == peer)
                    except (argparse.ArgumentTypeError, OSError):
                        valid = False
                    if not valid:
                        client.close()
                        continue
                    self.peer = peer
                    self.client = client
                    try:
                        client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    except OSError:
                        pass
                    client.settimeout(1)
                    # Preserve the first TCP read of each tag across read-ahead,
                    # chunk interleaving, decoder backpressure and the output pipe.
                    self.reader = reader = BufferedPeer(client)
                    chunks = ChunkReader(input_clock=lambda: reader.received_ms)
                    self.publisher = Publisher(reader, lambda: MediaDecoder(
                        self.codec, self.emit, self.delay, input_clock=lambda: chunks.received_ms),
                        session_seconds=None, chunk_reader=chunks)
                    publisher = self.publisher
                    claimed = True
                    s.close()
                    self.server = None
                self.emit('lifecycle', dict(type='rtmpPhase', phase='tcp'))
                publisher.run()
                break
        except (EOFError, OSError, ValueError, queue.Full):
            pass
        finally:
            self.close()
            if claimed:
                self.emit('lifecycle', dict(type='link', link='rtmp', connected=False))

    def published_peer(self):
        # Exactly one TCP connection can ever publish in this receiver lease.
        with self.lock:
            if (self.closed or not self.client or not self.peer or not self.publisher or
                    not self.publisher.published or self.publisher.done or
                    self.client.getpeername()[0] != self.peer or self.client.getsockname()[0] != self.local):
                raise ValueError('No live publisher')
            return self.peer

    def open_sta(self, confirmed=None):
        with self.lock:
            peer = self.published_peer()
            if self.udp or peer != (self.expected if self.expected is not None else confirmed):
                raise ValueError('Verified publisher required')
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                if hasattr(socket, 'SIO_UDP_CONNRESET'):
                    s.ioctl(socket.SIO_UDP_CONNRESET, False)
                s.bind((self.local,0))
                s.connect((peer,9004))
                s.settimeout(0.5)
            except BaseException:
                s.close()
                raise
            self.udp = s
            threading.Thread(target=self.datagrams, args=(s,), daemon=True).start()

    def datagrams(self, s):
        try:
            while self.udp is s:
                try:
                    data = s.recv(16384)
                except (socket.timeout, ConnectionResetError):
                    continue
                if self.udp is s and 8 <= len(data) <= 16383:
                    self.emit('datagram', dict(bytes=b64(data)))
        except OSError:
            if self.udp is s:
                self.close_sta()
                self.emit('lifecycle', dict(type='link', link='sta', connected=False))

    def send(self, data):
        with self.lock:
            if not self.udp or self.udp.send(data) != len(data):
                raise ValueError('Datagram unavailable')

    def close_sta(self):
        with self.lock:
            s, self.udp = self.udp, None
            if s:
                s.close()

    def close(self):
        with self.lock:
            if not self.closed and self.stop_output:
                self.stop_output()
            self.closed = True
            self.close_sta()
            if self.reader:
                self.reader.closed = True
            for s in (self.server,self.client):
                if s:
                    try:
                        s.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    s.close()
            pub, rx = self.publisher, self.rx_thread
            self.server = self.client = self.reader = self.publisher = self.peer = self.rx_thread = None
        if rx is not None and rx is not threading.current_thread():
            rx.join(timeout=2.0)
            if rx.is_alive() and pub and getattr(pub, 'decoder', None) is not None:
                try:
                    pub.decoder.proc.kill()
                except OSError:
                    pass
                rx.join(timeout=1.0)

