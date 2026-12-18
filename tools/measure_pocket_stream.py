"""Optional, single-session Windows media worker instrumentation.

python -I -B measure_pocket_stream.py ABS_WORKER.py NEW_ABS_STATS.json --private-media ...

All times are relative milliseconds. arrivalMs is the end of an RTMP video
message, decodedMs is the matching JPEG/grid pair, and writtenMs is completion
of the private pipe write, not client display. h264Bytes excludes the FLV AVC
header, configuration, end markers and audio. key is the FLV keyframe flag.
Only aggregate FFmpeg quality measures leave the auxiliary processes. Blur
and block scores are proxies at each track's native size, not calibrated
comparisons across resolutions. Motion is mean luma change between samples.

For a single 5 s read-rate experiment create an empty regular file named
NEW_ABS_STATS.json.stall after startup. Existing triggers are ignored. The
receiver's kernel and sender may buffer traffic independently of this limit.
No real media is needed for the offline tests.
"""
import base64
from collections import deque
import importlib.util
import json
import math
import os
from pathlib import Path
import queue
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time


class ReadGate:
    """Limit only the accepted RTMP TCP reader. Neither consume nor trust file contents."""
    rate = 187500
    duration = 5

    def __init__(self, trigger, clock=time.monotonic):
        self.trigger, self.clock = trigger, clock
        self.stop = threading.Event()
        self.state = 'ignored-existing' if os.path.lexists(trigger) else 'idle'
        self.started = self.ended = self.due = None
        self.total = 0

    def poll(self, published):
        if self.state == 'idle' and published and not self.stop.is_set():
            try:
                info = self.trigger.lstat()
            except FileNotFoundError:
                return
            if not stat.S_ISREG(info.st_mode) or info.st_size:
                self.state = 'invalid'
                return
            self.started = self.due = self.clock()
            self.state = 'active'
        self.expire()

    def expire(self):
        if self.state == 'active':
            now = self.clock()
            if now >= self.started+self.duration:
                self.ended, self.state = self.started+self.duration, 'done'
            elif self.stop.is_set():
                self.ended, self.state = now, 'stopped'

    def read(self, recv, n):
        self.expire()
        active = self.state == 'active'
        if active:
            # At most 20 ms per read. Credit at most one slice when the sender
            # pauses. A stop wakes this wait without taking any worker lock.
            n = min(n, self.rate//50)
            now = self.clock()
            anchor = max(self.due, now-0.02)
            target = min(anchor+n/self.rate, self.started+self.duration)
            if target > now and self.stop.wait(target-now):
                self.expire()
                return b''
            self.expire()
        if self.stop.is_set():
            return b''
        part = recv(n)
        if active and self.state == 'active':
            self.due = anchor+len(part)/self.rate
            self.total += len(part)
        return part


def delta(a, b):
    return (a-b+2**31) % 2**32 - 2**31


class Statistics:
    """Keep whitelisted scalar data only. Do not retain camera buffers in the report."""
    def __init__(self, gate):
        self.gate = gate
        self.start = gate.clock()
        self.lock = threading.Lock()
        self.origin = self.last_pts = self.last_arrival = None
        self.seconds = deque(maxlen=600)
        self.frames = deque(maxlen=3000)
        self.pending = {}
        self.quality = {name: deque(maxlen=600) for name in ('source', 'jpeg')}
        self.errors = 0

    def ms(self, when=None):
        return round(((self.gate.clock() if when is None else when)-self.start)*1000, 2)

    def second(self, now):
        s = int(now//1000)
        if not self.seconds or self.seconds[-1]['s'] < s:
            first = self.seconds[-1]['s']+1 if self.seconds else 0
            for i in range(max(first, s-599), s+1):
                self.seconds.append(dict(s=i, tcpBytes=0, h264Bytes=0, sourceFrames=0,
                                         keyFrames=0, decodedFrames=0, jpegBytes=0, writtenFrames=0))
        return self.seconds[-1]

    def tcp(self, size):
        with self.lock:
            self.second(self.ms())['tcpBytes'] += size

    def video(self, dts, body, queued):
        if len(body) <= 5 or body[0] & 15 != 7 or body[1] != 1:
            return
        stamp = dts+int.from_bytes(body[2:5], 'big', signed=True)
        key = int(body[0] >> 4 == 1)
        with self.lock:
            if self.origin is None:
                self.origin = stamp
            now = self.ms()
            sec = self.second(now)
            sec['sourceFrames'] += 1
            sec['h264Bytes'] += len(body)-5
            sec['keyFrames'] += key
            frame = dict(arrivalMs=now, ptsMs=delta(stamp, self.origin),
                         key=key, h264Bytes=len(body)-5, queuedTags=queued)
            if self.last_pts is not None:
                frame.update(ptsGapMs=delta(stamp, self.last_pts), arrivalGapMs=round(now-self.last_arrival, 2))
            self.last_pts, self.last_arrival = stamp, now
            if len(self.frames) == self.frames.maxlen:
                old = self.frames.popleft()
                if self.pending.get(old['ptsMs']) is old:
                    del self.pending[old['ptsMs']]
            self.frames.append(frame)
            self.pending[frame['ptsMs']] = frame

    def decoded(self, stamp, jpeg):
        size = len(jpeg)//4*3 - int(jpeg.endswith('=')) - int(jpeg.endswith('=='))
        with self.lock:
            now = self.ms()
            sec = self.second(now)
            sec['decodedFrames'] += 1
            sec['jpegBytes'] += size
            frame = self.pending.get(delta(stamp, self.origin))
            if frame is not None:
                frame.update(decodedMs=now, jpegBytes=size, decodeWaitMs=round(now-frame['arrivalMs'], 2))

    def written(self, stamp, started):
        with self.lock:
            now = self.ms()
            self.second(now)['writtenFrames'] += 1
            frame = self.pending.pop(delta(stamp, self.origin), None)
            if frame is not None:
                frame.update(writtenMs=now, writeMs=round(now-started, 2))

    def sample(self, name, stamp, values):
        with self.lock:
            if self.origin is not None:
                self.quality[name].append(dict(ptsMs=delta(stamp, self.origin), **values))

    def snapshot(self, probes):
        gate = self.gate
        gate.expire()
        throttle = dict(state=gate.state, bytes=gate.total, bitsPerSecond=gate.rate*8)
        if gate.started is not None:
            throttle['startMs'] = self.ms(gate.started)
        if gate.ended is not None:
            throttle['endMs'] = self.ms(gate.ended)
        with self.lock:
            now = self.ms()
            self.second(now)
            return dict(version=1, elapsedMs=now, stall=throttle, observerErrors=self.errors,
                        seconds=[s.copy() for s in self.seconds], frames=[f.copy() for f in self.frames],
                        quality={p.name: dict(state=p.state, skipped=p.skipped, samples=list(self.quality[p.name]))
                                 for p in probes})


def quality_command(executable, source):
    # Strip all original metadata. After measuring the native image, replace
    # luma with a constant so bbox returns the full raster even for black bars.
    filters = ("settb=1/1000,select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.49)'," if source else '')
    filters += ("metadata=delete,blurdetect,blockdetect,signalstats,lutyuv=y=128,bbox=min_val=1,"
                "metadata=print:file='pipe\\:1':direct=1")
    return [executable, '-nostdin', '-v', 'quiet', '-protocol_whitelist', 'pipe',
            '-max_pixels', '2359296', '-probesize', '524288', '-analyzeduration', '500000',
            '-copyts', '-f', 'flv' if source else 'mjpeg', '-threads', '1', '-i', 'pipe:0',
            '-an', '-sn', '-dn', '-filter_threads', '1', '-vf', filters,
            '-threads', '1', '-f', 'null', 'pipe:1']


class Quality:
    """A bounded optional video-only sidecar. Never wait on it from a worker callback."""
    keys = {b'lavfi.blur': 'blur', b'lavfi.block': 'block', b'lavfi.signalstats.YDIF': 'motion',
            b'lavfi.bbox.w': 'width', b'lavfi.bbox.h': 'height'}

    def __init__(self, stats, executable, name):
        self.stats, self.executable, self.name = stats, executable, name
        self.source = name == 'source'
        self.queue = queue.Queue(12)
        self.jpeg_stamps = deque(maxlen=24)
        self.last = self.proc = None
        self.state, self.skipped, self.need_key = 'idle', 0, False
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def offer(self, stamp, data):
        if self.stop.is_set():
            return
        if self.source:
            if len(data) < 5 or data[0] & 15 != 7 or data[1] not in (0, 1):
                return
            if self.need_key and data[1] and data[0] >> 4 != 1:
                self.skipped += 1
                return
        elif self.last is not None and 0 <= delta(stamp, self.last) < 490:
            return
        if self.queue.full() or len(data) > 2*1024*1024:
            self.skipped += 1
            self.need_key = self.source
            return
        self.queue.put_nowait((stamp, data))
        self.last, self.need_key = stamp, False

    def parse(self, stream):
        stamp = None
        values = {}
        while line := stream.readline(512):
            if line.startswith(b'frame:'):
                values = {}
                m = re.search(rb'\bpts:\s*(-?\d+)', line)
                stamp = int(m.group(1)) if self.source and m else None
                if not self.source:
                    stamp = self.jpeg_stamps.popleft()
                continue
            key, _, raw = line.partition(b'=')
            if key not in self.keys or stamp is None:
                continue
            value = float(raw)
            if math.isfinite(value) and 0 <= value <= 65536:
                values[self.keys[key]] = round(value, 3)
            if key == b'lavfi.bbox.h':
                self.stats.sample(self.name, stamp, values)
                stamp = None

    def read(self):
        try:
            with self.proc.stdout as stream:
                self.parse(stream)
        except Exception:
            self.state = 'unavailable'
        finally:
            if not self.stop.is_set():
                self.state = 'unavailable'
                self.stop.set()

    def run(self):
        try:
            while not self.stop.is_set():
                try:
                    stamp, data = self.queue.get(timeout=0.25)
                except queue.Empty:
                    continue
                if self.proc is None:
                    flags = (subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW
                             if sys.platform == 'win32' else 0)
                    self.proc = subprocess.Popen(quality_command(self.executable, self.source),
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=flags,
                        env={k:v for k,v in os.environ.items() if k.upper() != 'FFREPORT'})
                    self.state = 'running'
                    threading.Thread(target=self.read, daemon=True).start()
                    if self.source:
                        self.proc.stdin.write(b'FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00')
                if self.source:
                    self.proc.stdin.write(b''.join((b'\x09', len(data).to_bytes(3,'big'),
                        (stamp & 0xffffff).to_bytes(3,'big'), bytes([stamp >> 24,0,0,0]),
                        data, (11+len(data)).to_bytes(4,'big'))))
                else:
                    if len(self.jpeg_stamps) == self.jpeg_stamps.maxlen:
                        raise ValueError
                    self.jpeg_stamps.append(stamp)
                    self.proc.stdin.write(base64.b64decode(data, validate=True))
                self.proc.stdin.flush()
                del data
        except Exception:
            self.state = 'unavailable'
        finally:
            self.stop.set()
            if self.proc:
                try:
                    self.proc.stdin.close()
                    self.proc.wait(0.5)
                except (OSError, subprocess.TimeoutExpired):
                    self.proc.kill()
                    self.proc.wait()
                if self.state == 'running':
                    self.state = 'stopped'
            while not self.queue.empty():
                self.queue.get_nowait()

    def close(self):
        self.stop.set()
        self.thread.join(0.8)
        if self.thread.is_alive() and self.proc:
            self.proc.kill()
            self.thread.join(0.5)


class Observer:
    def __init__(self, path, executable):
        if not path.is_absolute() or path.suffix.lower() != '.json':
            raise ValueError
        self.path = path
        self.gate = ReadGate(path.with_name(path.name+'.stall'))
        self.stats = Statistics(self.gate)
        self.done = threading.Event()
        # Do not overwrite another session or a pre-existing path.
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as initial:
            initial.write(b'{}')
        self.source = Quality(self.stats, executable, 'source')
        self.jpeg = Quality(self.stats, executable, 'jpeg')
        self.probes = (self.source, self.jpeg)
        self.reporter = threading.Thread(target=self.report, daemon=True)
        self.reporter.start()

    def record(self, fn, *args):
        try:
            fn(*args)
        except Exception:
            # Auxiliary failures must not fail the actual video/audio worker.
            self.stats.errors += 1

    def save(self):
        data = self.stats.snapshot(self.probes)
        payload = json.dumps(data, allow_nan=False, separators=(',', ':')).encode('ascii')
        fd, tmp = tempfile.mkstemp(prefix='.measure-', suffix='.tmp', dir=self.path.parent)
        try:
            with os.fdopen(fd, 'wb') as handle:
                handle.write(payload)
            os.replace(tmp, self.path)
        finally:
            Path(tmp).unlink(missing_ok=True)

    def report(self):
        due = 0
        while not self.done.is_set():
            self.record(self.gate.poll, self.stats.origin is not None)
            if time.monotonic() >= due:
                self.record(self.save)
                due = time.monotonic()+1
            self.done.wait(0.1)

    def stop_media(self):
        self.gate.stop.set()
        for probe in self.probes:
            probe.stop.set()

    def close(self):
        self.done.set()
        self.stop_media()
        self.reporter.join(1)
        for probe in self.probes:
            self.record(probe.close)
        self.record(self.save)


def install(media, worker, observer):
    """Install hooks only in this temporary worker process, never in package files."""
    stats = observer.stats

    class CountedPeer:
        def __init__(self, client):
            self.client = client

        def recv(self, n):
            data = observer.gate.read(self.client.recv, n)
            if data:
                observer.record(stats.tcp, len(data))
            return data

        def sendall(self, data):
            self.client.sendall(data)

    if hasattr(media, 'BufferedPeer'):
        class Reader(media.BufferedPeer):
            def __init__(self, client):
                super().__init__(CountedPeer(client))
        media.BufferedPeer = Reader
    else:
        # Older worker bundles read directly from the validated TCP connection.
        class Publisher(media.Publisher):
            def __init__(self, client, start_decoder):
                super().__init__(CountedPeer(client), start_decoder)
        media.Publisher = Publisher

    class Decoder(media.MediaDecoder):
        def __init__(self, executable, emit, *args, **kwargs):
            def measured(event, data):
                if event == 'frame':
                    observer.record(stats.decoded, data['ptsMs'], data['jpeg'])
                    observer.record(observer.jpeg.offer, data['ptsMs'], data['jpeg'])
                return emit(event, data)
            super().__init__(executable, measured, *args, **kwargs)

        def feed(self, kind, stamp, body):
            if kind == 9:
                observer.record(stats.video, stamp, body, self.inbox.qsize())
                observer.record(observer.source.offer, stamp, body)
            return super().feed(kind, stamp, body)

    class Receiver(media.WindowsMedia):
        def close(self):
            observer.stop_media()
            return super().close()

    media.MediaDecoder = Decoder
    media.WindowsMedia = Receiver
    if hasattr(getattr(worker, 'WorkerOutput', None), '_write'):
        class Output(worker.WorkerOutput):
            def _write(self, msg):
                if msg.get('event') != 'frame':
                    return super()._write(msg)
                started = stats.ms()
                result = super()._write(msg)
                observer.record(stats.written, msg['ptsMs'], started)
                return result
        worker.WorkerOutput = Output


def load_worker(path):
    here = path.parent
    sys.path[:0] = [str(here), str(here.parent.parent/'tools')]
    spec = importlib.util.spec_from_file_location('_pocket_media_worker', path)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    import win_media
    return worker, win_media


def main(argv):
    if (len(argv) != 8 or argv[3] not in ('--private-media', '--private-media-v2') or sys.platform != 'win32'
            or not all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0, 1))):
        return 2
    path, destination, executable = Path(argv[1]), Path(argv[2]), Path(argv[6])
    if (not path.is_absolute() or path.name.lower() != 'worker.py' or not path.is_file()
            or not executable.is_absolute() or not executable.is_file()):
        return 2
    # Keep the worker's exact private argument layout and inherited pipes.
    # Worker validation and peer authorization still run in its own main().
    sys.dont_write_bytecode = True
    threading.excepthook = lambda _: None
    sys.argv = [str(path), *argv[3:]]
    worker, media = load_worker(path)
    observer = Observer(destination, str(executable))
    try:
        install(media, worker, observer)
        return worker.main()
    finally:
        observer.close()


if __name__ == '__main__':
    try:
        code = main(sys.argv)
    except BaseException:
        code = 2
    raise SystemExit(code)
