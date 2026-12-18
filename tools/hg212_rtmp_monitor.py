#!/usr/bin/env python3
"""Observe decoded camera video and sound levels in one local RTMP session."""
from __future__ import annotations

import argparse
import hmac
import ipaddress
import json
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path


LAN = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
VIDEO = re.compile(r"\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:(\S+)")
AUDIO = re.compile(r"\bframe:\s*\d+\s+pts:\s*-?\d+\s+pts_time:(\S+)")
LEVEL = re.compile(r"lavfi\.astats\.Overall\.RMS_level=(-?inf|[-+.\d]+)\s*$")
LUMA = re.compile(r"\bmean:\[(\d+)")
PHASES = ("waiting", "baseline", "playback", "return")
PHASE_ALIASES = {
    "b": "baseline",
    "baseline": "baseline",
    "p": "playback",
    "playback": "playback",
    "r": "return",
    "return": "return",
    "s": "stop",
    "stop": "stop",
}

# ffmpeg prints both input and filtered output streams. Only the former
# identifies the codec/rate actually published by the camera.
NATIVE_VIDEO = re.compile(r"gate-video ([1-9]\d{0,4}) ([1-9]\d{0,4}) (-?\d+(?:\.\d+)?) (\d{1,3})")
NATIVE_AUDIO = re.compile(r"gate-audio ([1-9]\d{0,5}) (-?\d+(?:\.\d+)?) (-inf|-?\d+(?:\.\d+)?)")


@dataclass
class InputFormat:
    reading_input: bool = False
    video: tuple[str, int, int] | None = None
    audio: tuple[str, int] | None = None

    def read(self, line):
        # The Apple decoder emits these fields only after a decoded sample.
        if match := NATIVE_VIDEO.fullmatch(line.strip()):
            self.video = ("h264", int(match[1]), int(match[2]))
            return
        if match := NATIVE_AUDIO.fullmatch(line.strip()):
            self.audio = ("aac", int(match[1]))
            return
        if line.startswith("Input #0,"):
            self.reading_input = True
        elif line.startswith(("Stream mapping:", "Output #")):
            self.reading_input = False
        elif self.reading_input and re.match(r"\s*Stream #0:\d+", line):
            if self.video is None and (match := re.search(r"Video: (\w+).*?\b(\d{2,5})x(\d{2,5})\b", line)):
                codec, width, height = match.groups()
                self.video = (codec, int(width), int(height))
            if self.audio is None and (match := re.search(r"Audio: (\w+).*?\b(\d+) Hz\b", line)):
                self.audio = (match[1], int(match[2]))

    def matches(self, height):
        return bool(self.video and self.video[0] == "h264" and self.video[2] == height
                    and self.audio == ("aac", 48000))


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


def decoder_command(ffmpeg, source):
    return [ffmpeg, "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info",
            *source, "-map", "0:v:0?", "-map", "0:a:0?", "-vf", "showinfo",
            "-af", "astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,"
                   "ametadata=mode=print:key=lavfi.astats.Overall.RMS_level",
            "-f", "null", "-"]


@dataclass
class Track:
    count: int = 0
    last_pts: float | None = None
    max_pts_step: float = 0
    resets: int = 0
    first_arrival: float | None = None
    last_arrival: float | None = None
    max_arrival_gap: float = 0
    repeated_pts: int = 0

    def add(self, pts, now=None):
        if self.last_pts is not None:
            step = pts - self.last_pts
            if step < 0:
                self.resets += 1
            elif step == 0:
                self.repeated_pts += 1
            self.max_pts_step = max(self.max_pts_step, step)
        self.count += 1
        self.last_pts = pts
        if now is not None:
            if self.first_arrival is None:
                self.first_arrival = now
            if self.last_arrival is not None:
                self.max_arrival_gap = max(self.max_arrival_gap, now - self.last_arrival)
            self.last_arrival = now

    def covers(self, start, end):
        # A one-second gap is the field trial's coarse interruption threshold.
        return (self.count >= 2 and self.first_arrival is not None and self.last_arrival is not None
                and self.continuous()
                and 0 <= self.first_arrival - start <= 1 and 0 <= end - self.last_arrival <= 1)

    def continuous(self):
        return self.resets == self.repeated_pts == 0 and max(self.max_pts_step, self.max_arrival_gap) <= 1


