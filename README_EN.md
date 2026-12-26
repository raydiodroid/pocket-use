![PocketUse](docs/assets/hero.png)

<div align="center">

# PocketUse

**Wireless embodied camera perception & control layer for AI agents via Pocket cameras (DeepSeek Harness / MCP plugin).**

[![GitHub Release](https://img.shields.io/github/v/release/raydiodroid/pocket-use?include_prereleases&style=flat-square&label=release&color=4D6BFE)](https://github.com/raydiodroid/pocket-use/releases)
[![Downloads](https://img.shields.io/github/downloads/raydiodroid/pocket-use/total?style=flat-square&label=downloads&color=0ea5e9)](https://github.com/raydiodroid/pocket-use/releases)
[![License](https://img.shields.io/github/license/raydiodroid/pocket-use?style=flat-square&color=10b981)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](docs/INSTALL.md)
[![GitHub Stars](https://img.shields.io/github/stars/raydiodroid/pocket-use?style=flat-square)](https://github.com/raydiodroid/pocket-use/stargazers)

[简体中文](README.md) · **English**

</div>

---

## Capabilities

- **AI Camera Perception & Control**: Exposes live video, onboard audio, and device control interfaces to DeepSeek Harness and MCP clients, enabling AI agents to observe scenes, adjust framing, and orchestrate capture operations via tool calls.
- **Comprehensive Native Control Coverage**: Wirelessly supports the vast majority of DJI Osmo Pocket 3's native controls, including 3-axis gimbal motion (continuous steering, positioning, recenter, 180° flip, multi-point patrols, and instant braking), onboard ActiveTrack 6.0 subject tracking, plus live zoom, autofocus, exposure, white balance, and microSD recording.
- **Local Web Console & Privacy Controls**: Provides a built-in local console featuring live preview, a 360° gimbal pad, mode switching, and one-click Privacy Pause for immediate switching between automated AI control and manual operation.
- **Local Read-Only Media Streams**: Optionally publishes local read-only video and audio streams for external recording, broadcasting, or vision processing pipelines.

## Installation

Supports **macOS** and **Windows** (`Node.js 22.13+`; building from source requires `Swift CLI` on macOS, or VS C++17 `cl.exe` on Windows — no Python or FFmpeg required).

```sh
git clone https://github.com/raydiodroid/pocket-use.git
cd pocket-use
node scripts/install.mjs --target auto
```

Target specific hosts (`dsh` / `antigravity` / `codex` / `claude-code` / `claude-desktop` / `cursor` / `gemini`):

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity,codex
```

> Complete configuration (DSH Desktop import, Windows `windowsPaths`, manual CLI / JSON / TOML setup): [docs/INSTALL.md](docs/INSTALL.md) *(CN)*.

## Usage

1. **Launch the Console**:
   - **DeepSeek Harness**: Restart DSH, then enter `/pocket` in chat or open the **PocketUse** card in the right sidebar.
   - In **Codex Desktop**, restart the app and select **PocketUse** in the conversation’s right panel. Choose a connection mode at the top. USB Webcam skips scanning by default. See [Codex setup](docs/INSTALL.md#codex-对话侧栏) (Chinese).
   - In **Antigravity**, open the PocketUse side panel. In standard MCP clients such as Claude and Cursor, call `pocket_console` and open the returned local URL in a browser.
   - **Standalone Console (macOS / Windows)**: Run `node dsh-pocket-use/bin/pocket-use-console.mjs` and open the printed local URL in a browser.
2. **For wireless use**, power on Pocket 3, click **Scan**, choose the camera and network, and click **Pair & Start**. Approve the first pairing on the camera. The Codex panel uses saved Wi-Fi credentials or system lookup where available. Use the standalone console for manual password entry.
3. **Preview & Control**: Live video appears in the viewfinder automatically. Invoke AI tools in conversation for scene capture, gimbal steering, ActiveTrack 6.0 tracking, or live optical controls, or intervene manually via the console joystick and **Privacy Pause**.

Save up to six named gimbal positions (A–F) locally and recall them by name across sessions. When STA video is still flowing, PocketUse attempts to restore the control link. Full-session reconnection requires explicit opt-in, the same camera and the same saved network.

**USB live view (experimental)** Connect one Pocket 3 with a data cable, choose Webcam on the camera and select USB Webcam in the local console. The default is silent 720p at 30 fps. We verified local preview, the camera microphone and AI image tools with a Pocket 3 connected to a Mac. With the updated macOS helper, optionally enable read-only Bluetooth telemetry, scan and select the same Pocket 3 to see orientation and battery status. Controls still use USB. This mode does not broadcast to external platforms. When supported by the driver, the console provides position readback, joystick steps, recentering, roll, zoom and six pan/tilt presets for the current connection.

For wired control, connect a USB data cable, select File Transfer on the camera and refresh the interface list in the local console. USB RNDIS appears on a matching subnet. It provides control without live preview. Use `pocket_fetch_media` to request a photo from the card. Privacy Pause cancels active transfers. See [validation status](docs/STATUS.md) for the experimental Pocket 4, HEVC, USB and card access paths.

## Architecture

![PocketUse Architecture](docs/assets/architecture.en.png)

PocketUse wraps Pocket 3's wireless protocol into standardized AI tools, a local Web Console, and read-only media streams through a two-layer acyclic architecture:

- **Native Hardware Bridges (`bridges/`)**: Thin OS adapters — single-binary Swift helper on macOS (CoreBluetooth / VideoToolbox / AudioToolbox / Keychain) and single-binary native C++17 helper on Windows (WinRT / Media Foundation / WIC / Winsock2 / WinMM) — handling BLE pairing, local live A/V decoding, wireless control transport, and audio devices.
- **Zero-Dependency ESM Core (`dsh-pocket-use/`)**: Written in pure TypeScript and prebuilt as ESM with `0` third-party npm runtime dependencies. Implements protocol framing and command safety allowlists, calibrated gimbal motion with limit protection, visual change detection, AI tools, a standard MCP server, and the local Web Console.
- **Privacy & Credential Boundaries**: Privacy pause immediately halts and flushes media delivery to hosts, AI sessions, and local streams; optional single-network Wi-Fi credentials are stored strictly in Apple Keychain or Windows Credential Manager and excluded from web responses and diagnostics.

### Repository Layout

```text
pocket-use/
├── dsh-pocket-use/   # Zero-dep core plugin (Pure TS / prebuilt ESM / 15 tools / MCP / Web Console)
├── bridges/          # Native hardware bridges: apple/ (macOS Swift) · windows/ (WinRT + Media Foundation C++17)
├── scripts/          # Cross-platform installer (install.mjs), packager (package_pocket_use.py) & doc checker
├── tools/            # DJI protocol reference & offline CLIs (DUML / UDP Datalink / RNDIS / Livestream)
├── tests/            # Python unit tests, Swift smoke, host harnesses (harness/) & benchmarks (bench/)
└── docs/             # Architecture, platform guides, status, delivery & protocol reference
```

## Documentation

- **Setup & Platforms**: [Install Guide](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **Core & Tools**: [15 AI Tools](dsh-pocket-use/README.md) · [Architecture & 5-Primitive Contract](docs/ARCHITECTURE.md) · [Status](docs/STATUS.md) · [Delivery](docs/DELIVERY.md)
- **Protocol Reference**: [DUML Command Table](docs/research/DUML_COMMAND_TABLE.md) · [USB & Display Audit](docs/research/USB_AND_DISPLAY_BOUNDARY.md)
- **Mobile (Not Yet Integrated / Untested)**: [iOS Integration](docs/platforms/ios.md) (shared Swift/N-API source typechecks; untested on device) · [Android Contract](docs/platforms/android.md) (protocol spec only; native bridge unimplemented)

## Verification

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-pocket-use && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_pocket_use_docs.py
```

## License

[Apache-2.0](LICENSE)
