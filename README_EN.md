# OpenPocket

> [简体中文](README.md) | English
>
> **Apache-2.0** · **Zero Runtime Dependencies (Pure TS / ESM)** · **DJI Osmo Pocket 3 (HG212 / PP-101)** · **DeepSeek Harness Plugin & Native Bridges**

**1.0.0 is a local release candidate.** It has not been published. Each platform still needs field testing with these artifacts. [Current status (CN)](docs/STATUS.md) separates earlier hardware results from offline checks.

OpenPocket turns a **DJI Osmo Pocket 3** into an embodied camera peripheral for **DeepSeek Harness (DSH)**, any **MCP client (Antigravity / Codex / Claude Code / Cursor)**, or a standalone local console — without relying on DJI Mimo. It brings live video, the camera's 48 kHz built-in microphone, 3-axis gimbal motion, live-verified camera controls, and onboard ActiveTrack 6.0 subject tracking directly into a persistent AI session.

The core plugin [`dsh-openpocket`](dsh-openpocket/README.md) is written in pure TypeScript and ships as prebuilt ESM with zero third-party npm runtime dependencies. Thin native bridges (Apple Swift for macOS/iOS and WinRT/FFmpeg/WinMM for Windows) handle BLE GATT, RTMP decoding, UDP:9004 bidirectional control, and audio I/O. Live2D voice/avatar calling is maintained separately in `dsh-live2dcall`.

---

## Architecture at a Glance

```mermaid
flowchart LR
  P3["DJI Osmo Pocket 3 (HG212)<br/>BLE GATT · RTMP 480p-1080p + 48kHz Mic · STA UDP:9004"]
  Bridge["Native Hardware Bridges<br/>macOS / iOS Swift · Windows WinRT/FFmpeg · Android Contract"]
  Plugin["dsh-openpocket (Pure TS / ESM · 0 Runtime Deps)<br/>DUML Allowlist · State Machine · 16x9 Diff · 12 AI Tools · MCP Server · Web Workbench"]
  Host["AI Host<br/>DeepSeek Harness Plugin / Standard stdio MCP (openpocket-mcp)"]
  Ext["External Consumers<br/>SpeechProvider / Desktop Pet Plugins / 127.0.0.1 Read-Only Streams"]

  P3 <-->|"BLE Pairing & Start/Stop / STA Control / RTMP Media"| Bridge
  Bridge <-->|"5-Primitive Private IPC (NDJSON / socketpair / WSS)"| Plugin
  Plugin <--> Host
  Plugin --> Ext
```

All platforms use the same plugin for DSH sessions, connection steps, camera commands, tools and privacy pause. Local adapters select the bridge, network interfaces, credential store and media devices. The workbench and server check both the adapter's capabilities and the caller's access. Windows uses STA mode. macOS also supports the camera's access point and can switch networks with permission. See the [architecture guide (CN)](docs/ARCHITECTURE.md).

---

## Core Capabilities

