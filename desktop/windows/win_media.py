"""Decode a verified publisher in memory using an operator-selected local FFmpeg executable."""
import base64
import ctypes
import sys
import io
import queue
import socket
import struct
import subprocess
import threading
import time

from gate0_rtmp_wire import Publisher
from hg212_rtmp_monitor import private_address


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
    data = bytearray()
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
    def __init__(self, executable, emit, maximum_delay=None):
        self.emit, self.delay = emit, maximum_delay
        self.failed = threading.Event()
        # One decode, one selection, two matching video tracks (JPEG + its 16x9 grid).
        filters = ("[0:v]select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.1)',split=2[a][b];"
                   "[a]scale='min(640,iw)':-2[v];[b]scale=16:9,format=gray[g]")
        self.proc = subprocess.Popen([executable, '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe',
            '-max_pixels', '2073600', '-probesize', '32768', '-analyzeduration', '250000',
            '-copyts', '-f', 'flv', '-i', 'pipe:0', '-filter_complex_threads', '1', '-filter_complex', filters,
            '-map','[v]','-c:v:0','mjpeg','-map','[g]','-c:v:1','rawvideo','-map','0:a:0',
            '-c:a','pcm_s16le','-ar','48000','-ac','2','-fps_mode:v','passthrough','-threads','1',
            '-allow_raw_vfw','1','-live','1','-cluster_time_limit','100','-flush_packets','1',
            '-f','matroska','pipe:1'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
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
                    stream.write(bytes([kind]) + len(data).to_bytes(3,'big') + (stamp & 0xffffff).to_bytes(3,'big') +
                                 bytes([stamp >> 24,0,0,0]) + data + struct.pack('>I',11+len(data)))
                    stream.flush()
        except (OSError, ValueError):
            self.failed.set()

    def read(self):
        frames = {}
        try:
            with self.proc.stdout as stream:
                for track, stamp, data in decoded_blocks(stream):
                    if track == 3:
                        if not data or len(data)%4 or len(data)>192000:
                            raise ValueError('Invalid PCM')
                        self.emit('camera', dict(pcm=b64(data), sampleRateHz=48000, channels=2))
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
                            lower = clock_ms()-self.delay if self.delay else None
                            self.emit('frame', dict(ptsMs=stamp, captureEarliestMs=lower, jpeg=b64(pair[1]), lumaGrid=b64(pair[2])))
        except (OSError, EOFError, ValueError):
            self.failed.set()

    def feed(self, kind, stamp, body):
        if kind==8 and len(body)>=2 and body[1]==0:
            if (len(body)<4 or body[2]>>3 != 2 or ((body[2]&7)<<1 | body[3]>>7)!=3 or
                    (body[3]>>3 & 15) not in (1,2)):
                raise ValueError('Expected camera AAC-LC at 48 kHz')
        if self.failed.is_set():
            raise ValueError('Decoder failed')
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


class WindowsMedia:
    def __init__(self, local, peer, codec, delay, emit):
        self.local, self.peer = private_address(local), private_address(peer)
        self.codec, self.delay, self.emit = codec, delay, emit
        self.lock = threading.RLock()
        self.server = self.client = self.publisher = self.udp = None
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
            threading.Thread(target=self.receive, args=(s,), daemon=True).start()

    def receive(self, s):
        claimed = False
        try:
            while not self.closed:
                try:
                    client, addr = s.accept()
                except socket.timeout:
                    continue
                with self.lock:
                    if self.closed or addr[0] != self.peer:
                        client.close()
                        continue
                    self.client = client
                    client.settimeout(1)
                    self.publisher = Publisher(client, lambda: MediaDecoder(self.codec,self.emit,self.delay))
                    publisher = self.publisher
                    claimed = True
                    s.close()
                    self.server = None
                publisher.run()
                break
        except (EOFError, OSError, ValueError, queue.Full):
            pass
        finally:
            self.close()
            if claimed:
                self.emit('lifecycle', dict(type='link', link='rtmp', connected=False))

    def open_sta(self):
        with self.lock:
            if self.closed or self.udp or not self.publisher or not self.publisher.published:
                raise ValueError('Verified publisher required')
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                s.bind((self.local,0))
                s.connect((self.peer,9004))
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
                except socket.timeout:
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
            self.closed = True
            self.close_sta()
            for s in (self.server,self.client):
                if s:
                    try:
                        s.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    s.close()
            self.server = self.client = self.publisher = None

