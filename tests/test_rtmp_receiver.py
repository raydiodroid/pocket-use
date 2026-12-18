"""Offline tests: BytesIO, synthetic peers and mocked decoder file descriptors."""
import contextlib
import io
import os
import socket
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridges/windows"))
import rtmp_receiver as wire


def command(*args, stream=0):
    body = b"".join(wire.amf_encode(v) for v in args)
    return wire.message(20, body, stream=stream, channel=3)


class FakePeer:
    def __init__(self, chunks=b"", *, handshake=True):
        self.chunks = chunks
        self.unread = bytearray(b"\x03" + bytes(1536) if handshake else chunks)
        self.sent = []
        self.timeout_once = False

    def sendall(self, data):
        self.sent.append(data)
        if len(data) == 3073 and data[0] == 3:
            # A simple RTMP publisher returns the random/time sent in S1.
            self.unread.extend(data[1:1537] + self.chunks)

    def recv(self, n):
        if self.timeout_once:
            self.timeout_once = False
            raise socket.timeout()
        n = min(n, len(self.unread), 23)
        data = self.unread[:n]
        del self.unread[:n]
        return data


def decode_replies(packets):
    reader = wire.ChunkReader()
    result = []
    for packet in packets:
        stream = io.BytesIO(packet)
        while stream.tell() < len(packet):
            item = reader.next(stream.read)
            if item:
                result.append(item)
                if item[0] == 1:
                    reader.size = int.from_bytes(item[3], "big")
    return result


