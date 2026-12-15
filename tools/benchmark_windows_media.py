"""Pace synthetic FLV tags into the Windows decoder in memory, with no device or network.

python -B tools/benchmark_windows_media.py --baseline [--ffmpeg /path/to/ffmpeg]
python -B tools/benchmark_windows_media.py --stress --fps 30 --resolution 1080p [--stall-ms 120]

Requires an existing FFmpeg build with lavfi, libx264 and AAC. Delays run from
the scheduled media PTS to Python emit. They do not include the camera, network,
DSH or browser and cannot establish an upper bound on capture latency. Stress
adds a high-detail AVC stream, in-memory RTMP and a local anonymous pipe with
a Python reader. It measures synthetic reply writes, not hardware control.
All times are milliseconds. "input" measures arrival at decoder.feed relative
to the scheduled PTS. "afterInput" ends at decoder emit. "ipc" measures the
additional time until a pipe reader has parsed each message. Reply writes
can complete while the receiver is stalled, so reply reads are timed too.
"""
import argparse
import ctypes
import hashlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'desktop/windows'), str(ROOT/'tools')]
from gate0_rtmp_wire import Publisher, amf_encode, message, u24
from win_media import BufferedPeer, MediaDecoder
from worker import WorkerOutput


class BaselineDecoder(MediaDecoder):
    """Replay the previous automatic input threading and 100 ms cluster settings."""
    @staticmethod
    def command(executable):
        args = MediaDecoder.command(executable)
        pos = args.index('-threads')
        if pos >= args.index('-i'):
            raise ValueError('Baseline requires explicit input threads in the current command')
        del args[pos:pos+2]
        pos = args.index('-max_interleave_delta')
        del args[pos:pos+2]
        args[args.index('-cluster_time_limit')+1] = '100'
        return args


def fixture(ffmpeg, resolution, seconds, fps=30, stress=False, target=None):
    size, rate = {'480p': ('854x480', '1500k'), '720p': ('1280x720', '3000k'),
                  '1080p': ('1920x1080', '6000k')}[resolution]
    source = f'testsrc2=s={size}:r={fps}'
    if stress:
        source += ',noise=alls=18:allf=t+u'
        rate = '20000k'
    if target is not None:
        rate = f'{target}k'
    flv = subprocess.check_output([
        ffmpeg, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', source,
        '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000', '-t', str(seconds),
        '-c:v', 'libx264', '-threads:v', '2', '-tune', 'zerolatency', '-preset', 'veryfast' if stress else 'ultrafast',
        '-b:v', rate, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-f', 'flv', 'pipe:1',
    ], timeout=45)
    stream = io.BytesIO(flv)
    if stream.read(13)[:3] != b'FLV':
        raise ValueError('Expected synthetic FLV')
    tags = []
    while header := stream.read(11):
        size = int.from_bytes(header[1:4], 'big')
        body = stream.read(size)
        if len(header) != 11 or len(body) != size or len(stream.read(4)) != 4:
            raise ValueError('Truncated synthetic FLV')
        if header[0] in (8, 9):
            pts = int.from_bytes(header[4:7], 'big') + (header[7] << 24)
            tags.append((header[0], pts, body))
    return tags


def p95(values):
    return round(sorted(values)[math.ceil(len(values)*0.95)-1], 1) if values else None


def latency(values):
    return dict(p50Ms=round(statistics.median(values), 1), p95Ms=p95(values),
                maxMs=round(max(values), 1)) if values else {}


def decoder_cpu(proc, before):
    if sys.platform != 'win32':
        times = os.times()
        return times.children_user+times.children_system-before
    # Popen owns its Windows process handle until it is garbage collected.
    times = [ctypes.c_ulonglong() for _ in range(4)]
    if not ctypes.windll.kernel32.GetProcessTimes(ctypes.c_void_p(int(proc._handle)), *(ctypes.byref(v) for v in times)):
        raise OSError('Cannot query synthetic decoder CPU time')
    return (times[2].value+times[3].value)/1e7


class SyntheticPeer:
    """Reassemble the paced FLV fixture as 128-byte RTMP chunks, one tag per burst."""
    def __init__(self, tags):
        self.block = io.BytesIO(b'\x03'+bytes(1536))
        self.calls = 0
        self.packets = []
        for kind, pts, data in tags:
            packet = message(kind, data, stream=1, channel=6 if kind == 9 else 4)
            self.packets.append((pts, packet[:1]+u24(pts)+packet[4:]))
        self.iterator = iter(self.packets)

    def sendall(self, data):
        if len(data) == 3073 and data[0] == 3:
            def command(*args, stream=0):
                return message(20, b''.join(amf_encode(v) for v in args), stream=stream, channel=3)
            self.block = io.BytesIO(data[1:1537]+command('connect', 1, {'app': 'live'})+
                                    command('createStream', 2, None)+
                                    command('publish', 0, None, 'pocket', 'live', stream=1))

    def recv(self, n):
        self.calls += 1
        if part := self.block.read(n):
            return part
        packet = next(self.iterator, None)
        if packet is None:
            self.end = time.perf_counter()
            return b''
        pts, data = packet
        wait = self.start + pts/1000 - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        self.block = io.BytesIO(data)
        return self.block.read(n)