- **Mimo-Free Wireless Streaming**: Full BLE discovery (with signal strength on macOS and Windows), pairing (`07/45`), livestream enter/exit (`02/E1`), Wi-Fi join (`07/47`), RTMP configuration (`08/78`), and start/stop (`02/8E`). Supports `480p / 720p / 1080p` (including vertical 1080p), `25 / 30 fps`, 6 hardware-verified full-frame bitrate presets in the UI (`1 / 1.5 / 2 / 3 / 4 / 6 Mbps`) plus adaptive mode, and optional `copy2SD` simultaneous microSD recording (defaults to `720p · 30 fps · 3000 kbps` with 48 kHz built-in mic audio), plus direct camera AP mode (UDP:9004 H.264 video).
- **Low-Latency MJPEG Preview & Draggable Adaptive Floating PiP**: Streams live frames over `/api/preview-stream` (`multipart/x-mixed-replace` with latest-frame backpressure drop and automatic single-frame fallback behind buffering proxies). Automatically floats to a draggable top-right PiP when scrolling past the viewfinder (adapting to portrait aspect ratios) or on demand via the toolbar PiP toggle, and clears immediately on Privacy Pause or stop.
- **3-Column Symmetric Gimbal Cockpit, 1:1 Calibrated Velocity & Firmware Quirk Fixes (STA UDP:9004)**: Center 360° virtual joystick and hold-to-steer ring drive continuous `04/0C` velocity streaming directly (linearly calibrated on real Pocket 3 hardware at `21.6 wire units / (°/s)` for true 1:1 `5–120°/s` angular rates with `30 / 60 / 90 / 120°/s` presets, `60°/s` default, 0 ms reversal with STA stale-retry revocation, backed by Pocket 3's ~500 ms onboard firmware watchdog and immediate zero-velocity brake on release), while outer taps nudge 5° (`04/14`). Left quick actions (Recenter / 180° Selfie Flip / Non-Disruptive Brake) and right 4 work modes (Follow / Tilt-Locked / FPV / Lock, compensating for Pocket 3's firmware Yaw sign-inheritance quirk in `lock` mode). Separates remote rotation speed (`5–120°/s`, progressive or linear curves) from handle follow speed (`04/50`), supports A/B/C saved presets, multi-point patrol (`pocket_gimbal_path`), battery charging detection (`0D/02`), and live `04/05` stall & mechanical limit diagnostics.
- **Native Onboard ActiveTrack 6.0**: Click or drag a bounding box directly on the live viewfinder — or invoke `pocket_track_subject` (`02/A6` target box, `02/A5` status poll, `02/89` live box telemetry with automatic stale-clear when cancelled on the camera body) — without interrupting the RTMP stream (verified on Pocket 3 firmware `01.07.05.01`).
- **Live-Verified Camera Controls, Token-Saving Vision & Soft Privacy Pause**: Always-visible `1.0×–4.0×` digital zoom (`02/B8`, encoded in `0.1 mm` units from 20 mm equivalent: `200..800`) plus a collapsible advanced panel that auto-reads real camera state on expand (AF-C/AF-S focus, Product Showcase, AE Lock, AE/M exposure, EV, white balance, ISO, ISO max, manual shutter, anti-flicker). Includes exposure-compensated zero-mean `16×9` luma-grid change detection (`pocket_compare_frames` returns pure JSON hotspots instead of raw JPEGs to save VLM tokens) and one-click Host Privacy Pause without tearing down the link.
- **Multi-Source Audio, Read-Only Local Streams & Extension Seams**: Defaults to cross-session sharing (`sessionScope: shared`). Intentionally ships without bundled STT/TTS; exposes `ctx.openpocket` hooks (`setSpeechProvider`, `notifyExternalPlayback` for `EchoGuard`, `onVideoFrame`, `setInputMode`, `setWatch`) and `openpocket/audio-input` events for external speech or companion plugins. The workbench uses the Pocket 3 mic. DSH chooses its own audio inputs. The workbench also offers optional `127.0.0.1` read-only `/video/mjpeg`, `/snapshot.jpg`, `/audio/wav`, and `/audio/pcm`.
- **Device writes and privacy** — TypeScript validates device commands. Apple checks them independently in Swift. Windows repeats the same policy in its adapter and checks transport constraints in its native workers. If you opt in, OpenPocket saves one network in Apple Keychain or Windows Credential Manager after streaming starts successfully. Saved passwords stay out of browser responses and diagnostic logs. Local debug access is off by default and uses a `0600` loopback lease that auto-revokes after 30 minutes.

---

## Platform Support & Validation Status

> Offline synthetic/loopback verification is strictly distinguished from on-device hardware acceptance. See [Current Status (CN)](docs/STATUS.md) and [Delivery & Field Acceptance (CN)](docs/DELIVERY.md).

