![OpenPocket](docs/assets/hero.jpg)

<div align="center">

# OpenPocket

**Connect DJI Osmo Pocket 3 wirelessly to AI agents (DeepSeek Harness / MCP) or a local console — without DJI Mimo.**

[简体中文](README.md) · **English**

</div>

---

## Features

- **Wireless Video & Audio**: BLE pairing and Wi-Fi join with local RTMP streaming up to `1080p / 30 fps` + `48 kHz` built-in mic (optional `copy2SD` recording)
- **3-Axis Gimbal Control**: Continuous `5–120°/s` velocity control over STA `UDP:9004`, relative/absolute moves, presets, multi-point patrols, and 4 gimbal modes
- **Onboard ActiveTrack 6.0**: Box-select in the viewfinder or trigger subject tracking via tool calls without dropping the stream
- **Live Camera Parameters**: `1.0×–4.0×` zoom, autofocus, Product Showcase, exposure, white balance, and anti-flicker while streaming
- **Vision Diff & Local Streams**: `16×9` luma-grid change detection, web console, one-click privacy pause, and optional `127.0.0.1` read-only video/audio streams
- **Zero Runtime Dependencies**: Pure TypeScript / prebuilt ESM core with native bridges for macOS and Windows

## Install

Requirements: `Node.js 22.13+` (macOS: `macOS 14+` + `Swift CLI`; Windows: `Python 3.10+` + `FFmpeg` + VS C++17 `cl.exe`).

```sh
git clone https://github.com/raydiodroid/openpocket.git
cd openpocket

# Auto-detect installed hosts (DSH / Antigravity / Codex / Claude / Cursor / Gemini CLI)
node scripts/install.mjs --target auto
```

Or target specific hosts:

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity
node scripts/install.mjs --target codex
node scripts/install.mjs --target claude-code,cursor
```

Standalone local console (macOS / Windows):

```sh
node scripts/install.mjs
node dsh-openpocket/bin/openpocket-console.mjs
```

> Full setup guide (DSH Desktop import, Windows `windowsPaths`, host CLI / JSON / TOML configs): [docs/INSTALL.md](docs/INSTALL.md) *(CN)*.

## Architecture

![OpenPocket Architecture](docs/assets/architecture.svg)

## Documentation

- **Setup & Platforms**: [Install Guide](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **Core & Tools**: [dsh-openpocket (14 AI Tools)](dsh-openpocket/README.md) · [Architecture](docs/ARCHITECTURE.md) · [Status](docs/STATUS.md) · [Delivery](docs/DELIVERY.md)
- **Protocol Research**: [DUML Command Table](docs/research/DUML_COMMAND_TABLE.md) · [USB & Display Audit](docs/research/USB_AND_DISPLAY_BOUNDARY.md) · [Migration](docs/MIGRATION.md)
- **Mobile (Not Yet Integrated / Untested)**: [iOS Integration](docs/platforms/ios.md) (shared Swift/N-API source typechecks; not tested on device) · [Android Contract](docs/platforms/android.md) (protocol spec only; native bridge unimplemented)

## Verification

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-openpocket && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_openpocket_docs.py
```

## License

[Apache-2.0](LICENSE)
