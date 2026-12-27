"""Windows worker portable regression tests. No WinRT/WinMM calls or listening sockets."""
import base64
import ctypes
import io
import json
from pathlib import Path
import shutil
import socket
import struct
import sys
import threading
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'bridges/windows'), str(ROOT/'tests/swift')]
from rtmp_receiver import ChunkReader, ProtocolError, Publisher, message
from swift_rtmp_fixture import transcript
from test_rtmp_receiver import FakePeer
from win_audio import WindowsAudio
from win_media import BufferedPeer, WindowsMedia, MediaDecoder, decoded_blocks
from worker import WorkerOutput, serve


class AudioDriver:
    def __init__(self):
        self.ops = []
        self.input = []
        self.mark_done = True

    def __getattr__(self, op):
        def call(*args):
            self.ops.append(op)
            if op.endswith('Open'):
                args[0]._obj.value = 1
            elif op == 'waveOutWrite' and self.mark_done:
                args[1]._obj.flags |= 1
            elif op == 'waveInAddBuffer':
                h = args[1]._obj
                h.flags &= ~1
                self.input.append(h)
            return 0
        return call


class WindowsBridgeTests(unittest.TestCase):
    def test_continuous_publisher_keeps_idle_timeout_without_gate0_session_limit(self):
        local, peer = '192.168.4.1', '192.168.4.9'
        media = WindowsMedia(local, peer, 'unused', None, Mock())
        server, client = Mock(), Mock()
        server.accept.return_value = (client, (peer, 1234))
        client.getsockname.return_value = (local, 1935)
        client.getpeername.return_value = (peer, 1234)
        checked = []
        with patch('rtmp_receiver.time.monotonic', return_value=0) as clock:
            trial = Publisher(FakePeer(b'a', handshake=False), Mock())
            trial.published = True
            def idle(_):
                clock.return_value += 1
                raise socket.timeout()
            client.recv.side_effect = [b'ab']
            def run(publisher):
                publisher.published = True
                clock.return_value = 3599
                self.assertEqual(publisher.read(1), b'a')
                clock.return_value = 3600
                with self.assertRaisesRegex(ProtocolError, 'timed out'):
                    trial.read(1)
                self.assertEqual(publisher.read(1), b'b')
                client.recv.side_effect = idle
                with self.assertRaisesRegex(ProtocolError, 'timed out'):
                    publisher.read(1)
                checked.append(True)
            with patch.object(Publisher, 'run', run):
                media.receive(server)
        self.assertEqual(checked, [True])

    def test_tag_time_is_first_read_even_with_buffered_interleaved_chunks(self):
        video = message(9, b'abcd', stream=1, channel=6, size=2)
        audio = message(8, b'xy', stream=1, channel=4)
        client = Mock()
        client.recv.side_effect = [video[:14], audio+video[14:]]
        peer = BufferedPeer(client)
        chunks = ChunkReader(input_clock=lambda: peer.received_ms)
        chunks.size = 2
        with patch('win_media.clock_ms', side_effect=[900, 1600]):
            self.assertIsNone(chunks.next(peer.recv))
            self.assertEqual(chunks.next(peer.recv)[3], b'xy')
            self.assertEqual(chunks.received_ms, 1600)
            self.assertEqual(chunks.next(peer.recv)[3], b'abcd')
            self.assertEqual(chunks.received_ms, 900)

    def test_rtmp_read_ahead_is_bounded_and_acks_only_consumed_bytes(self):
        client = Mock()
        client.recv.side_effect = io.BytesIO(bytes(range(256))*400).read
        peer = BufferedPeer(client)
        publisher = Publisher(peer, Mock())
        publisher.handshaken = True
        publisher.window = 512
        for i in range(511):
            self.assertEqual(publisher.read(1), bytes([i%256]))
        client.sendall.assert_not_called()
        self.assertEqual(publisher.read(1), b'\xff')
        self.assertEqual(publisher.acked, 512)
        client.recv.assert_called_once_with(65536)
        self.assertEqual(publisher.read(65536), bytes(range(256))*256)
        self.assertEqual(client.recv.call_count, 2)
        peer.closed = True
        with self.assertRaises(EOFError):
            publisher.read(1)

    def test_worker_pipe_prioritizes_replies_and_pcm_then_latest_frame_under_backpressure(self):
        entered, resume, complete = (threading.Event() for _ in range(3))

        class SlowPipe(io.BytesIO):
            def write(self, data):
                if not self.tell():
                    entered.set()
                    resume.wait(2)
                return super().write(data[:7])  # exercise short writes too

            def flush(self):
                if self.getvalue().count(b'\n') == 5:
                    complete.set()

        stream = SlowPipe()
        output = WorkerOutput(stream)
        try:
            output.send(dict(event='frame', atMs=1))
            self.assertTrue(entered.wait(1))
            for i in range(2, 20):
                output.send(dict(event='frame', atMs=i))
            for i in (8, 17):
                output.send(dict(event='camera', atMs=i))
            reply = threading.Thread(target=output.send, args=(dict(id=1, ok=True),))
            reply.start()
            with output.cv:
                self.assertTrue(output.cv.wait_for(lambda: output.urgent == 1, timeout=1))
            resume.set()
            self.assertTrue(complete.wait(1))
            reply.join(1)
            self.assertFalse(reply.is_alive())
            self.assertEqual([json.loads(line) for line in stream.getvalue().splitlines()], [
                dict(event='frame', atMs=1), dict(id=1, ok=True), dict(event='camera', atMs=8),
                dict(event='camera', atMs=17), dict(event='frame', atMs=19)])
        finally:
            resume.set()
            output.stop_media()
            output.writer.join(1)

    def test_receiver_close_revokes_queued_output_and_does_not_block_controls(self):
        stream = io.BytesIO()
        output = WorkerOutput(stream)
        media = WindowsMedia('192.168.4.1', '-', 'unused', None, Mock(), output.stop_media)
        with output.serial:
            output.send(dict(event='frame', atMs=1))
            output.send(dict(event='camera', atMs=2))
            media.close()
        output.writer.join(1)
        self.assertFalse(output.writer.is_alive())
        output.send(dict(event='frame', atMs=3))
        output.send(dict(id=1, ok=True))
        self.assertEqual(json.loads(stream.getvalue()), dict(id=1, ok=True))

    def test_worker_pipe_failure_surfaces_on_next_decoder_event(self):
        stream = Mock()
        stream.write.side_effect = BrokenPipeError
        output = WorkerOutput(stream)
        output.send(dict(event='frame', atMs=1))
        output.writer.join(1)
        with self.assertRaises(BrokenPipeError):
            output.send(dict(event='camera', atMs=2))

    def test_media_decoder_bounds_both_input_and_muxer_buffering(self):
        args = MediaDecoder.command('ffmpeg')
        split = args.index('-i')
        before, after = args[:split], args[split+2:]
        self.assertEqual(before[before.index('-threads')+1], '1')
        self.assertEqual(before[before.index('-max_pixels')+1], '2359296')
        self.assertEqual(before[before.index('-probesize')+1], '524288')
        self.assertEqual(after[after.index('-threads')+1], '1')
        self.assertEqual(after[after.index('-q:v')+1], '4')
        self.assertEqual(after[after.index('-max_interleave_delta')+1], '20000')
        self.assertEqual(after[after.index('-cluster_time_limit')+1], '1')
        self.assertEqual(after[after.index('-flush_packets')+1], '1')
        vf = after[after.index('-filter_complex')+1]
        self.assertIn('+0.25', vf)
        self.assertIn("if(gte(iw,ih),min(720,iw),-2)", vf)

    @unittest.skipUnless(shutil.which('ffmpeg'), 'an existing FFmpeg is required for the optional Windows backend')
    def test_preview_preserves_flv_timestamps_at_25_and_30fps_and_caps_60fps(self):
        # The synthetic fixture advertises a low nominal frame rate in its AVC
        # header. Repeat a valid IDR at the actual wire rate, without libx264.
        decoder = Mock()
        Publisher(BufferedPeer(FakePeer(transcript())), lambda: decoder).run()
        tags = [call.args for call in decoder.feed.call_args_list]
        video_header, frame = (data for kind, pts, data in tags if kind == 9 and pts == 0)
        audio_header, aac = (data for kind, pts, data in tags if kind == 8 and pts == 0)
        for fps in (25, 30, 60):
            with self.subTest(fps=fps):
                frames = []
                worker = MediaDecoder(shutil.which('ffmpeg'),
                                      lambda k, d: frames.append(d['ptsMs']) if k == 'frame' else None)
                try:
                    worker.feed(9, 0, video_header)
                    worker.feed(8, 0, audio_header)
                    samples = [(9, round(i*1000/fps), frame) for i in range(fps*2)]
                    samples += [(8, round(i*1024/48), aac) for i in range(94)]
                    for item in sorted(samples, key=lambda tag: tag[1]):
                        worker.feed(*item)
                finally:
                    worker.close()
                rate = min(fps, 30)
                self.assertEqual(frames, [round(i*1000/rate) for i in range(2*rate)])

    @unittest.skipUnless(shutil.which('ffmpeg'), 'an existing FFmpeg is required for the optional Windows backend')
    def test_delayed_decoder_keeps_audio_and_video_receipt_before_resume(self):
        decoder = Mock()
        Publisher(FakePeer(transcript()), lambda: decoder).run()
        events, release = [], threading.Event()
        def delayed(stream):
            if not release.wait(3):
                raise ValueError('decoder blocked')
            yield from decoded_blocks(stream)
        with patch('win_media.decoded_blocks', delayed), patch('win_media.clock_ms') as clock:
            worker = MediaDecoder(shutil.which('ffmpeg'), lambda k,d: events.append((k,d)), 100)
            try:
                for call in decoder.feed.call_args_list:
                    clock.return_value = 1000 + call.args[1]
                    worker.feed(*call.args)
            finally:
                clock.return_value = 1700  # resume at 1510, before any output is read
                release.set()
                worker.close()
        self.assertEqual([d['sourceAtMs'] for k,d in events if k=='camera'], [1000,1021,1043,1064,1085,1106])
        self.assertEqual([(d['sourceAtMs'], d['captureEarliestMs']) for k,d in events if k=='frame'],
                         [(1000,900),(1500,1400)])
        self.assertIsNone(worker.source_time(9, 499))
        self.assertIsNone(worker.source_time(8, 108))

    @unittest.skipUnless(shutil.which('ffmpeg'), 'an existing FFmpeg is required for the optional Windows backend')
    def test_decoder_preserves_input_times_across_flv_timestamp_wrap(self):
        decoder = Mock()
        Publisher(FakePeer(transcript()), lambda: decoder).run()
        # Include negative unwrapped timestamps outside a signed 16-bit
        # block offset, the exact lower bound and an actual clock wrap.
        for start in (0xffff15a0, 0xffff2000, 0xffff4000, 0xffff6000, 0xffff8000, 0xfffffff0):
            with self.subTest(start=hex(start)):
                events = []
                worker = MediaDecoder(shutil.which('ffmpeg'), lambda k,d: events.append((k,d)), input_clock=lambda: 1000+pts)
                try:
                    for call in decoder.feed.call_args_list:
                        kind, pts, body = call.args
                        worker.feed(kind, (start + pts) & 0xffffffff, body)
                finally:
                    worker.close()
                frames = [d for k,d in events if k=='frame']
                self.assertEqual([d['ptsMs'] & 0xffffffff for d in frames], [start, (start+500) & 0xffffffff])
                self.assertEqual([d['sourceAtMs'] for d in frames], [1000,1500])
                self.assertEqual([d['sourceAtMs'] for k,d in events if k=='camera'], [1000,1021,1043,1064,1085,1106])

    @unittest.skipUnless(shutil.which('ffmpeg'), 'an existing FFmpeg is required for the optional Windows backend')
    def test_verified_publisher_to_jpeg_luma_pts_and_camera_pcm(self):
        samples = []
        run = Publisher(FakePeer(transcript()), lambda: MediaDecoder(shutil.which('ffmpeg'), lambda k,d:samples.append((k,d))))
        run.run()
        frames = [d for k,d in samples if k=='frame']
        self.assertEqual([d['ptsMs'] for d in frames], [0,500])
        grids = [base64.b64decode(d['lumaGrid']) for d in frames]
        self.assertEqual(list(map(len,grids)), [144,144])
        self.assertGreater(min(grids[1])-max(grids[0]),180)
        self.assertTrue(all(d['captureEarliestMs'] is None and base64.b64decode(d['jpeg']).startswith(b'\xff\xd8') for d in frames))
        audio = [base64.b64decode(d['pcm']) for k,d in samples if k=='camera' and d['sampleRateHz']==48000 and d['channels']==2]
        pts = [d['ptsMs'] for k,d in samples if k=='camera']
        self.assertEqual(pts[0], 0)
        self.assertEqual(pts, sorted(set(pts)))
        self.assertGreaterEqual(sum(map(len,audio)), 20000)
        self.assertGreater(max(abs(x[0]) for x in struct.iter_unpack('<h',b''.join(audio))),200)

    def test_decoder_bounds_and_unconfirmed_sta_are_rejected(self):
        with self.assertRaises(ValueError):
            list(decoded_blocks(io.BytesIO(b'\x00')))
        media = WindowsMedia('192.168.4.1','192.168.4.2','unused',None,lambda *_:None)
        with patch('win_media.socket.socket', side_effect=AssertionError):
            with self.assertRaises(ValueError):
                media.open_sta()
            media.close()
            with self.assertRaises(ValueError):
                media.listen()

    def test_wrong_tcp_peer_never_reaches_decoder(self):
        events=[]
        media=WindowsMedia('192.168.4.1','192.168.4.2','unused',None,lambda *e:events.append(e))
        server,wrong=Mock(),Mock()
        server.accept.side_effect=[(wrong,('192.168.4.3',4567)),OSError()]
        with patch('win_media.Publisher',side_effect=AssertionError):
            media.receive(server)
        wrong.close.assert_called_once_with()
        self.assertEqual(events,[])

    def test_auto_publisher_uses_the_connected_private_peer_and_revokes_on_eof(self):
        local, peer = '192.168.4.1', '192.168.4.9'
        events = []
        media = WindowsMedia(local, '-', 'unused', None, lambda *args: events.append(args))
        server, public, own, wrong, client = [Mock() for _ in range(5)]
        server.accept.side_effect = [(public, ('203.0.113.4', 5)), (own, (local, 6)),
                                     (wrong, (peer, 7)), (client, (peer, 8))]
        wrong.getsockname.return_value = ('192.168.4.2', 1935)
        client.getsockname.return_value = (local, 1935)
        client.getpeername.return_value = (peer, 8)
        publisher = Mock(published=False, done=False)
        def check():
            self.assertEqual(events, [('lifecycle', dict(type='rtmpPhase', phase='tcp'))])
            with self.assertRaises(ValueError):
                media.published_peer()
            publisher.published = True
            self.assertEqual(media.published_peer(), peer)
            with patch('win_media.socket.socket', side_effect=AssertionError):
                for invalid in (None, '192.168.4.10', local):
                    with self.assertRaises(ValueError):
                        media.open_sta(invalid)
            with patch('win_media.socket.socket') as udp, patch('win_media.threading.Thread'):
                media.open_sta(peer)
                udp.return_value.connect.assert_called_once_with((peer, 9004))
                media.close_sta()
            client.getpeername.return_value = ('192.168.4.10', 8)
            with self.assertRaises(ValueError):
                media.open_sta(peer)
            client.getpeername.return_value = (peer, 8)
            publisher.done = True
            with self.assertRaises(ValueError):
                media.published_peer()
        publisher.run.side_effect = check
        with patch('win_media.Publisher', return_value=publisher) as start:
            media.receive(server)
            start.assert_called_once()
            self.assertIs(start.call_args.args[0].client, client)
            self.assertTrue(start.call_args.args[0].closed)
        for rejected in (public, own, wrong):
            rejected.close.assert_called_once_with()
        with self.assertRaises(ValueError):
            media.published_peer()

    def test_private_worker_reports_peer_only_after_publish(self):
        media, output = Mock(), []
        media.published_peer.side_effect = [ValueError(), '192.168.4.9', OSError()]
        serve(media, Mock(), io.BytesIO(b'{"id":1,"op":"rtmp.peer"}\n{"id":2,"op":"rtmp.peer"}\n'
                                       b'{"id":3,"op":"rtmp.peer"}\n'), output.append, lambda:0)
        self.assertEqual(output,[dict(id=1,ok=False),dict(id=2,ok=True,value='192.168.4.9'),dict(id=3,ok=False)])

    def test_driver_buffer_ownership_mic_and_stop(self):
        events=[]
        mic_event=threading.Event()
        def emit(kind,p):
            events.append((kind,p))
            if kind=='mic':
                mic_event.set()
        driver=AudioDriver()
        audio=WindowsAudio(emit,driver)
        self.assertEqual(driver.ops,[])
        audio.begin('a',24000)
        audio.chunk('a',bytes(16))
        audio.end('a')
        self.assertEqual([d['phase'] for k,d in events if k=='playback'], ['start','end'])
        driver.mark_done=False
        audio.begin('b',24000)
        audio.chunk('b',bytes(16))
        audio.stop()
        self.assertEqual(driver.ops.count('waveOutClose'),2)
        audio.open_mic()
        with audio.cv:
            h=driver.input[0]
            ctypes.memmove(h.data,b'\x48\x01',2)
            h.recorded=2
            h.flags|=1
        self.assertTrue(mic_event.wait(1))
        self.assertEqual(base64.b64decode(next(d['pcm'] for k,d in events if k=='mic')),b'\x48\x01')
        audio.close()
        self.assertEqual(driver.ops.count('waveInUnprepareHeader'),6)
        self.assertEqual(driver.ops[-1],'waveInClose')
        self.assertFalse(any(p.get('type') == 'micInvalidated' for _,p in events))

    def test_mic_submission_failure_invalidates_handle_and_allows_reopening(self):
        driver, events = AudioDriver(), []
        audio = WindowsAudio(lambda k,d: events.append((k,d)), driver)
        with patch('win_audio.threading.Thread'):
            audio.open_mic()
        failed = audio.mic
        header = driver.input[0]
        header.recorded, header.flags = 2, 1
        driver.waveInAddBuffer = Mock(return_value=1)
        audio.capture(failed)
        self.assertTrue(failed.done and failed.error)
        self.assertIsNone(audio.mic)
        self.assertEqual(events, [('lifecycle',dict(type='mediaGap',stream='user_mic',dropped=1)),
                                  ('lifecycle',dict(type='micInvalidated'))])
        del driver.waveInAddBuffer
        audio.open_mic()
        self.assertIsNot(audio.mic, failed)
        audio.close()
        self.assertEqual(driver.ops.count('waveInClose'), 2)
        self.assertEqual(len(events), 2)

    def test_private_worker_clock_and_eof_do_not_open_devices(self):
        media,audio,output=Mock(),Mock(),[]
        serve(media,audio,io.BytesIO(b'{"id":1,"op":"clock"}\n'),output.append,lambda:1234.5)
        self.assertEqual(output,[dict(id=1,ok=True,value=1234.5)])
        self.assertEqual(media.method_calls,[unittest.mock.call.close()])
        self.assertEqual(audio.method_calls,[unittest.mock.call.close()])

    def test_worker_queue_full_replies_error_instead_of_crashing(self):
        gate = threading.Event()
        started = threading.Event()
        def slow_send(_data):
            started.set()
            gate.wait(2)
        media = Mock()
        media.send.side_effect = slow_send
        output = []
        lines = b''.join(
            f'{{"id":{i},"op":"sta.send","args":{{"bytes":"AA=="}}}}\n'.encode()
            for i in range(1, 32)
        )
        def release():
            started.wait(1)
            gate.wait(0.05)
            gate.set()
        threading.Thread(target=release, daemon=True).start()
        serve(media, Mock(), io.BytesIO(lines), output.append, lambda: 0)
        self.assertTrue(any(item.get('ok') is False for item in output), 'expected queue.Full to return ok=False')

    def test_sta_datagrams_ignores_udp_connreset_and_audio_emit_runs_without_cv_lock(self):
        emitted = []
        media = WindowsMedia('192.168.4.2', '192.168.4.9', '/bin/true', None, lambda k, d: emitted.append((k, d)))
        fake_sock = Mock()
        fake_sock.recv.side_effect = [ConnectionResetError('WSAECONNRESET'), b'12345678', OSError('closed')]
        media.udp = fake_sock
        media.datagrams(fake_sock)
        self.assertEqual(emitted[0][0], 'datagram')
        self.assertEqual(base64.b64decode(emitted[0][1]['bytes']), b'12345678')

        # WindowsAudio.emit must NEVER be invoked while audio.cv is locked (avoids shutdown deadlock).
        lock_held_on_emit = []
        end_seen = threading.Event()
        audio = None
        def check_emit(kind, data):
            # Acquire from another thread with a short timeout: if the emitting
            # thread holds audio.cv while waiting on t.join(), acquire times out
            # (deadlock); transient grabs by the background play() thread clear
            # immediately without flaking.
            acquired = []
            def probe():
                ok = audio.cv.acquire(timeout=0.2)
                if ok:
                    audio.cv.release()
                acquired.append(ok)
            t = threading.Thread(target=probe)
            t.start()
            t.join(1)
            lock_held_on_emit.append((kind, not acquired[0]))
            if kind == 'playback' and data.get('phase') == 'end':
                end_seen.set()
        driver = AudioDriver()
        audio = WindowsAudio(check_emit, driver)
        audio.begin('u1', 24000)
        audio.chunk('u1', bytes(16))
        audio.end('u1')
        self.assertTrue(end_seen.wait(1))
        audio.close()
        self.assertTrue(len(lock_held_on_emit) >= 3)
        self.assertTrue(all(not held for _, held in lock_held_on_emit), f'cv was held during emit: {lock_held_on_emit}')

