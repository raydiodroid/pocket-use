"""Windows worker portable regression tests. No WinRT/WinMM calls or listening sockets."""
import base64
import ctypes
import io
from pathlib import Path
import shutil
import struct
import sys
import threading
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'desktop/windows'), str(ROOT/'tools')]
from gate0_rtmp_wire import Publisher
from gate0_swift_fixture import transcript
from test_gate0_rtmp_wire import FakePeer
from win_audio import WindowsAudio
from win_media import WindowsMedia, MediaDecoder, decoded_blocks
from worker import serve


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

    def test_private_worker_clock_and_eof_do_not_open_devices(self):
        media,audio,output=Mock(),Mock(),[]
        serve(media,audio,io.BytesIO(b'{"id":1,"op":"clock"}\n'),output.append,lambda:1234.5)
        self.assertEqual(output,[dict(id=1,ok=True,value=1234.5)])
        self.assertEqual(media.method_calls,[unittest.mock.call.close()])
        self.assertEqual(audio.method_calls,[unittest.mock.call.close()])