@dataclass
class Interval:
    video: Track = field(default_factory=Track)
    audio: Track = field(default_factory=Track)
    peak: float | None = None
    luma_min: int | None = None
    luma_max: int | None = None

    def read(self, line, now=None):
        if match := NATIVE_VIDEO.fullmatch(line.strip()):
            self.video.add(float(match[3]), now)
            luma = int(match[4])
            self.luma_min = luma if self.luma_min is None else min(self.luma_min, luma)
            self.luma_max = luma if self.luma_max is None else max(self.luma_max, luma)
            return
        if match := NATIVE_AUDIO.fullmatch(line.strip()):
            self.audio.add(float(match[2]), now)
            level = float(match[3])
            self.peak = level if self.peak is None else max(self.peak, level)
            return
        for prefix, pattern, track in (("[Parsed_showinfo_", VIDEO, self.video),
                                       ("[Parsed_ametadata_", AUDIO, self.audio)):
            if prefix in line and (match := pattern.search(line)):
                try:
                    pts = float(match.group(1))
                except ValueError:
                    return
                if math.isfinite(pts):
                    track.add(pts, now)
                    if track is self.video and (luma := LUMA.search(line)):
                        mean = int(luma.group(1))
                        self.luma_min = mean if self.luma_min is None else min(self.luma_min, mean)
                        self.luma_max = mean if self.luma_max is None else max(self.luma_max, mean)
                return
        if "[Parsed_ametadata_" in line and (match := LEVEL.search(line)):
            level = float(match.group(1))
            self.peak = level if self.peak is None else max(self.peak, level)

    def summary(self):
        level = "unknown" if self.peak is None else f"{self.peak:.1f}"
        light = "unknown" if self.luma_min is None else f"{self.luma_min}..{self.luma_max}"
        return (f"video_frames={self.video.count} audio_blocks={self.audio.count} "
                f"luma_mean={light} loudest_block_dBFS={level} "
                f"max_pts_step_s(video/audio)={self.video.max_pts_step:.3f}/{self.audio.max_pts_step:.3f} "
                f"pts_backsteps(video/audio)={self.video.resets}/{self.audio.resets}")


def drain(stream, tag, events):
    try:
        for line in stream:
            events.put((tag, line, time.monotonic()))
    finally:
        events.put((tag + "_closed", "", time.monotonic()))


class GateMedia:
    """One publisher, one monotonic clock; markers delimit each action trial."""

    def __init__(self, height):
        self.height = height
        self.format = InputFormat()
        self.phase = "waiting"
        self.start = self.phase_start = 0.0
        self.interval = Interval()
        self.continuous = Interval()
        self.ok = True

    def read(self, line, now):
        if self.format.video is None or self.format.audio is None or line.startswith(("gate-video ", "gate-audio ")):
            previous = self.format.video, self.format.audio
            self.format.read(line)
            if self.format.video and self.format.audio and previous != (self.format.video, self.format.audio):
                if self.phase != "waiting" and not self.format.matches(self.height):
                    self.ok = False
                print(f"input_video={self.format.video} input_audio={self.format.audio} "
                      f"format_ok={self.format.matches(self.height)}", flush=True)
        if self.phase in ("baseline", "motion", "return"):
            self.interval.read(line, now)
            self.continuous.read(line, now)

    def mark(self, action, now):
        transitions = {"waiting": {"b": "baseline"}, "baseline": {"m": "motion", "e": "finished"},
                       "motion": {"r": "return"}, "return": {"m": "motion", "e": "finished"}}
        phase = transitions.get(self.phase, {}).get(action)
        if not phase:
            print(f"phase={self.phase}; valid markers={list(transitions.get(self.phase, {}))}, s=stop", flush=True)
            return
        if self.phase == "waiting":
            self.start = now
        else:
            self.ok &= self.report(self.phase, self.interval, self.phase_start, now)
        self.phase, self.phase_start, self.interval = phase, now, Interval()
        print(f"marker={phase} monotonic_s={now:.6f}", flush=True)
        if phase == "finished":
            self.ok &= self.report("all_marked_phases", self.continuous, self.start, now)

    @staticmethod
    def report(label, interval, start, end):
        tracks = (interval.video, interval.audio)
        ok = all(t.covers(start, end) for t in tracks)
        print(f"phase={label} start_mono={start:.6f} end_mono={end:.6f} {interval.summary()} "
              f"max_arrival_gap_s(video/audio)={tracks[0].max_arrival_gap:.3f}/{tracks[1].max_arrival_gap:.3f} "
              f"pts_repeats(video/audio)={tracks[0].repeated_pts}/{tracks[1].repeated_pts} "
              f"media_coverage={ok}", flush=True)
        return ok

    def finish(self, reason):
        ok = self.phase == "finished" and self.ok and self.format.matches(self.height)
        print(f"end={reason} monotonic_s={time.monotonic():.6f} input_video={self.format.video} "
              f"input_audio={self.format.audio} marked_media_ok={ok}", flush=True)
        return ok


