"""Emit an in-memory RTMP publish transcript to stdout for tests/swift/BridgeSmoke.swift.
Bytes are synthetic 32px light patterns and 48 kHz silence/tone from gate0_media_decoder.swift.
"""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridges/windows"))
from rtmp_receiver import amf_encode, message


def command(*args, stream=0):
    return message(20, b"".join(amf_encode(v) for v in args), stream=stream, channel=3)


def transcript():
    parts = [command("connect", 1, {"app": "live"}), command("createStream", 2, None),
             command("publish", 0, None, "pocket", "live", stream=1)]
    samples = [
        (9, 0, "17000000000142c00affe100156742c00adc96c044000003000400000300103c489e01000468ce0fc8"),
        (9, 0, "17010000000000000c6588843a2628000902c9d75e"),
        (9, 500, "17010000000000000d658882010a2628000ccc49d75e"),
        (8, 0, "af00119056e500"),
        (8, 0, "af01211004608c1c"),
        (8, 21, "af01211004608c1c"),
        (8, 43, "af01211004608c1c"),
        (8, 64, "af01212004608c1c"),
        (8, 85, "af012144cc87ffc604b972e3eff7e3ff87ddf6fbfeb01000eec16020e53a8cb4592d325664b49a4533317c0b13688885887ec3c5bbbde31cad1139489491f3669975110831e8158eaca69d8a45d2f2a0ae39d0bdf3d0d9663020c1831f7fbf1ffc3eefb7dff580000038"),
        (8, 106, "af01217513b5a991027bf3f60095e79f8af6e0122cf2585cc928d30951ae4a1c625265fe0bfa593856f009613c6c43213fec1f92fa976b76568ec5a2dfe4c8f8618618389b333633213bbbf6e0e6d4e38e2c52d9a9c9dafb3b99a0a5b6761a3df9fb004af3cfc57b70000000001c"),
    ]
    for kind, stamp, sample in samples:
        packet = bytearray(message(kind, bytes.fromhex(sample), stream=1, channel=6 if kind == 9 else 4))
        packet[1:4] = stamp.to_bytes(3, "big")
        parts.append(packet)
    parts.append(command("deleteStream", 0, None, 1))
    return b"".join(parts)


if __name__ == "__main__":
    sys.stdout.buffer.write(transcript())