class PipeProbe:
    def __init__(self, stall_ms):
        self.stall = stall_ms/1000
        self.delays, self.video, self.audio = [], [], []
        self.starts, self.read_replies = [], []
        self.audio_lag, self.video_lag = [], []
        self.audio_hash = hashlib.sha256()
        self.done = threading.Event()
        self.size = 0
        read, write = os.pipe()
        self.reader = os.fdopen(read, 'rb')
        self.writer = os.fdopen(write, 'wb', buffering=0)
        self.output = WorkerOutput(self.writer)
        self.drain = threading.Thread(target=self.receive, daemon=True)
        self.controls = threading.Thread(target=self.reply, daemon=True)
        self.drain.start()
        self.controls.start()

    def receive(self):
        with self.reader:
            for line in self.reader:
                self.size += len(line)
                msg = json.loads(line)
                now = time.perf_counter()
                if msg.get('event') == 'frame':
                    self.video.append(msg['ptsMs'])
                    self.video_lag.append((now-self.start)*1000-msg['atMs'])
                    if self.stall and len(self.video)%20 == 10:
                        time.sleep(self.stall)
                elif msg.get('event') == 'camera':
                    self.audio.append(msg['ptsMs'])
                    self.audio_lag.append((now-self.start)*1000-msg['atMs'])
                    self.audio_hash.update(str(msg['ptsMs']).encode('ascii') + b':')
                    self.audio_hash.update(msg['pcm'].encode('ascii') + b'\n')
                else:
                    self.read_replies.append((now-self.starts[msg['id']-1])*1000)

    def reply(self):
        while not self.done.wait(0.05):
            before = time.perf_counter()
            self.starts.append(before)
            self.output.send(dict(id=len(self.delays)+1, ok=True))
            self.delays.append((time.perf_counter()-before)*1000)

    def close(self):
        self.done.set()
        self.controls.join()
        with self.output.cv:
            self.output.cv.wait_for(lambda: not self.output.camera and self.output.frame is None, timeout=2)
        self.output.stop_media()
        self.output.writer.join()
        self.writer.close()
        self.drain.join()