class GateStateFile:
    """Local metadata shared with the movement trial on this same host."""

    def __init__(self, path):
        self.path = Path(path)
        # Never adopt or overwrite a previous run or an unrelated file.
        os.close(os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        self.session_id = uuid.uuid4().hex
        self.rtmp_publisher_tag = None
        self.last_update = -1.0

    def publish(self, gate, *, closed=False):
        now = time.monotonic()
        if not closed and now - self.last_update < 0.2:
            return
        state = {"version": 1, "session_id": self.session_id, "updated_mono_s": now,
                 "rtmp_publisher_tag": self.rtmp_publisher_tag,
                 "phase": "closed" if closed else gate.phase,
                 "phase_start_mono_s": gate.phase_start,
                 "video_mono_s": gate.continuous.video.last_arrival,
                 "audio_mono_s": gate.continuous.audio.last_arrival,
                 "coverage_ok": gate.ok and gate.continuous.video.continuous() and gate.continuous.audio.continuous(),
                 "format_ok": gate.format.matches(gate.height)}
        fd, tmp_name = tempfile.mkstemp(dir=self.path.parent)
        try:
            with os.fdopen(fd, "w") as tmp:
                json.dump(state, tmp, allow_nan=False)
            os.replace(tmp_name, self.path)
        finally:
            Path(tmp_name).unlink(missing_ok=True)
        self.last_update = now


def monitor(process, seconds, gate_height=None, state_file=None):
    events = queue.Queue()
    # Only an explicitly selected native receiver gets this anonymous pipe.
    # Its decoder's stdout is discarded. Never parse peer identity from logs.
    if state_file and process.stdout is not None:
        threading.Thread(target=drain, args=(process.stdout, "peer", events), daemon=True).start()
    for stream, tag in ((process.stderr, "decoder"), (sys.stdin, "operator")):
        threading.Thread(target=drain, args=(stream, tag, events), daemon=True).start()
    phase = "waiting"
    start = phase_start = tick = time.monotonic()
    window, total = Interval(), Interval()
    had_video = had_audio = False
    failure = None
    gate = GateMedia(gate_height) if gate_height else None
    if gate:
        print("Once both tracks flow: b=baseline, m=before motion, r=after settle (repeat m/r for each "
              "action), e=end measured interval before camera stop, s=stop receiver.", flush=True)
    else:
        print("Enter b(aseline) at live view. Enter p(layback) when the camera shows the Mimo playback notice. "
              "Enter r(eturn) after leaving the iPhone album and seeing live movement again. Enter s(top) to finish.",
              flush=True)
    try:
        while True:
            now = time.monotonic()
            if state_file:
                state_file.publish(gate)
            if now - tick >= 1:
                print(f"{now-start:.1f}s {phase} {window.summary()}", flush=True)
                window, tick = Interval(), now
            if now - start >= seconds:
                reason = "deadline"
                break
            try:
                tag, line, observed = events.get(timeout=0.1)
            except queue.Empty:
                continue
            if tag == "decoder_closed":
                reason = "input-ended"
                break
            if tag == "peer":
                match = re.fullmatch(r"gate-peer ([0-9a-f]{64})\n", line)
                if not match or state_file.rtmp_publisher_tag is not None:
                    state_file.rtmp_publisher_tag = None
                    failure, reason = "Invalid native publisher identity metadata.", "identity-error"
                    break
                state_file.rtmp_publisher_tag = match[1]
                continue
            if tag == "decoder":
                window.read(line)
                if gate:
                    gate.read(line, observed)
                else:
                    total.read(line)
                    had_video |= total.video.count > 0
                    had_audio |= total.audio.count > 0
                if line.strip() == "Gate 0 RTMP listening; waiting for one publisher":
                    print("Native RTMP receiver is listening.", flush=True)
                elif line.startswith(("gate-error ", "Gate 0 RTMP:", "Gate 0 socket or decoder unavailable")):
                    failure = "Native RTMP negotiation or system decoding failed."
                elif "Address already in use" in line:
                    failure = "Receiver port already in use."
                elif "Cannot assign requested address" in line or "Can't assign requested address" in line:
                    failure = "The bind address is unavailable on this Mac."
            if tag == "operator":
                raw_action = line.strip().lower()
                action = PHASE_ALIASES.get(raw_action, raw_action)
                if action == "stop":
                    reason = "operator-stop"
                    break
                if gate:
                    gate.mark(raw_action, observed)
                    phase = gate.phase
                    continue
                if action in PHASES[1:] and action != phase:
                    print(f"phase={phase} elapsed={now-phase_start:.1f}s {total.summary()}", flush=True)
                    phase, phase_start, window, total, tick = action, now, Interval(), Interval(), now
                elif action == phase:
                    print(f"already in phase={phase}", flush=True)
                elif raw_action:
                    print("Expected b(aseline), p(layback), r(eturn), or s(top).", flush=True)
    except KeyboardInterrupt:
        reason = "interrupted"
    finally:
        if state_file:
            state_file.publish(gate, closed=True)
    if failure:
        print(failure)
    if gate:
        return reason, gate.finish(reason) and failure is None
    print(f"phase={phase} elapsed={time.monotonic()-phase_start:.1f}s {total.summary()} end={reason}", flush=True)
    print(f"session_decoded_video={had_video} session_decoded_audio={had_audio}")
    return reason, had_video and had_audio


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="default, open no network socket")
    mode.add_argument("--listen", action="store_true", help="accept one publisher on the selected local interface")
    parser.add_argument("--bind", type=private_address, help="current private IPv4 address of the Mac")
    parser.add_argument("--seconds", type=int, default=240, help="wall-clock limit including publisher wait (1–3600)")
    parser.add_argument("--gate0", action="store_true", help="measure independent RTMP and motion phases")
    parser.add_argument("--height", type=int, choices=(480, 720), help="expected decoded picture height for --gate0")
    parser.add_argument("--state-file", help="new local metadata file for the Gate 0.2 controller on this host")
    parser.add_argument("--native-decoder", help="absolute path to the built macOS system decoder")
    parser.add_argument("--execute", action="store_true", help="authorize native RTMP listening")
    parser.add_argument("--i-understand-state-change", action="store_true")
    args = parser.parse_args(argv)
    if args.native_decoder and args.listen and not (args.execute and args.i_understand_state_change):
        parser.error("native reception requires --listen --execute --i-understand-state-change")
    if not 1 <= args.seconds <= 3600:
        parser.error("--seconds must be between 1 and 3600")
    if args.gate0 != (args.height is not None):
        parser.error("--gate0 and --height must be specified together")
    if args.state_file and not args.gate0:
        parser.error("--state-file requires --gate0")
    if not args.listen:
        if args.gate0:
            print(f"Dry run. Expect H.264 {args.height}p and AAC 48000 Hz. Mark b, optional m/r, then e.")
            return 0
        print("Dry run. Mark baseline during live view, playback when the camera shows the Mimo playback notice, "
              "and return when live view resumes after leaving the iPhone album.")
        return 0
    if not args.bind:
        parser.error("--listen requires --bind")
    url = f"rtmp://{args.bind}:1935/live/pocket"
    print(f"Publisher URL {url}", flush=True)
    if args.native_decoder:
        decoder = Path(args.native_decoder)
        if not decoder.is_absolute() or not decoder.is_file() or not os.access(decoder, os.X_OK):
            parser.error("--native-decoder requires an existing executable with an absolute path")
        command = [sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "bridges/windows/rtmp_receiver.py"),
                   "--execute", "--i-understand-state-change", "--bind", args.bind, "--decoder", str(decoder),
                   "--accept-seconds", str(args.seconds)]
    else:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            parser.error("use --native-decoder on macOS or select an existing ffmpeg")
        command = decoder_command(ffmpeg, ["-listen", "1", "-i", url])
    env = os.environ.copy()
    env.pop("FFREPORT", None)
    env["AV_LOG_FORCE_NOCOLOR"] = "1"
    try:
        state_file = GateStateFile(args.state_file) if args.state_file else None
    except OSError as exc:
        parser.error(f"cannot create a new Gate 0 state file: {exc}")
    peer_metadata = bool(args.native_decoder and state_file)
    if peer_metadata:
        command.extend(["--peer-session", state_file.session_id])
    with subprocess.Popen(command, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE if peer_metadata else subprocess.DEVNULL,
                          stderr=subprocess.PIPE, text=True, errors="replace", env=env) as proc:
        try:
            end, saw_both = monitor(proc, args.seconds, args.height, state_file)
            if end == "input-ended":
                code = proc.wait()
                print(f"decoder_exit={code} (an established RTMP publisher disconnect can also end the decoder)")
                if code != 0:
                    return 1
            return 0 if saw_both else 2
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


if __name__ == "__main__":
    sys.exit(main())