class RtmpWireTests(unittest.TestCase):
    def test_publish_transcript_handshake_negotiation_and_decoder(self):
        video = b"\x17\x01\0\0\0" + bytes(440)
        audio = b"\xaf\x01" + bytes(28)
        video_msg = bytearray(wire.message(9, video, stream=1, channel=6))
        video_msg[1:4] = wire.u24(375)
        audio_msg = bytearray(wire.message(8, audio, stream=1, channel=4))
        audio_msg[1:4] = wire.u24(345)
        transcript = b"".join([
            command("connect", 1, {"tcUrl": "example-redaction-marker", "app": "live"}),
            command("releaseStream", 2, None, "pocket"), command("FCPublish", 3, None, "pocket"),
            command("createStream", 4, None),
            command("publish", 0, None, "pocket", "live", stream=1),
            wire.message(5, struct.pack(">I", 256)),
            wire.message(4, struct.pack(">HI", 6, 12345)),
            video_msg, audio_msg, command("deleteStream", 0, None, 1)
        ])
        peer = FakePeer(transcript)
        start = mock.Mock()
        session = wire.Publisher(peer, start)
        session.run()
        self.assertTrue(session.done)
        start.assert_called_once_with()
        self.assertEqual(start.return_value.feed.call_args_list, [
            mock.call(9, 375, video), mock.call(8, 345, audio)])
        start.return_value.close.assert_called_once_with()
        replies = decode_replies(peer.sent[1:])
        commands = [(stream, wire.amf_values(body)) for kind, stream, _, body in replies if kind == 20]
        self.assertEqual(commands[0][1][3]["code"], "NetConnection.Connect.Success")
        self.assertIn((0, ["_result", 4.0, None, 1.0]), commands)
        self.assertEqual((commands[-1][0], commands[-1][1][3]["code"]), (1, "NetStream.Publish.Start"))
        self.assertTrue(any(k == 4 and b == struct.pack(">HI", 7, 12345) for k, _, _, b in replies))
        acks = [int.from_bytes(b, "big") for k, _, _, b in replies if k == 3]
        self.assertGreater(len(acks), 1)
        self.assertGreater(acks[-1], acks[0])
        self.assertNotIn(b"example-redaction-marker", b"".join(peer.sent))

    def test_chunk_interleave_compression_extended_timestamp_and_abort(self):
        r = wire.ChunkReader()
        r.size = 2
        # Extended channel and timestamp, three-byte message divided across two chunks.
        head = b"\x00\x07" + wire.u24(0xffffff) + wire.u24(3) + b"\x09" + struct.pack("<I", 1)
        ext = struct.pack(">I", 0xfffffff0)
        interleaved = (head + ext + b"ab" + wire.message(8, b"x", stream=1, channel=4)
                       + b"\xc0\x07" + ext + b"c")
        read = io.BytesIO(interleaved).read
        self.assertIsNone(r.next(read))
        self.assertEqual(r.next(read), (8, 1, 0, b"x"))
        self.assertEqual(r.next(read), (9, 1, 0xfffffff0, b"abc"))
        self.assertEqual(r.buffered, 0)
        # fmt1/2 specify deltas, standalone fmt3 inherits its predecessor's delta.
        rest = (b"\x40\x07" + wire.u24(32) + wire.u24(1) + b"\x09d"
                + b"\x80\x07" + wire.u24(3) + b"e" + b"\xc0\x07f")
        read = io.BytesIO(rest).read
        self.assertEqual([r.next(read)[2:] for _ in range(3)], [(16, b"d"), (19, b"e"), (22, b"f")])
        self.assertIsNone(r.next(io.BytesIO(head + ext + b"ab").read))
        r.abort(71)
        self.assertEqual(r.buffered, 0)
        self.assertNotIn(71, r.channels)

    def test_malformed_or_unfinished_chunks_are_rejected(self):
        r = wire.ChunkReader()
        with self.assertRaisesRegex(wire.ProtocolError, "compressed"):
            r.next(io.BytesIO(b"\xc2").read)
        raw = b"\x02" + wire.u24(0) + wire.u24(wire.MAX_MESSAGE + 1) + b"\x14" + bytes(4)
        with self.assertRaisesRegex(wire.ProtocolError, "limit"):
            r.next(io.BytesIO(raw).read)
        r.size = 1
        raw = wire.message(9, b"ab", size=1)
        self.assertIsNone(r.next(io.BytesIO(raw).read))
        with self.assertRaisesRegex(wire.ProtocolError, "unfinished"):
            r.next(io.BytesIO(raw).read)

    def test_failures_close_decoder_and_never_log_amf_properties(self):
        body = b"private-decoy-marker"
        for case, suffix, started in (
            ("incorrect-app", command("connect", 1, {"app": body.decode()}), False),
            ("early", wire.message(8, b"\xaf\x01", stream=1), False),
            ("wrong-key", command("connect", 1, {"app": "live"}) + command("createStream", 2, None) +
                command("publish", 0, None, body.decode(), "live", stream=1), False),
            ("bad-codec", command("connect", 1, {"app": "live"}) + command("createStream", 2, None) +
                command("publish", 0, None, "pocket", "live", stream=1) +
                wire.message(9, b"\x10" + body, stream=1), True),
        ):
            with self.subTest(case=case):
                peer = FakePeer(suffix)
                start = mock.Mock()
                with self.assertRaises(wire.ProtocolError) as failed:
                    wire.Publisher(peer, start).run()
                self.assertNotIn(body.decode(), str(failed.exception))
                self.assertEqual(start.called, started)
                self.assertEqual(start.return_value.close.called, started)

    def test_bad_handshake_or_eof_never_starts_decoder(self):
        start = mock.Mock()
        for payload, exception in ((b"\x06", wire.ProtocolError), (b"\x03", EOFError)):
            with self.assertRaises(exception):
                wire.Publisher(FakePeer(payload, handshake=False), start).run()
        start.assert_not_called()

    def test_clean_publisher_eof_vs_truncated_message(self):
        publish = (command("connect", 1, {"app": "live"}) + command("createStream", 2, None)
                   + command("publish", 0, None, "pocket", "live", stream=1))
        packet = wire.message(8, b"\xaf\x01" + bytes(150), stream=1, channel=4)
        start = mock.Mock()
        wire.Publisher(FakePeer(publish + packet), start).run()
        start.return_value.feed.assert_called_once()
        start.return_value.close.assert_called_once()
        # EOF partway through a header, at an unfinished chunk boundary,
        # or in the final body must all be reported as truncation.
        for length in (1, 12 + 128, len(packet) - 1):
            with self.subTest(length=length):
                start = mock.Mock()
                with self.assertRaises(EOFError):
                    wire.Publisher(FakePeer(publish + packet[:length]), start).run()
                start.return_value.feed.assert_not_called()
                start.return_value.close.assert_called_once()

    def test_limits_on_command_metadata_and_control_sizes(self):
        for payload in (b"\x03\x00\x01x\x05\x00\x01x\x05\x00\x00\x09", b"\x02\x00\x04x",
                        b"\x0a"+struct.pack(">I", 513), bytes(33000), b"\x02\x00\x01\xff"):
            with self.assertRaises(wire.ProtocolError):
                wire.amf_values(payload)
        self.assertEqual(wire.amf_values(b"\x08"+bytes(4)+b"\0\x01x\x01\x01\0\0\x09"), [{"x": True}])
        session = wire.Publisher(FakePeer(), mock.Mock())
        for kind, stream, data in ((1, 0, bytes(4)), (1, 0, struct.pack(">I", wire.MAX_CHUNK + 1)),
                                  (4, 2, bytes(6)), (5, 0, bytes(4)), (17, 0, b"x")):
            with self.assertRaises(wire.ProtocolError):
                session.handle(kind, stream, 0, data)

    def test_timeouts_and_keepalive(self):
        peer = FakePeer(b"a", handshake=False)
        peer.timeout_once = True
        session = wire.Publisher(peer, mock.Mock())
        session.handshaken = True
        self.assertEqual(session.read(1), b"a")
        self.assertEqual(decode_replies(peer.sent)[0][3][:2], b"\0\x06")
        session.negotiation_deadline = 0
        with self.assertRaisesRegex(wire.ProtocolError, "timed out"):
            session.read(1)

    def test_pipe_framing_and_bounded_backpressure_without_child_process(self):
        mock_proc = mock.Mock()
        mock_proc.stdin.fileno.return_value = 5
        mock_proc.wait.return_value = 0
        chunks = bytearray()
        def partial_write(fd, data):
            self.assertEqual(fd, 5)
            chunks.extend(data[:3])
            return min(3, len(data))
        with mock.patch.object(wire.subprocess, "Popen", return_value=mock_proc) as popen, \
                mock.patch.object(wire.os, "set_blocking"), mock.patch.object(wire.os, "write", partial_write), \
                mock.patch.object(wire.select, "select", return_value=([], [5], [])):
            pipe = wire.DecoderPipe("/dummy/decoder")
            pipe.feed(9, 1234, b"abcdefgh")
            self.assertEqual(chunks, struct.pack(">BII", 9, 1234, 8) + b"abcdefgh")
            with mock.patch.object(wire.select, "select", return_value=([], [], [])):
                with self.assertRaisesRegex(wire.ProtocolError, "back-pressure"):
                    pipe.feed(8, 1244, b"abc")
            pipe.close()
        self.assertEqual(popen.call_args.args[0], ["/dummy/decoder", "--execute", "--i-understand-state-change"])
        mock_proc.stdin.close.assert_called_once_with()

    def test_dry_run_and_invalid_cli_do_not_open_sockets_or_launch_children(self):
        with mock.patch.object(socket, "socket", side_effect=AssertionError("opened socket")), \
                mock.patch.object(wire.subprocess, "Popen", side_effect=AssertionError("started process")), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(wire.main([]), 0)
            self.assertEqual(wire.main(["--dry-run"]), 0)
            for argv in (["--execute"], ["--bind", "0.0.0.0"], ["--bind", "203.0.113.1"],
                         ["--execute", "--dry-run"], ["--port", "0"], ["--accept-seconds", "0"],
                         ["--bind", "192.168.1.9", "--decoder", "/dummy", "--execute"],
                         ["--bind", "192.168.1.9", "--decoder", "decoder", "--execute",
                          "--i-understand-state-change"]):
                with self.assertRaises(SystemExit):
                    wire.main(argv)

    def test_sigterm_unwinds_session_and_reaps_unresponsive_decoder(self):
        with self.assertRaises(wire.ReceiverStopped):
            wire.stop_receiver(None, None)
        mock_proc = mock.Mock()
        mock_proc.wait.side_effect = [wire.subprocess.TimeoutExpired("decoder", 1), 0]
        with mock.patch.object(wire.subprocess, "Popen", return_value=mock_proc), \
                mock.patch.object(wire.os, "set_blocking"):
            pipe = wire.DecoderPipe("/dummy")
        with self.assertRaisesRegex(wire.ProtocolError, "shutdown timeout"):
            pipe.close()
        mock_proc.stdin.close.assert_called_once_with()
        mock_proc.kill.assert_called_once_with()
        self.assertEqual(mock_proc.wait.call_args_list, [mock.call(1), mock.call()])

    def test_single_private_listener_via_mock_and_failure_cleanup(self):
        args = ["--execute", "--i-understand-state-change", "--bind", "192.168.8.2",
                "--decoder", sys.executable, "--accept-seconds", "21"]
        with mock.patch.object(socket, "socket") as constructor, \
                mock.patch.object(wire, "Publisher") as publisher, contextlib.redirect_stderr(io.StringIO()):
            listener = constructor.return_value.__enter__.return_value
            accepted = mock.MagicMock()
            listener.accept.return_value = accepted, ("192.168.8.3", 32109)
            publisher.return_value.run.side_effect = wire.ReceiverStopped
            self.assertEqual(wire.main(args), 130)
            listener.bind.assert_called_once_with(("192.168.8.2", 1935))
            listener.listen.assert_called_once_with(1)
            listener.settimeout.assert_called_once_with(21)
            listener.accept.assert_called_once_with()
            accepted.__exit__.assert_called_once()
            listener.accept.return_value = accepted, ("9.8.7.6", 32109)
            self.assertEqual(wire.main(args), 2)
            self.assertEqual(publisher.call_count, 1)

    def test_accept_binds_only_kernel_peer_to_private_monitor_pipe(self):
        session = "a" * 32
        args = ["--execute", "--i-understand-state-change", "--bind", "192.168.8.2",
                "--decoder", sys.executable, "--peer-session", session]
        peer = "192.168.8.3"
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd) as reader, mock.patch.object(socket, "socket") as sockets, \
                mock.patch.object(wire, "Publisher"), contextlib.redirect_stderr(io.StringIO()) as logs:
            listener = sockets.return_value.__enter__.return_value
            listener.accept.return_value = mock.MagicMock(), (peer, 32000)
            with os.fdopen(write_fd, "w") as writer, contextlib.redirect_stdout(writer):
                self.assertEqual(wire.main(args), 0)
            private_line = reader.read()
            self.assertEqual(private_line, "gate-peer " + wire.publisher_tag(session, peer) + "\n")
            self.assertNotIn(peer, private_line + logs.getvalue())
            self.assertNotEqual(wire.publisher_tag("b"*32, peer), wire.publisher_tag(session, peer))
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()), \
                mock.patch.object(socket, "socket", side_effect=AssertionError):
            with self.assertRaises(SystemExit):
                wire.main(args)


if __name__ == "__main__":
    unittest.main()
