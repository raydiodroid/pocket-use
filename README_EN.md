![PocketUse](docs/assets/hero.png)

<div align="center">

# PocketUse

**Local plugin and MCP server that lets AI assistants directly connect to and control Pocket gimbal cameras (such as Osmo Pocket 3).**

Once installed, your AI client (DeepSeek Harness, Codex, Antigravity, Claude, Cursor, Gemini CLI, etc.) can capture live camera views, listen through the onboard microphone, steer the 3-axis gimbal, lock ActiveTrack subject tracking, and adjust zoom, focus, exposure, and microSD recording right from chat — while a built-in local console lets you take over manually with a virtual joystick or pause media sharing in one click.

[![GitHub Release](https://img.shields.io/github/v/release/raydiodroid/pocket-use?include_prereleases&style=flat-square&label=release&color=4D6BFE)](https://github.com/raydiodroid/pocket-use/releases) [![Downloads](https://img.shields.io/github/downloads/raydiodroid/pocket-use/total?style=flat-square&label=downloads&color=0ea5e9)](https://github.com/raydiodroid/pocket-use/releases) [![License](https://img.shields.io/github/license/raydiodroid/pocket-use?style=flat-square&color=10b981)](LICENSE) [![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](docs/INSTALL.md) [![GitHub Stars](https://img.shields.io/github/stars/raydiodroid/pocket-use?style=flat-square)](https://github.com/raydiodroid/pocket-use/stargazers)

[简体中文](README.md) · **English**

</div>

---

## 🎯 Use Cases & Key Highlights

- 👀 **Real-World Eyes & Ears for AI**: Let AI inspect physical objects on your desk, read whiteboards or printed notes, troubleshoot hardware builds, and understand room context through live camera snapshots, frame-diff detection, and onboard microphone audio.
- 🕹️ **Autonomous Framing, Patrols & Subject Tracking**: AI can steer the 3-axis gimbal across 360°, recenter, flip 180° for selfie mode, patrol named A–F camera presets, or trigger native onboard ActiveTrack 6.0 to follow you hands-free during demos and recordings.
- 💻 **Cross-Platform & Multi-Client Ready**: Native support for **macOS** and **Windows** via single-binary native helpers (no Python or FFmpeg required; `0` third-party npm runtime dependencies). One command wires up DeepSeek Harness, Codex, Antigravity, Claude Code / Desktop, Cursor, and Gemini CLI.
- 🛡️ **Human-in-the-Loop Control & Local Privacy**: Includes a right-sidebar and browser console for instant manual joystick takeover; **Privacy Pause** flushes and blocks all video/audio to AI hosts immediately, while saved Wi-Fi credentials stay strictly inside Apple Keychain or Windows Credential Manager.

## 🚀 Quick Install

Requirements: **macOS** or **Windows** with `Node.js 22.13+` (source builds use `Swift CLI` on macOS or VS C++17 `cl.exe` on Windows).

```sh
git clone https://github.com/raydiodroid/pocket-use.git
cd pocket-use
node scripts/install.mjs --target auto
```

Or target specific AI clients (`dsh` / `antigravity` / `codex` / `claude-code` / `claude-desktop` / `cursor` / `gemini`):

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity,codex
```

How to open the PocketUse console after installation:

- **DeepSeek Harness**: Restart DSH, type `/pocket` in chat, or click the **PocketUse** card in the right sidebar.
- **Codex Desktop**: Restart the app and select **PocketUse** from the conversation right panel (see [Codex setup](docs/INSTALL.md#codex-对话侧栏)).
- **Antigravity**: Open the **PocketUse** panel in the right sidebar.
- **Claude / Cursor & standard MCP clients**: Ask the AI to call `pocket_console` and open the returned local URL in your browser.
- **Standalone Browser Console**: Run `node dsh-pocket-use/bin/pocket-use-console.mjs` and open the printed local URL.

> Full platform setup and manual CLI / JSON / TOML instructions: [docs/INSTALL.md](docs/INSTALL.md) *(CN)*.

## 🔗 Connection Modes

- 📶 **Wireless Wi-Fi (Recommended · Full Features)**: Power on Pocket 3, click **Scan**, select the camera and Wi-Fi network, then click **Pair & Start** (confirm first-time pairing on the camera screen). Enables live video, onboard mic, 3-axis gimbal control, ActiveTrack 6.0, and A–F presets. (Codex sidebar uses saved/system-authorized Wi-Fi; use the standalone console for manual password entry. Auto-reconnect is opt-in for the single bound camera and saved network.)
- 🎥 **USB Live View (Webcam · Experimental · Plug & View)**: Connect Pocket 3 via USB data cable, select **Webcam** on the camera, and pick **USB Webcam** at the top of the console (defaults to silent 720p @ 30 fps, local-only). Verified on macOS for live preview, onboard mic, optional read-only BLE attitude/battery telemetry, UVC pan/tilt steps, zoom, and 6 session presets. See [Webcam guide](dsh-pocket-use/README.md#usb-实时取景-webcam).
- 🔌 **USB Wired Control (RNDIS · Control & SD Photos)**: Connect via USB, choose **File Transfer** on the camera, refresh network interfaces in the wizard, and select **USB RNDIS**. Provides wired gimbal control and on-demand SD card photo reads via `pocket_fetch_media` (no live video stream). See [validation status](docs/STATUS.md).

## 🎛️ Console UI & Button Guide

The console is organized from top to bottom into five sections for monitoring AI actions or operating the camera manually:

1. **Topbar & Link Status Pills**
   - `BLE`: Bluetooth link status for discovery, pairing, Wi-Fi provisioning, and stream start/stop.
   - `RTMP` (or `USB`): Live video feed and onboard microphone transport status.
   - `STA`: Low-latency `UDP:9004` bidirectional control link for gimbal steering, telemetry, optics, and tracking.
2. **Connection Wizard** (collapses automatically once connected; click to expand)
   - `Scan`: Discovers nearby powered-on Pocket cameras over Bluetooth.
   - `Connection Mode`: Switches between Wireless Router/Hotspot (STA), Camera Direct Hotspot (AP), USB Webcam, and USB RNDIS.
   - `Wi-Fi & Stream Quality`: Select or enter SSID/password, toggle **Remember Wi-Fi** or **Clear Saved Wi-Fi**, and configure stream resolution (`480p / 720p / 1080p`), frame rate (`25 / 30 fps`), and target bitrate (`Auto` or `1–6 Mbps`).
   - `Advanced Options`: Choose control route, adjust calibrated latency bound (default `600 ms`), toggle **Simultaneous SD Recording (copy2SD)**, **Force Re-pair**, and **Auto-Reconnect on Drop**.
   - `Quick Reconnect` / `Pair & Start`: Reconnects to the previously bound camera over STA without retyping credentials, or starts a new session.
3. **Live Viewfinder & Telemetry Strip**
   - **Status Chips**: Real-time **Battery** (with charging/low-battery indicator), **Temperature**, **Gimbal Mode**, **Camera State** (streaming / SD recording), and **SD Free Space**.
   - `PiP (小窗)` / `Collapse (收起)`: Pins a draggable floating picture-in-picture preview at the top-right (also pops out automatically when scrolling down), or collapses the video frame without stopping the stream.
   - **Attitude & Mic Meter**: Live `Yaw / Pitch / Roll` angles, motor **Blocked / Limit** safety alerts, and real-time `Mic` audio level meter (dBFS).
4. **Gimbal & Camera Workbench**
   - **Left Quick Actions**: `Recenter (回中)` returns pan/tilt to forward zero; `180° Flip (180° 翻转)` toggles between forward view and inward selfie view; `Stop Gimbal (停止云台)` halts active steering or preset patrol immediately while keeping video live.
   - **Center 360° Dial & Joystick**: Drag the center virtual thumbstick for smooth 360° variable-speed steering (auto-brakes on release); tap outer `↑ ↓ ← →` arrows for `5°` nudges or hold for continuous motion.
   - **Right Gimbal Modes**: `Follow (跟随)` (pan & tilt follow handle, roll stays level), `Tilt-Locked (俯仰锁)` (only pan follows, tilt stays level), `FPV` (all three axes follow dynamic handle tilt), and `Lock (锁定)` (camera holds fixed world heading).
   - **Speed & Response Curve**: Drag between `5°–120°/s` or click `30° Slow / 60° Mid / 90° Fast / 120° Max` presets; set physical handle follow speed (`Slow / Mid / Fast`) independently, and switch between `Progressive (渐进)` soft-start acceleration and `Linear (线性)` constant speed.
   - **Presets (机位 A–F & Patrol)**: Save up to six named camera angles locally across sessions, click any slot to recall, or click `Patrol (巡航)` (with 2+ saved slots) to sweep automatically across saved viewpoints.
   - **Zoom (变焦)**: Switch live digital zoom across `1× / 1.5× / 2× / 3× / 4×` (20–80mm equivalent).
   - **Advanced Parameters (高级参数)**: Expands and syncs live camera settings including **Focus Mode** (`AF-C` continuous / `AF-S` single), `Product Showcase (产品展示)` foreground focus priority, `AE Lock (AE 锁)`, **Exposure Mode** (`Auto AE` / `Manual M`), **EV Compensation**, **White Balance** (`Auto` / `3200K–7500K`), **ISO & Max ISO**, **Shutter Speed**, **Anti-Flicker** (`Auto / 50 Hz / 60 Hz`), and `Sync from Camera (从机身读取)`.
5. **Bottom Safety & Quick Bar**
   - `Emergency Stop (紧急停播)` (Red button): Highest-priority kill switch — cancels in-flight commands, requests gimbal brake, and tears down streaming immediately.
   - `Box Track (框选跟随)` / `Cancel Track (取消跟随)`: Click **Box Track** then click or drag a box on the live preview to engage onboard ActiveTrack 6.0 (displays a green `跟随中` tracking box); click **Cancel Track** to release.
   - `Privacy Pause (隐私暂停)`: Keeps the device connected while immediately flushing and blocking all video/audio delivery to AI tools and host panels (onboard SD recording can continue unaffected).
   - `Stop Stream (停止直播)`: Gracefully stops camera streaming and disconnects the session.

## 🤖 AI Agent Tool Reference

Quick capability index for AI agents and prompt authors (16 standard tools exposed in MCP mode; full schemas in [dsh-pocket-use/README.md](dsh-pocket-use/README.md)):

- **Vision & Media**: `pocket_look` (capture live frame), `pocket_compare_frames` (before/after motion & scene diff), `pocket_zoom` (ROI crop inspection), `pocket_fetch_media` (read photo from microSD)
- **Gimbal & Presets**: `pocket_move_gimbal` (steer by direction or angle), `pocket_recenter` (center or 180° selfie flip), `pocket_gimbal_path` (multi-point trajectory/patrol), `pocket_gimbal_settings` (mode, speed & A–F presets), `pocket_stop_gimbal` (instant brake)
- **Tracking & Optics**: `pocket_track_subject` (start/stop ActiveTrack 6.0), `pocket_camera_control` (zoom, focus, showcase, AE lock, EV, WB, ISO, shutter & SD recording)
- **Session & Safety**: `pocket_console` (open local console), `pocket_status` (battery, temp, attitude & link status), `pocket_reconnect` (bound STA reconnect), `pocket_privacy_pause` (toggle privacy pause), `pocket_diagnostics` (redacted diagnostics)

## 🏗️ Architecture

![PocketUse Architecture](docs/assets/architecture.en.png)

PocketUse uses a two-layer acyclic architecture built for zero-setup portability and strict local privacy boundaries:

- **Single-Binary Native Bridges (`bridges/`)**: Native Swift helper on macOS (CoreBluetooth / VideoToolbox / AudioToolbox / Keychain) and native C++17 helper on Windows (WinRT / Media Foundation / WIC / Winsock2 / WinMM) handling BLE pairing, hardware A/V decoding, and wireless/wired transport without external runtimes.
- **Zero-Dependency ESM Core (`dsh-pocket-use/`)**: Prebuilt TypeScript ESM with `0` third-party npm runtime dependencies — implementing command allowlists, calibrated gimbal motion & limit protection, visual diffing, AI toolsets, standard stdio MCP server, and the local Web Console.
- **Credential & Privacy Isolation**: Privacy Pause halts and flushes media distribution at the source; optional single-network Wi-Fi credentials live strictly inside Apple Keychain or Windows Credential Manager and never appear in web payloads or diagnostic logs.

### Repository Layout

```text
pocket-use/
├── dsh-pocket-use/   # Zero-dep core plugin (Pure TS / prebuilt ESM / AI tools / MCP Server / Web Console)
├── bridges/          # Native hardware bridges: apple/ (macOS Swift) · windows/ (WinRT + Media Foundation C++17)
├── scripts/          # Cross-platform installer (install.mjs), packager (package_pocket_use.py) & doc checker
├── tools/            # Protocol reference & offline CLIs (DUML / UDP Datalink / RNDIS / Livestream)
├── tests/            # Python unit tests, Swift smoke, host harnesses (harness/) & benchmarks (bench/)
└── docs/             # Architecture, platform guides, status, delivery & protocol reference
```

## 📚 Documentation

- **Setup & Platforms**: [Install Guide](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **Core & Tools**: [AI Tool Reference](dsh-pocket-use/README.md) · [Architecture & 5-Primitive Contract](docs/ARCHITECTURE.md) · [Status](docs/STATUS.md) · [Delivery](docs/DELIVERY.md)
- **Protocol Reference**: [DUML Command Table](docs/research/DUML_COMMAND_TABLE.md) · [USB & Display Audit](docs/research/USB_AND_DISPLAY_BOUNDARY.md)
- **Mobile (Not Yet Integrated / Untested)**: [iOS Integration](docs/platforms/ios.md) (shared Swift/N-API source typechecks; untested on device) · [Android Contract](docs/platforms/android.md) (protocol spec only; native bridge unimplemented)

## 🧪 Verification

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-pocket-use && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_pocket_use_docs.py
```

## License

[Apache-2.0](LICENSE)
