import argparse
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tools import hg212_rtmp_monitor as trial


class MonitorTest(unittest.TestCase):
    def test_dry_run_never_spawns_decoder(self):
        with patch("subprocess.Popen", side_effect=AssertionError), redirect_stdout(io.StringIO()):
            self.assertEqual(trial.main([]), 0)
            self.assertEqual(trial.main(["--dry-run"]), 0)
            self.assertEqual(trial.main(["--gate0", "--height", "480"]), 0)

    def test_native_listener_requires_both_flags_before_subprocess(self):
        args = ["--gate0", "--listen", "--bind", "192.168.2.3", "--height", "480", "--native-decoder", "/missing"]
        with patch("subprocess.Popen", side_effect=AssertionError), redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            for flags in ([], ["--execute"], ["--i-understand-state-change"], ["--exe", "--i-understand-state-change"]):
                with self.assertRaises(SystemExit):
                    trial.main(args + flags)
            self.assertEqual(trial.main(["--native-decoder", "/missing", "--dry-run"]), 0)

    def test_native_decoder_metrics_and_midstream_format_change(self):
        gate = trial.GateMedia(480)
        with redirect_stdout(io.StringIO()):
            gate.read("gate-video 854 480 0.010 21", 1)
            gate.read("gate-audio 48000 0.020 -inf", 1.01)
            self.assertTrue(gate.format.matches(480))
            gate.mark("b", 2)
            gate.read("gate-video 854 480 0.040 220", 2.1)
            gate.read("gate-audio 48000 0.042 -12.5", 2.1)
            gate.read("gate-audio 48000 NaN NaN", 2.2)
            self.assertEqual((gate.interval.video.count, gate.interval.luma_max), (1, 220))
            self.assertEqual((gate.interval.audio.count, gate.interval.peak), (1, -12.5))
            gate.read("gate-audio 44100 0.063 -8.1", 2.3)
            gate.read("gate-audio 48000 0.084 -10.0", 2.4)
            self.assertFalse(gate.ok)

    def test_gate_uses_the_input_tracks_not_decoder_output(self):
        fmt = trial.InputFormat()
        for line in ("Input #0, flv, from ...", "  Stream #0:0: Video: h264 (High), yuv420p, 1280x720",
                     "  Stream #0:1: Audio: aac (LC), 44100 Hz, stereo", "Stream mapping:",
                     "  Stream #0:0: Video: h264, 854x480", "  Stream #0:1: Audio: aac, 48000 Hz"):
            fmt.read(line)
        self.assertEqual(fmt.video, ("h264", 1280, 720))
        self.assertEqual(fmt.audio, ("aac", 44100))
        self.assertFalse(fmt.matches(720))

    def test_gate_checks_both_tracks_and_gaps_across_phase_markers(self):
        def run(motion_audio_pts, return_audio=True):
            gate = trial.GateMedia(480)
            for line in ("Input #0, flv, from ...", "  Stream #0:0: Video: h264, 854x480",
                         "  Stream #0:1: Audio: aac (LC), 48000 Hz"):
                gate.read(line, 9)
            for step, marker in enumerate(("b", "m", "r")):
                start = 10 + step
                gate.mark(marker, start)
                for t in (0.1, 0.8):
                    gate.read(f"[Parsed_showinfo_0] n: 1 pts: 2 pts_time:{step+t}", start+t)
                    if step != 2 or return_audio:
                        pts = (motion_audio_pts if step >= 1 else 0) + step + t
                        gate.read(f"[Parsed_ametadata_0] frame:1 pts:2 pts_time:{pts}", start+t)
            gate.mark("e", 13)
            return gate.finish("input-ended")

        with redirect_stdout(io.StringIO()):
            self.assertTrue(run(0))
            self.assertFalse(run(2))
            self.assertFalse(run(0, return_audio=False))
            self.assertFalse(trial.GateMedia(720).finish("deadline"))

    def test_gate_state_file_is_new_and_marks_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "trial.json"
            gate = trial.GateMedia(480)
            writer = trial.GateStateFile(path)
            writer.publish(gate)
            first = json.loads(path.read_text())
            self.assertEqual(first["phase"], "waiting")
            self.assertIsNone(first["video_mono_s"])
            with self.assertRaises(FileExistsError):
                trial.GateStateFile(path)
            writer.publish(gate, closed=True)
            last = json.loads(path.read_text())
            self.assertEqual(last["phase"], "closed")
            self.assertEqual(first["session_id"], last["session_id"])

    def test_0600_state_takes_peer_only_from_native_receiver_pipe(self):
        # Run the three drain sources deterministically, with no device or processes.
        class InlineThread:
            def __init__(self, target, args, daemon):
                self.run = lambda: target(*args)
            def start(self):
                self.run()

        address = "192.168.8.3"
        with tempfile.TemporaryDirectory() as folder, patch.object(trial.threading, "Thread", InlineThread), \
                patch.object(trial.sys, "stdin", io.StringIO()), redirect_stdout(io.StringIO()) as logs:
            for mode in ("native", "legacy", "duplicate"):
                path = Path(folder) / mode
                writer = trial.GateStateFile(path)
                tag = trial.publisher_tag(writer.session_id, address)
                line = "gate-peer " + tag + "\n"
                # Even a decoder stderr line in the correct syntax is not evidence.
                proc = SimpleNamespace(stdout=None if mode == "legacy" else io.StringIO(line * (1 + (mode == "duplicate"))),
                                       stderr=io.StringIO(line))
                trial.monitor(proc, 2, 480, writer)
                contents = path.read_text()
                self.assertEqual(json.loads(contents)["rtmp_publisher_tag"], tag if mode == "native" else None)
                self.assertNotIn(address, contents)
                self.assertNotIn(tag, logs.getvalue())
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_receiver_interface(self):
        self.assertEqual(trial.private_address("172.16.0.2"), "172.16.0.2")
        for value in ("0.0.0.0", "224.0.0.1", "8.8.8.8", "localhost", "::1", "192.168.2.7/x"):
            with self.subTest(value=value), self.assertRaises(argparse.ArgumentTypeError):
                trial.private_address(value)

    def test_gap_and_silent_audio_are_visible(self):
        interval = trial.Interval()
        for pts in ("0", "0.5", "0.125"):
            interval.read(f"[Parsed_ametadata_1 @ 0x3] frame:1 pts:10 pts_time:{pts}")
        interval.read("[Parsed_ametadata_1 @ 0x3] lavfi.astats.Overall.RMS_level=-inf")
        interval.read("a private publisher log line")
        self.assertEqual(interval.audio.count, 3)
        self.assertEqual(interval.video.count, 0)
        self.assertEqual(interval.audio.resets, 1)
        self.assertEqual(interval.audio.max_pts_step, 0.5)
        self.assertIn("loudest_block_dBFS=-inf", interval.summary())
        self.assertNotIn("private", interval.summary())

    def test_single_letter_phase_aliases(self):
        self.assertEqual(trial.PHASE_ALIASES["b"], "baseline")
        self.assertEqual(trial.PHASE_ALIASES["p"], "playback")
        self.assertEqual(trial.PHASE_ALIASES["r"], "return")
        self.assertEqual(trial.PHASE_ALIASES["s"], "stop")
        import threading
        done = threading.Event()
        class BlockingStderr:
            def __iter__(self):
                done.wait(timeout=2)
                return iter(())
        fake_proc = type("FakeProc", (), {"stderr": BlockingStderr()})()
        try:
            with patch.object(trial.sys, "stdin", io.StringIO("b\nb\np\nr\ns\n")), \
                 io.StringIO() as buf, redirect_stdout(buf):
                reason, saw_both = trial.monitor(fake_proc, seconds=5)
                out = buf.getvalue()
        finally:
            done.set()
        self.assertEqual(reason, "operator-stop")
        self.assertFalse(saw_both)
        self.assertIn("already in phase=baseline", out)
        self.assertIn("phase=baseline", out)
        self.assertIn("phase=playback", out)
        self.assertIn("phase=return", out)

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires optional ffmpeg")
    def test_gate_recognizes_both_encoded_low_power_profiles(self):
        ffmpeg = shutil.which("ffmpeg")
        env = {k: v for k, v in os.environ.items() if k != "FFREPORT"}
        encoders = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True,
                                  env=env, check=True, timeout=10)
        if b"libx264 " not in encoders.stdout:
            self.skipTest("requires optional libx264 encoder for synthetic media")
        for height, width in ((480, 854), (720, 1280)):
            with self.subTest(height=height):
                command = [ffmpeg, "-nostdin", "-loglevel", "error",
                           "-f", "lavfi", "-i", f"testsrc2=s={width}x{height}:r=25",
                           "-f", "lavfi", "-i", "sine=r=48000", "-t", "1",
                           "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast",
                           "-c:a", "aac", "-f", "flv", "pipe:1"]
                flv = subprocess.run(command, capture_output=True, env=env, check=True, timeout=10)
                decoded = subprocess.run(trial.decoder_command(ffmpeg, ["-i", "pipe:0"]), input=flv.stdout,
                                         capture_output=True, env=env, check=True, timeout=10)
                fmt, interval = trial.InputFormat(), trial.Interval()
                for line in decoded.stderr.decode().splitlines():
                    fmt.read(line)
                    interval.read(line)
                self.assertTrue(fmt.matches(height))
                self.assertEqual(interval.video.count, 25)
                self.assertGreater(interval.audio.count, 0)

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires optional ffmpeg")
    def test_decodes_synthetic_sound_video_and_single_track_streams(self):
        ffmpeg = shutil.which("ffmpeg")
        env = {k: v for k, v in os.environ.items() if k != "FFREPORT"}
        video = ["-f", "lavfi", "-i", "testsrc2=size=32x32:rate=10"]
        audio = ["-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000"]
        for has_video, has_audio in ((True, True), (True, False), (False, True)):
            with self.subTest(video=has_video, audio=has_audio):
                inputs = (video if has_video else []) + (audio if has_audio else [])
                stream = subprocess.run([ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
                                         *inputs, "-t", "0.8", "-c:v", "flv", "-c:a", "aac",
                                         "-f", "flv", "pipe:1"], capture_output=True, timeout=10,
                                        check=True, env=env)
                decode = subprocess.run(trial.decoder_command(ffmpeg, ["-i", "pipe:0"]),
                                        input=stream.stdout, capture_output=True, check=True, timeout=10, env=env)
                interval = trial.Interval()
                for line in decode.stderr.decode().splitlines():
                    interval.read(line)
                self.assertEqual(interval.video.count > 0, has_video)
                self.assertEqual(interval.audio.count > 0, has_audio)
                self.assertEqual(interval.luma_min is not None, has_video)
                if has_audio:
                    self.assertGreater(interval.peak, -40)
                    self.assertLess(interval.peak, -5)
                else:
                    self.assertIsNone(interval.peak)


if __name__ == "__main__":
    unittest.main()