| Platform | Form Factor | Native Bridge | Current Status |
|---|---|---|---|
| **macOS** | Official Desktop DSH Plugin / Standalone Local Console | Apple Swift (CoreBluetooth / VideoToolbox / AudioToolbox / CoreWLAN) | Primary hardware-verified platform (`HG212 / 01.07.05.01` verified for core flows; latest RC offline hardening awaiting on-device re-acceptance) |
| **iOS** | Single Sideloaded App ([`imsai-sh/fish-pocket`](https://github.com/imsai-sh/fish-pocket)) | Shared `bridges/apple/` Swift + static N-API | Shared source, offline Swift self-tests & iOS SDK typecheck pass (including `expectedPeer == nil` auto-lock); awaiting signed device acceptance |
| **Windows** | Official Desktop DSH Plugin | [Windows bridge and setup](bridges/windows/README.md) (WinRT GATT C++ + Python/FFmpeg/WinMM worker) | Verified on Windows x64 with real Pocket 3 (`01.07.05.01`): `480p/720p/1080p` (including portrait), bitrate sweep, continuous `04/0C` joystick, `/api/preview-stream`, Privacy Pause, and live DSH deployment |
| **Android** | DSH Go Host Plugin | Same pure-ESM plugin + `createDesktopBridge` / loopback bridge | JS adapter & [Android Bridge Contract (CN)](docs/platforms/android.md) ready; awaiting Kotlin/Java host implementation & device acceptance |
| **Remote Web** | `@linxin666/dsh-remote-web-ui` Sidebar Proxy / Optional Reverse WSS | Same-origin `/sidebar/openpocket` proxy + `remote-bridge.ts` | Covered by offline unit tests; awaiting outdoor end-to-end phone validation |

---

## Quick Start (macOS)

Requirements: macOS 14+, Node.js `22.13+`, Swift command-line tools.

### Option 1: Standalone Local GUI Console

```sh
sh bridges/apple/macos/build-mac-helper.sh
```

This compiles the Apple native helper `openpocket-mac` (default `~/.local/share/openpocket/bin/openpocket-mac`), builds `dsh-openpocket`, and prints an ephemeral loopback URL (`127.0.0.1` random port + 64-hex-character private path). After the first build, launch directly with:

```sh
node dsh-openpocket/bin/openpocket-console.mjs
```

### Option 2: Install into DeepSeek Harness (DSH)

1. Build the Apple native helper from the repository root:
   ```sh
   sh bridges/apple/macos/build-mac-helper.sh --build-only
   ```
2. Build the local packages and verify their checksums from the repository root.
   ```sh
   python3 -B scripts/package_openpocket.py ./outputs/release
   (cd outputs/release && shasum -a 256 -c SHA256SUMS)
   ```
3. In DSH (`Settings → Plugins → Add Plugin → Install Third-Party Plugin`), install `outputs/release/dsh-openpocket-1.0.0.tgz` and restart DSH.
4. Type `/pocket` in any chat or click the **OpenPocket** card in the right sidebar Guide to open the workbench and expose all 12 AI tools to the conversation.

### Option 3: Zero-Dependency MCP Server (Antigravity / Codex / Claude Code / Cursor)

For a source checkout, first run `(cd dsh-openpocket && node build.mjs)` from the repository root. The release archive includes `lib/` and can run `package/bin/openpocket-mcp.mjs` directly after extraction. Use the absolute path to your entry point below.

```json
{
  "mcpServers": {
    "openpocket": {
      "command": "node",
      "args": ["/path/to/OpenPocket/dsh-openpocket/bin/openpocket-mcp.mjs"]
    }
  }
}
```

- **macOS**: uses the compiled `~/.local/share/openpocket/bin/openpocket-mac` helper automatically (or pass `--helper /abs/path`).
- **Windows** — Upgrade the plugin and Windows bridge together. OpenPocket uses `windowsPaths` from `~/.dsh/profiles/desktop/cordis.patch.yml` only if it finds one supported OpenPocket configuration. For multiple instances or other YAML formats pass `--windows-paths /abs/path.json` or all four executable paths explicitly.
- Call `pocket_console` for the loopback URL or use `--open` on macOS. The URL grants control and remains reusable until the service closes. Keep it private. End each JSON-RPC message with a newline. Closing standard input cancels device tasks.

See [macOS Quickstart (CN)](docs/platforms/macos.md), [Architecture & Remote Bridge (CN)](docs/ARCHITECTURE.md), [Windows Bridge (CN)](bridges/windows/README.md), [iOS Fish Pocket Integration (CN)](docs/platforms/ios.md), and [Android DSH Go Bridge (CN)](docs/platforms/android.md).

---

## 12 DSH AI Tools

| Tool | Purpose & Notes |
|---|---|
| `pocket_status` | Read link states (BLE/RTMP/STA), battery, temperature, SD free space, gimbal attitude/mode, `limitAxes`/`gimbalLimits`, presets, tracking, and privacy pause state (recommended first call). |
| `pocket_look` | Capture the latest stable frame (`stable`) or recent motion sequence (`recent`). Prefer `pocket_compare_frames` during idle watches to save image tokens. |
| `pocket_zoom` | Crop and enlarge a normalized ROI `[0..1]` from the latest frame to read distant text, labels, or details. |
| `pocket_compare_frames` | Exposure-compensated zero-mean `16×9` luma-grid diff; **returns pure JSON change metrics & hotspot regions** without emitting raw JPEGs. |
| `pocket_privacy_pause` | Pause or resume delivery of video and audio to the host, AI, and local streams. Tools can only resume pauses initiated by the same session; manual operator pauses must be resumed from the panel. Camera SD recording remains independent. |
| `pocket_move_gimbal` | Relative delta moves (yaw ±240°, pitch ±120°, roll ±45°, auto-segmented beyond 45°/30°), handle-relative absolute targets (yaw `[-235,58]`, pitch `[-70,120]`, roll `[-45,45]`), or timed velocity sweeps (`04/0C`, 5–120°/s), returning a verified post-settle frame and structured axis-limit diagnostics if a stop is hit. |
| `pocket_stop_gimbal` | Cancel the active gimbal motion and attempt braking (optionally stopping ActiveTrack) while keeping the stream live. |
| `pocket_gimbal_path` | Execute smooth multi-point patrols across saved A/B/C presets or custom waypoints; interruptible at any time with `pocket_stop_gimbal`. |
| `pocket_recenter` | `center` full reset, `selfie` 180° flip, `pitch_and_yaw`, or single-axis reset (`pitch_only`/`yaw_only`/`roll_only`). |
| `pocket_gimbal_settings` | Switch between 4 gimbal modes (`follow`/`tilt_locked`/`fpv`/`lock`), handle follow `speed`, remote speed (5–120°/s), progressive/linear steer curve, and A/B/C preset save/read. |
| `pocket_camera_control` | Adjust or read back camera parameters. **Verified in pure RTMP live mode**: zoom `1.0–4.0×`, focus (AF-C/AF-S), Product Showcase, exposure (AE/M + manual shutter/ISO), EV, ISO max, AE lock, white balance, anti-flicker, `sync_params=true`, SD record start/stop. **Mutually exclusive while ActiveTrack 6.0 is locked (firmware `0xe3`)**: `exposure_mode="manual"`, `focus_mode="single"`, `product_showcase=true`. **Non-live mode only**: `action="photo"` (`0xd9` while live), `med_tele`, `hlg/dlog_m`, `photo_countdown`, `photo_ratio`. |
| `pocket_track_subject` | Control onboard ActiveTrack 6.0 (`start` with normalized ROI box, `stop`, `status`). |

---

## Design & Operational Boundaries

- **Onboard Display & USB Boundary**: Read-only hardware audits of `2ca3:0020` (USB IF4 + RNDIS) and `2ca3:0023` (USB Webcam) on `HG212 / 01.07.05.01` confirmed that un-jailbroken retail firmware provides no custom OSD/GUI injection path and no hidden debug shell. Custom expressions, cards, captions, and interactive UI therefore live cleanly on the host side ([USB & Display Boundary Report (CN)](docs/research/USB_AND_DISPLAY_BOUNDARY.md)).
- **Publisher Verification & Delay Bounds**: Leave the camera IPv4 field blank to have the panel check and fill in the current stream’s source address automatically. Enter a fixed address to accept only that source. If `pocket_status.canConfirmPostMotionFrame` is false, preview and manual control remain available. `pocket_move_gimbal` declines the request before moving. After manual motion, vision and observation also require a confirmed new frame. Enter a measured upper delay bound in advanced settings and reconnect.
- **Privacy & Stop Ordering**: Privacy pause immediately drops queued media; stopping a stream disables host media fan-out before awaiting camera stop ACKs. Pure recenter checks attitude without invoking external vision services.
- **Session Scope**: Default `sessionScope: shared` allows panel handoff across sessions while proactive observation stays bound to the originating session. Configure `sessionScope: bound` for strict single-session isolation.

---

## Documentation & Repository Layout

Detailed design and platform documentation lives under `docs/` (currently authored in Chinese):

- [ARCHITECTURE.md](docs/ARCHITECTURE.md) · [STATUS.md](docs/STATUS.md) · [DELIVERY.md](docs/DELIVERY.md) · [MIGRATION.md](docs/MIGRATION.md)
- Platforms: [macos.md](docs/platforms/macos.md) · [Windows README](bridges/windows/README.md) · [ios.md](docs/platforms/ios.md) · [android.md](docs/platforms/android.md)
- Research: [DUML_COMMAND_TABLE.md](docs/research/DUML_COMMAND_TABLE.md) · [USB_AND_DISPLAY_BOUNDARY.md](docs/research/USB_AND_DISPLAY_BOUNDARY.md)

```text
OpenPocket/
├── dsh-openpocket/          # Zero-dependency DSH / MCP plugin (acyclic TS layers, ESM, Web workbench, Node tests)
├── bridges/                 # Native hardware bridges
│   ├── apple/               #   Shared Apple Swift core (macOS & iOS) + macos/ helper entrypoint & build script
│   └── windows/             #   Self-contained Windows bridge (WinRT GATT C++, Python/FFmpeg/WinMM worker & RTMP receiver)
├── scripts/                 # Offline packaging (package_openpocket.py) & doc verifier (check_openpocket_docs.py)
├── tools/                   # DJI protocol reference & offline CLI tools (DUML / UDP Datalink / RNDIS / Livestream)
├── tests/                   # Offline Python unit tests, Swift smoke (swift/), host harnesses (harness/) & benchmarks (bench/)
└── docs/                    # Architecture, status, delivery, platform guides (platforms/) & research (research/)
```

> Early hardware reverse-engineering notes, firmware experiments, and probe scripts are kept in the `.gitignore`-excluded `archive/` directory and are not distributed in the public repository.

---

## Offline Verification

All checks below run offline without touching a camera, SD card, or system network settings (passing offline tests does not replace on-device hardware acceptance):

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-openpocket && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_openpocket_docs.py
```

Run the strict TypeScript check with a local compiler before release. Normal builds and the plugin runtime do not require `tsc`.

```sh
(cd dsh-openpocket && tsc --noEmit)
```

Apple native bridge offline self-test (macOS):

```sh
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14" -warnings-as-errors \
  -D OPENPOCKET_SELF_TEST bridges/apple/*.swift -o /tmp/openpocket-selftest
/tmp/openpocket-selftest --self-test
```

Use an existing Node.js 22.13+, npm and Python installation to package the local candidate. Choose a new directory for a different build of the same version.

```sh
python3 -B scripts/package_openpocket.py ./outputs/release
(cd outputs/release && shasum -a 256 -c SHA256SUMS)
```

The output contains `dsh-openpocket-1.0.0.tgz`, `AppleOpenPocketBridge-1.0.0-src.zip`, `WindowsOpenPocketBridge-1.0.0-src.zip`, `release.json` and `SHA256SUMS`. The version comes from [package.json](dsh-openpocket/package.json). Compare the build identifier in the local workbench diagnostics with `buildId` in `release.json` to distinguish different plugin builds of the same version. Verify each native bridge using the full SHA-256 of its ZIP. See [reproduction and verification (CN)](docs/DELIVERY.md#复现与校验).

---

## License & Disclaimer

Licensed under [Apache-2.0](LICENSE). OpenPocket is an independent open-source project and is not affiliated with or endorsed by DJI. Always run hardware control, networking, and device pairing explicitly on hardware you own and authorize.