def measure(decoder, ffmpeg, tags, stress=False, stall_ms=0):
    samples = {'video': [], 'audio': []}
    hashes = {name: hashlib.sha256() for name in samples}
    video_input = {}
    max_queued = 0

    class TimedDecoder(decoder):
        def feed(self, kind, stamp, body):
            nonlocal max_queued
            # Our zero-latency fixture has no B frames, so DTS equals PTS.
            if kind == 9 and body[1] == 1:
                video_input[stamp] = (time.perf_counter()-start)*1000
            super().feed(kind, stamp, body)
            max_queued = max(max_queued, self.inbox.qsize())

    def emit(kind, data):
        arrival = (time.perf_counter()-start)*1000
        name = 'video' if kind == 'frame' else 'audio'
        pts = data['ptsMs']
        samples[name].append((pts, arrival))
        # Compare complete outputs independently of cross-track delivery order.
        hashes[name].update(str(pts).encode('ascii') + b':')
        for key in (('jpeg', 'lumaGrid') if kind == 'frame' else ('pcm',)):
            hashes[name].update(data[key].encode('ascii') + b'\n')
        if pipe:
            pipe.output.send(dict(event=kind, atMs=arrival, **data))

    peer = SyntheticPeer(tags) if stress else None
    pipe = PipeProbe(stall_ms) if stress else None
    before = os.times()
    cpu = time.process_time()
    worker = TimedDecoder(ffmpeg, emit)
    start = time.perf_counter()
    try:
        if peer:
            pipe.start = start
            peer.start = start
            Publisher(BufferedPeer(peer), lambda: worker).run()
            end = (peer.end-start)*1000
        else:
            try:
                for kind, pts, body in tags:
                    wait = start + pts/1000 - time.perf_counter()
                    if wait > 0:
                        time.sleep(wait)
                    worker.feed(kind, pts, body)
                end = (time.perf_counter()-start)*1000
            finally:
                worker.close()
    finally:
        if pipe:
            pipe.close()

    elapsed = time.perf_counter()-start
    result = dict(ffmpegCorePct=round(100*decoder_cpu(worker.proc, before.children_user+before.children_system)/elapsed, 1),
                  pythonCorePct=round(100*(time.process_time()-cpu)/elapsed, 1))
    if pipe:
        result['ipc'] = dict(video=len(pipe.video), audio=len(pipe.audio), recvCalls=peer.calls,
                             bytes=pipe.size, stallMs=stall_ms, replies=len(pipe.delays),
                             videoRead=latency(pipe.video_lag), audioRead=latency(pipe.audio_lag),
                             replyRead=latency(pipe.read_replies),
                             replyWriteP95Ms=p95(pipe.delays), replyWriteMaxMs=round(max(pipe.delays, default=0), 1))
        if (pipe.audio != [pts for pts, _ in samples['audio']] or pipe.audio_hash.digest() != hashes['audio'].digest()
                or not pipe.video or pipe.video != sorted(set(pipe.video)) or len(pipe.read_replies) != len(pipe.delays)):
            raise ValueError('Unexpected pipe sample loss or reordering')
    for name, events in samples.items():
        # Exclude the first half-second of input and the decoder's EOF flush.
        delays = [arrival-pts for pts, arrival in events if pts >= 500 and arrival < end]
        if not delays:
            raise ValueError(f'No steady-state {name} samples before EOF')
        gaps = [b[1]-a[1] for a, b in zip(events, events[1:]) if a[0] >= 500 and b[1] < end]
        result[name] = dict(firstMs=round(events[0][1], 1), p50Ms=round(statistics.median(delays), 1),
                            p95Ms=p95(delays), maxMs=round(max(delays), 1), gapP95Ms=p95(gaps),
                            samples=len(delays), total=len(events))
        if name == 'video':
            matched = [(pts, arrival) for pts, arrival in events if pts >= 500 and arrival < end and pts in video_input]
            result[name].update(maxQueuedTags=max_queued,
                                input=latency([video_input[pts]-pts for pts, _ in matched]),
                                afterInput=latency([arrival-video_input[pts] for pts, arrival in matched]))
    return result, {name: digest.digest() for name, digest in hashes.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--seconds', type=int, choices=range(2, 16), default=4)
    parser.add_argument('--resolution', choices=('480p', '720p', '1080p', 'both'), default='both')
    parser.add_argument('--bitrate-kbps', type=int, help='override the synthetic encoder target (1000–20000)')
    parser.add_argument('--fps', type=int, choices=(25, 30, 60), default=30)
    parser.add_argument('--stress', action='store_true', help='high-detail 20 Mbps target, RTMP chunks and worker IPC')
    parser.add_argument('--stall-ms', type=int, default=0, help='in stress mode, stall the pipe reader every 20 frames')
    parser.add_argument('--baseline', action='store_true', help='also measure the previous settings on identical input')
    args = parser.parse_args()
    if args.bitrate_kbps is not None and not 1000 <= args.bitrate_kbps <= 20000:
        parser.error('Choose a target from 1000 to 20000 kbps.')
    if not 0 <= args.stall_ms <= 500 or (args.stall_ms and not args.stress):
        parser.error('--stall-ms requires --stress and a value from 0 to 500')
    ffmpeg = shutil.which(args.ffmpeg)
    if not ffmpeg:
        parser.error('Supply an existing FFmpeg executable')
    results = []
    for mode in (('720p', '1080p') if args.resolution == 'both' else (args.resolution,)):
        tags = fixture(ffmpeg, mode, args.seconds, args.fps, args.stress, args.bitrate_kbps)
        row = dict(resolution=mode, fps=args.fps, sampleRateHz=48000, seconds=args.seconds,
                   inputMbps=round(sum(len(data) for _, _, data in tags)*8/args.seconds/1e6, 2))
        if args.bitrate_kbps is not None:
            row['targetKbps'] = args.bitrate_kbps
        if args.baseline:
            row['baseline'], original = measure(BaselineDecoder, ffmpeg, tags, args.stress, args.stall_ms)
        row['current'], current = measure(MediaDecoder, ffmpeg, tags, args.stress, args.stall_ms)
        if row['current']['video']['total'] != args.seconds*min(args.fps, 30):
            raise ValueError('Unexpected synthetic preview cadence')
        if args.baseline:
            row['identicalOutput'] = original == current
        results.append(row)
    print(json.dumps(results, indent=2))
    return int(any(not row.get('identicalOutput', True) for row in results))


if __name__ == '__main__':
    raise SystemExit(main())
