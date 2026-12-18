"""Offline tests: no device/network access or disk writes."""
import ast
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("duml",ROOT/"tools/duml.py")
duml=importlib.util.module_from_spec(spec)
spec.loader.exec_module(duml)
class OfflineTests(unittest.TestCase):
    def test_python_syntax(self):
        for directory in ("tools","bridges","scripts","tests"):
            for p in (ROOT/directory).rglob("*.py"):
                with self.subTest(path=str(p.relative_to(ROOT))):
                    ast.parse(p.read_text(),filename=str(p))

    def test_reference_tools_import_without_hardware_or_third_party_deps(self):
        subprocess.run([sys.executable, '-I', '-S', '-B', '-c',
                        'import sys; sys.path.insert(0, sys.argv[1]); import duml, udp_datalink, rndis_datalink, hg212_livestream, openpocket_ctrl',
                        str(ROOT/'tools')], cwd=ROOT, check=True)
    def test_published_frame_vector(self):
        # Non-credential vector from Osmosis MEDIA_PROTOCOL.md, commit
        # 207c5ca61a7d9f00fa2b625cceec38c77f769d61 (Holding playback mode).
        raw=bytes.fromhex("55110492020100a040020c01010001b63b")
        parsed=duml.parse(raw)
        self.assertEqual((parsed["cmd_set"],parsed["cmd_id"]),(2,12))
        self.assertEqual(parsed["payload"],bytes.fromhex("01010001"))
        self.assertEqual(duml.build(parsed["sender"],parsed["receiver"],parsed["seq"],
                                   parsed["flags"],parsed["cmd_set"],parsed["cmd_id"],
                                   parsed["payload"]),raw)

    def test_round_trip(self):
        for payload in (b"",b"hello",bytes(range(256))):
            result=duml.parse(duml.build(2,7,0x8092,0x40,7,0x45,payload))
            self.assertEqual(result["payload"],payload)
            self.assertEqual(result["seq"],0x8092)
    def test_bad_crc(self):
        f=bytearray(duml.build(2,7,1,0x40,7,0x45,b"test"));f[-1]^=1
        with self.assertRaises(ValueError):duml.parse(bytes(f))
    def test_truncated(self):
        f=duml.build(2,7,1,0x40,7,0x45,b"test")
        with self.assertRaises(ValueError):duml.parse(f[:-1])
    def test_stream(self):
        a=duml.build(2,7,1,0x40,7,0x45,b"one")
        b=duml.build(2,7,2,0x40,7,0x46,b"two")
        self.assertEqual([f["payload"] for f,_ in duml.stream_frames(b"noise"+a+b)],[b"one",b"two"])
if __name__=="__main__":unittest.main()
